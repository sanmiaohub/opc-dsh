// Transport and validation kept independent of the UI; no implicit retry of mutations.
function opcClient(send) {
  async function call(method, args, workspace = '', signal) {
    const res = await send('/opc-workbench/api', {
      method: 'POST', credentials: 'same-origin', signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, args, workspace }),
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || data?.ok !== true || data.result?.ok === false) {
      throw new Error(data?.result?.message || data?.message || `OPC HTTP ${res.status}`)
    }
    return data.result
  }
  function repoArgs({ url, prodBranch, testBranch }) {
    return { url: url.trim(), prodBranch: prodBranch.trim(), testBranch: testBranch.trim() }
  }
  function latest(task) { return task.sessionIds?.at(-1) }
  function candidates(list, workspace, tasks) {
    const used = new Set(tasks.flatMap(task => task.sessionIds))
    return (list?.ids || []).map(id => list.byId[id]).filter(s => s && s.cwd === workspace &&
      !s.blank && s.origin !== 'subagent' && !used.has(s.sessionId))
  }
  const dayMs = 86400000
  function expiresAt(item) {
    let expiry = Infinity
    for (const p of item.verification?.proofs || []) {
      if (p.kind !== 'code' && p.kind !== 'archive') expiry = Math.min(expiry, p.at + (p.kind === 'schema' ? 7 : 1) * dayMs)
    }
    return expiry
  }
  function currentFact(item, now = Date.now()) {
    if (item.status !== 'active' || item.stale || item.userEdited || item.freshness === 'unavailable') return false
    const v = item.verification
    if (!Array.isArray(v?.proofs)) return false
    if (v.basis === 'user') return item.category === 'preference' && !v.proofs.length
    if (v.basis === 'evidence') return item.category !== 'preference' && v.proofs.length > 0 &&
      (item.freshness === 'stale' || item.freshness === 'current' || expiresAt(item) > now)
    if (['api', 'data', 'preference'].includes(item.category)) return false
    if (v.basis === 'confirmed') return !v.proofs.length
    return v.basis === 'archive' && v.proofs.length > 0 && v.proofs.every(p => p.kind === 'archive')
  }
  function verificationInfo(item, t) {
    const v = item.verification
    if (!currentFact(item)) return null
    const stale = item.freshness === 'stale' || expiresAt(item) <= Date.now()
    const kinds = { code: t('代码','Code'), schema: t('表结构','Schema'), database: t('数据库','Database'), redis: 'Redis', log: t('日志','Log'), archive: t('项目归档','Project archive') }
    const scopes = { workspace: t('工作区','Workspace'), prod: t('生产环境','Production'), test: t('测试环境','Test') }
    const proofs = v.proofs.map(p => ({ label: [kinds[p.kind], scopes[p.scope], p.label].filter(Boolean).join(' · '), at: p.at,
      freshness: p.kind === 'archive' ? t('归档记录','Archive record') :
        p.kind === 'code' ? t('按代码内容核对','Checked against code') :
        p.kind === 'schema' ? t('表结构最长有效 7 天','Schema valid for up to 7 days') : t('统计最长有效 24 小时','Statistics valid for up to 24 hours') }))
    const basis = { user: t('用户明确的长期偏好','Explicit long-term user preference'),
      evidence: stale ? t('历史证据','Historical evidence') : t('已自动验证','Automatically verified'),
      confirmed: t('用户确认 · 未绑定实时代码','User confirmed · Not tied to live code'),
      archive: t('项目归档 · 未绑定实时代码','Project archive · Not tied to live code') }[v.basis]
    const badge = stale ? `${t('待核对','Needs review')} · ${basis}` : basis
    return { basis, badge, stale, at: v.at, summary: v.summary, proofs }
  }
  function filterFacts(facts, { category, query = '' } = {}, now = Date.now()) {
    const words = query.toLowerCase().trim().split(/\s+/u).filter(Boolean)
    return facts.filter(item => {
      if (!currentFact(item, now) || category && category !== item.category) return false
      if (!words.length) return true
      const text = [item.title, item.text, item.key, item.scope, ...(item.aliases || []), item.verification.summary,
        ...(item.verification?.proofs || []).map(p => `${p.label} ${p.scope}`)].join('\n').toLowerCase()
      return words.every(word => text.includes(word))
    })
  }
  function libraryView(facts, { query, category, page }, now = Date.now()) {
    const active = filterFacts(facts, {}, now)
    let recheck = Infinity, recent = 0
    for (const item of active) {
      const expiry = expiresAt(item)
      if (expiry > now) recheck = Math.min(recheck, expiry)
      if (item.createdAt > now - 7 * dayMs && item.createdAt <= now) {
        recent++
        recheck = Math.min(recheck, item.createdAt + 7 * dayMs)
      }
    }
    const matches = query ? filterFacts(active, { query }, now) : active
    const counts = new Map([['', matches.length]])
    for (const f of matches) counts.set(f.category, (counts.get(f.category) || 0) + 1)
    const results = category ? matches.filter(f => f.category === category) : matches
    const pages = Math.max(1, Math.ceil(results.length / 12)), current = Math.min(page || 0, pages - 1)
    return { active, recent, recheck, counts, total: results.length, pages, current, items: results.slice(current * 12, (current + 1) * 12) }
  }
  function relatedFacts(facts, item) {
    if (!item.scope?.trim()) return []
    return facts.filter(f => currentFact(f) && f.id !== item.id && f.category === item.category && f.scope === item.scope).slice(0, 5)
  }
  function settingsArgs({ provider, model, limit, reviewArchives }, restricted = false) {
    limit = Number(limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 300) return null
    return { provider, model, limit, auto: !!model, ...(model ? { allowEvidence: true } : {}),
      ...(typeof reviewArchives === 'boolean' ? { reviewArchives: !!model && !restricted && reviewArchives } : {}) }
  }
  function reviewArgs(snap, method, value) {
    const expected = { expectedSettings: snap.evolution.settings }
    if (typeof snap.v2?.reviewArchives === 'boolean') expected.expectedArchives = snap.v2.reviewArchives
    if (method === 'reviewNow') return expected
    if (method === 'backfill') return { ...expected, confirm: value?.confirm === true }
    if (method === 'setDaily') return { enabled: value, ...expected }
    return { ...value, ...expected, expectedDaily: snap.daily }
  }
  function historyNotice(t) {
    return t('回补可能重新分析已授权的历史会话并计费，受每日调用上限限制。待核验线索不参与知识召回。',
      'Backfill may reprocess authorized chats and incur charges within the daily limit. Unverified leads are excluded from recall.')
  }
  function archiveNotice(t) {
    return t('复盘会将筛选、脱敏后的分析结论和迭代归档片段发送给所选模型提供商，内容仍可能含敏感信息。首次回补归档可能计费。',
      'Reviews send selected, redacted excerpts from analysis conclusions and iteration archives to the chosen model provider. Sensitive information may remain. Initial archive backfill may incur charges.')
  }
  function modelNotice(t) {
    return t('保存模型后，复盘会将本项目会话（含历史和直接新建的会话）中筛选出的内容和相关知识脱敏后，分批发送给所选提供商。核验依据仅包括引用的代码片段、历史只读工具返回的表结构和用户明确的长期偏好。不会主动访问数据库，也不把临时统计作为工具证据发送。会话片段仍可能含有统计或敏感信息。提炼和验证分别消耗额度，失败或停止也可能计费。\n\n授权也覆盖同项目普通会话：召回的结论可能随上下文发送给当前会话模型。停用复盘模型或日程不会关闭召回。',
      'Saving a model allows reviews to send selected, redacted project chat excerpts (including history and direct chats) and related knowledge to the selected provider in batches. Evidence is limited to referenced code snippets, table schemas from previous read-only tool calls and explicit long-term user preferences. Reviews do not query databases directly or send temporary statistics as tool evidence. Chat excerpts may still contain statistics or sensitive information. Extraction and verification each use the daily budget. Model charges may apply even for failed or stopped calls.\n\nThis also allows ordinary project chats to send recalled conclusions to the current chat model. Disabling model reviews or scheduling does not disable recall.')
  }
  function settingsPlan(snap, args, t) {
    return [snap.workspace, `${args.provider} / ${args.model} · ${t(`每日最多 ${args.limit} 次`, `Up to ${args.limit} calls per day`)}`,
      snap.daily ? t('每日自动复盘 · 北京时间 02:00，若今日尚未运行，过点后可能立即开始并计费。','Daily reviews · 02:00 Beijing time. If still due today, the review may start immediately and incur charges.') : t('仅手动复盘','Manual reviews only'),
      modelNotice(t), historyNotice(t), ...(args.reviewArchives ? [archiveNotice(t)] : []),
      t('允许按此范围复盘并保存设置？','Allow these reviews and save settings?')].join('\n\n')
  }
  function nextReview(snap, t, now = Date.now()) {
    if (!snap.daily) return t('已关闭','Off')
    const beijing = new Date(now + 8 * 3600000)
    const day = beijing.toISOString().slice(0, 10)
    if (snap.lastDay === day || snap.v2?.runtime?.lastAutoDay === day) beijing.setUTCDate(beijing.getUTCDate() + 1)
    else if (beijing.getUTCHours() >= 2) return t('今日待运行','Due today')
    return `${beijing.toISOString().slice(0, 10)} 02:00`
  }
  function scheduleWindow(now) {
    const beijing = now + 8 * 3600000
    return Math.floor(beijing / dayMs) * 2 + Number(beijing % dayMs >= 2 * 3600000)
  }
  function watchSchedule(workspace, observed, refresh, clock, page) {
    const ctrl = new AbortController()
    const windowAtStart = scheduleWindow(Date.now())
    let reading = false
    async function probe() {
      if (reading || page.hidden) return
      if (scheduleWindow(Date.now()) !== windowAtStart) return refresh()
      reading = true
      try {
        const job = await call('reviewStatus', undefined, workspace, ctrl.signal)
        if (!ctrl.signal.aborted && (job.running || job.at !== observed.at)) refresh()
      } catch { /* A passive probe must not mask a foreground operation's feedback. */ }
      finally { reading = false }
    }
    const timer = clock.setInterval(probe, 30000)
    page.addEventListener('visibilitychange', probe, { signal: ctrl.signal })
    return () => { ctrl.abort(); clock.clearInterval(timer) }
  }
  function runSummary(r, t) {
    const changed = [r.added, r.updated, r.merged, r.invalidated, r.cluesAdded].some(n => n > 0)
    switch (r.result) {
      case 'unchanged':
        if (r.local) return t('本地校验完成，未调用模型','Local checks complete · no model calls')
        if (r.filtered) return t('新增分片不含可提取材料，未调用模型','No extractable material in new chunks · no model calls')
        if (r.message || r.processed || r.running || r.skipped) return t(r.message || '无新增可核验内容，未调用模型','No new verifiable material · no model calls')
        return t('无新增内容','No new material')
      case 'limited': return t('已达额度，未完成部分下次继续','Limit reached · remaining work resumes next time')
      case 'failed': return t('复盘失败','Review failed')
      case 'cancelled': return t('已停止','Stopped')
      case 'completed': return changed ? t('已完成','Completed') : t('已完成，暂无新结论','Completed · no new conclusions')
      default: return t('结果未知','Result unavailable')
    }
  }
  function reviewFeedback(r, t) {
    const parts = []
    if (Number.isInteger(r.total)) parts.push(r.archives > 0 ?
      t(`已检查 ${r.total - r.archives} 个会话、${r.archives} 份归档`, `Checked ${r.total - r.archives} chats and ${r.archives} archives`) :
      t(`已检查 ${r.total} 个会话`, `Checked ${r.total} chats`))
    if (r.unchanged && (r.unchanged !== r.total || Number.isInteger(r.filtered))) parts.push(t(`${r.unchanged} 项无变化`, `${r.unchanged} unchanged`))
    if (r.running) parts.push(t(`${r.running} 个运行中暂跳过`, `${r.running} busy and skipped`))
    if (r.skipped) parts.push(r.archives ? t(`跳过 ${r.skipped} 项`, `Sources skipped: ${r.skipped}`) : t(`跳过 ${r.skipped} 个会话`, `Chats skipped: ${r.skipped}`))
    if (r.migrationRequired) parts.push(t(`${r.migrationRequired} 个会话需迁移`, `Chats requiring migration: ${r.migrationRequired}`))
    if (r.empty) parts.push(t(`${r.empty} 项无可用内容`, `Sources without usable content: ${r.empty}`))
    if (r.filtered) parts.push(t(`${r.filtered} 个分片未送模型分析`, `Chunks not sent to the model: ${r.filtered}`))
    if (r.cluesAdded) parts.push(t(`新增 ${r.cluesAdded} 条待核验线索`, `New unverified leads: ${r.cluesAdded}`))
    if (r.failed) parts.push(t(`${r.failed} 个失败`, `${r.failed} failed`))
    if (r.pending) parts.push(t(`${r.pending} 个分片待处理`, `${r.pending} chunks pending`))
    if (r.result === 'unchanged' && !r.local && !r.running && !r.skipped && !r.filtered && (!r.message || r.total === 0)) {
      parts.push(r.total === 0 ? t('没有可复盘的会话','No eligible chats') :
        r.processed ? t('没有可提炼的材料','No material eligible for extraction') : t('暂无新增内容','No new material'))
    } else if (r.local && r.result === 'unchanged') parts.push(t('未选模型，仅本地校验','No model selected · local checks only'))
    else parts.push(runSummary(r, t))
    if (r.calls === 0) parts.push(t('未消耗额度','No quota used'))
    else if (r.calls > 0) parts.push(t(`调用模型 ${r.calls} 次`, `${r.calls} model calls`))
    return parts.join(' · ')
  }
  function manualResult(at, job, result, t) {
    if (job?.at === at && job.running) return null
    if (job?.at === at && job.error) return { text: job.error, error: true }
    if (result?.at === at && result.automatic === false) return { text: reviewFeedback(result, t), error: result.result === 'failed' }
    return { text: t('手动复盘已结束，未能读取对应结果，请刷新核对。','Manual review ended. Refresh to check its result.') }
  }
  function reviewStatusText(job, latest, t) {
    if (job.running || job.error) return ''
    // The poll can finish before the full snapshot arrives. Never present the
    // previous outcome as this review's answer, even if that refresh fails.
    if (job.at && (!latest || job.at > latest.at)) return job.stage === '已达每日额度'
      ? t('今日额度已用完，未启动复盘。','Daily limit reached. Review not started.')
      : t('复盘已结束，结果尚未同步。若未更新，请刷新。','Review ended. Refresh if the result does not appear.')
    return latest ? reviewFeedback(latest, t) : ''
  }
  function reviewResults({ lastRun, runs = [] }) {
    const latest = lastRun || runs[0]
    // Empty checks are reported once, without padding the persisted history.
    const earlier = latest && latest.at === runs[0]?.at ? runs.slice(1) : runs
    return { latest, earlier }
  }
  function diagnosticLines(d, t) {
    if (!d) return []
    const count = n => Number.isSafeInteger(n) && n >= 0 ? n : '—'
    const line = (...pairs) => pairs.map(([name, n]) => `${name} ${count(n)}`).join(' · ')
    return [
      line([t('代码读取','Code calls'), d.codeCalls], [t('保留','Kept'), d.codeKept], [t('路径拦截','Blocked path'), d.codeBlockedPath],
        [t('后缀拦截','Unsupported suffix'), d.codeBlockedSuffix], [t('规则拦截','Blocked by rule'), d.codeBlockedRule],
        [t('投影拦截','Blocked at projection'), d.codeBlockedProjection], [t('重复或超限','Duplicate or capped'), d.codeLimited]),
      line([t('表结构读取','Schema calls'), d.schemaCalls], [t('保留','Kept'), d.schemaKept], [t('解析失败','Parse failures'), d.schemaParseFailed],
        [t('无结果或错误','Empty or error'), d.schemaUnavailable], [t('已过期','Expired'), d.schemaExpired], [t('重复或超限','Duplicate or capped'), d.schemaLimited]),
      line([t('扫描分片','Chunks scanned'), d.chunksScanned], [t('含证据分片','Chunks with evidence'), d.chunksWithEvidence],
        [t('模型格式错误','Malformed responses'), d.parseFailed], [t('未通过准入','Not admitted'), d.rejected], [t('写入时跳过的知识','Facts skipped at apply'), d.factsSkippedAtApply]),
      line([t('提炼调用','Extraction calls'), d.extractionCalls], [t('验证调用','Verification calls'), d.verificationCalls],
        [t('输入 Token','Input tokens'), d.inputTokens], [t('输出 Token','Output tokens'), d.outputTokens]),
    ]
  }
  function pendingClues(clues) {
    return clues.filter(c => !c.status || c.status === 'pending').sort((a, b) =>
      (b.seenCount ?? 0) - (a.seenCount ?? 0) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))
  }
  function rebuildPlan(snap, t) {
    const { settings, job } = snap.evolution
    const { facts, runtime, rebuildRevision } = snap.v2
    const reason = job?.running ? t('请等待当前复盘结束。','Wait for the running review to finish.') :
      snap.sync?.running ? t('请等待代码同步结束。','Wait for repository sync to finish.') :
      !settings.model ? t('请先保存复盘模型。','Save a review model first.') :
      runtime.calls >= settings.limit ? t('已达每日额度，额度恢复后才能清空重建。','Daily limit reached. Rebuild when the budget resets.') :
      !rebuildRevision ? t('请刷新工作台。','Refresh the workbench.') : ''
    if (reason) return { reason }
    const scope = t(`备份后清空 ${facts.length} 条可见知识及其余知识数据、${runtime.runs.length} 条复盘记录、进度和召回统计。保留原始会话、归档、代码、配置和当日已用额度。`,
      `Back up and clear ${facts.length} visible entries and all other knowledge data, ${runtime.runs.length} reviews, progress and recall counts. Keep chats, archives, code, settings and today's usage.`)
    const cost = `${settings.provider} / ${settings.model} · ${t('今日已用','Used today')} ${runtime.calls}/${settings.limit}`
    return { scope, cost,
      args: reviewArgs(snap, 'rebuildKnowledge', { confirm: true, revision: rebuildRevision }) }
  }
  function syncSummary(last, t) {
    const { updated, unchanged, skipped, failed, stopped } = last
    return [last.scheduled ? t('自动同步','Automatic') : t('手动同步','Manual'),
      t(`更新 ${updated}`, `${updated} updated`), t(`已是最新 ${unchanged}`, `${unchanged} unchanged`),
      skipped && t(`跳过 ${skipped}`, `${skipped} skipped`), failed && t(`失败 ${failed}`, `${failed} failed`),
      stopped && t(`未执行 ${stopped}`, `${stopped} not run`)].filter(Boolean).join(' · ')
  }
  // Schedule the next read only after the previous one settled. Never retry a mutation.
  function watchReview(workspace, update, fail, clock, method = 'reviewStatus') {
    const ctrl = new AbortController()
    const { signal } = ctrl
    let timer
    let failures = 0
    async function read() {
      try {
        const job = await call(method, undefined, workspace, signal)
        if (signal.aborted) return
        failures = 0
        update(job)
        if (job.running) timer = clock.setTimeout(read, 1800)
      } catch (error) {
        if (signal.aborted) return
        const delay = [2000, 4000, 8000][failures++]
        if (delay) timer = clock.setTimeout(read, delay)
        fail(error, delay)
      }
    }
    timer = clock.setTimeout(read, 1200)
    return () => { ctrl.abort(); clock.clearTimeout(timer) }
  }
  return { call, repoArgs, latest, candidates, filterFacts, libraryView, relatedFacts, verificationInfo, modelNotice, historyNotice, archiveNotice,
    settingsArgs, settingsPlan, reviewArgs, nextReview, runSummary, manualResult, reviewStatusText, reviewResults, diagnosticLines, pendingClues, rebuildPlan, watchReview, watchSchedule, scheduleWindow, syncSummary }
}

if (typeof window !== 'undefined') window.__ModuleLoader__.load({
  id: '@opc/dsh-workbench',
  factory(require) {
    const React = require('react')
    const { createElement: h, useState, useEffect, useRef, useSyncExternalStore } = React
    const { call, repoArgs, latest, candidates, libraryView, relatedFacts, verificationInfo, modelNotice, historyNotice, archiveNotice, settingsArgs,
      settingsPlan, reviewArgs, nextReview, runSummary, manualResult, reviewStatusText, reviewResults, diagnosticLines, pendingClues, rebuildPlan, watchReview, watchSchedule, syncSummary } = opcClient((path, init) => window.fetch(path, init))
    const styles = `
.opc-dsh {--fg:var(--dsw-alias-label-primary);--sub:var(--dsw-alias-label-secondary);--line:var(--dsw-alias-border-l1);--line2:var(--dsw-alias-border-l2);--bg:var(--dsw-alias-bg-base);--soft:var(--dsw-alias-bg-layer-1);--soft2:var(--dsw-alias-bg-layer-2);--brand:var(--dsw-alias-brand-primary);--good:var(--dsw-alias-state-success-primary);--warn:var(--dsw-alias-state-warn-primary);--idle:var(--dsw-alias-state-idle-primary);--error:var(--dsw-alias-state-error-primary);--tint:color-mix(in srgb,var(--brand) 8%,var(--bg));width:100%;height:100%;min-height:0;overflow:auto;color:var(--fg);background:var(--bg);font-size:14px;line-height:1.55;container-type:inline-size;overflow-wrap:anywhere;scroll-padding-top:22px}
.opc-dsh * {box-sizing:border-box;min-width:0}
.opc-dsh .inner,.opc-dsh main {max-width:1112px;margin:0 auto;padding:0 32px}
.opc-dsh main {padding-bottom:56px}
.opc-dsh h1,.opc-dsh h2,.opc-dsh h3,.opc-dsh p {margin:0}
.opc-dsh h1 {font-size:33px;line-height:1.25;letter-spacing:.5px;font-weight:700;max-width:56%;overflow-wrap:anywhere}
.opc-dsh h2 {font-size:18px;font-weight:650;letter-spacing:.1px;display:flex;align-items:center;gap:9px;line-height:26px}
.opc-dsh h2 .ico {width:20px;height:20px;color:var(--brand)}
.opc-dsh h3 {font-size:16px;font-weight:600;line-height:1.55;overflow-wrap:anywhere}
.opc-dsh .ico {width:17px;height:17px;flex:none;display:block}
.opc-dsh small,.opc-dsh .muted {color:var(--sub);font-size:13px}
.opc-dsh time {color:var(--sub);font-size:12px;white-space:nowrap;font-variant-numeric:tabular-nums}
.opc-dsh .row,.opc-dsh .line,.opc-dsh .split,.opc-dsh .end {display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.opc-dsh .split {justify-content:space-between}
.opc-dsh .end {justify-content:flex-end}
.opc-dsh .space {flex:1 1 220px}
.opc-dsh .grow {flex:1 1 0}
.opc-dsh .muted {color:var(--sub)}
.opc-dsh .bad {color:var(--error)}
.opc-dsh .good {color:var(--good)}
.opc-dsh .pill {border-radius:7px;padding:1px 7px;color:var(--sub);background:var(--soft2);font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}
.opc-dsh .page-header {position:static;background:transparent;border:0;padding-top:24px}
.opc-dsh .hero {position:relative;isolation:isolate;overflow:hidden;border:1px solid color-mix(in srgb,var(--brand) 20%,var(--line));background:linear-gradient(112deg,var(--bg) 2%,color-mix(in srgb,var(--brand) 4%,var(--bg)) 46%,color-mix(in srgb,var(--brand) 13%,var(--bg)));border-radius:20px;box-shadow:0 3px 10px color-mix(in srgb,var(--fg) 4%,transparent);padding:24px 30px;min-height:184px;display:flex;flex-direction:column;align-items:flex-start;justify-content:space-between;gap:13px}
.opc-dsh .art {position:absolute;z-index:-1;right:40px;bottom:0;height:100%;width:auto;max-width:none;pointer-events:none;user-select:none}
.opc-dsh .brand {display:flex;align-items:center;gap:10px;font-size:15px;font-weight:620;color:var(--sub)}
.opc-dsh .brandmark {width:32px;height:32px;border-radius:9px;display:grid;place-items:center;color:var(--bg);background:linear-gradient(145deg,color-mix(in srgb,var(--brand) 70%,var(--bg)),var(--brand));box-shadow:0 3px 7px color-mix(in srgb,var(--brand) 22%,transparent)}
.opc-dsh .brandmark .ico {width:21px;height:21px}
.opc-dsh .version {font-size:12px;font-weight:500;color:var(--sub);background:var(--tint);border-radius:6px;padding:1px 7px}
.opc-dsh .preview {font-size:12px;font-weight:400;color:var(--sub);display:flex;align-items:center;gap:10px}
.opc-dsh .preview:before {content:"";width:1px;height:13px;background:var(--line2)}
.opc-dsh .hero-foot {display:flex;width:100%;align-items:center;justify-content:space-between;gap:16px}
.opc-dsh .metrics {--divider-gap:19px;display:flex;align-items:center;flex-wrap:wrap;column-gap:calc(2 * var(--divider-gap) + 1px);clip-path:inset(-5px)}
.opc-dsh .metric {display:flex;align-items:center;gap:7px;border:0;background:transparent;color:var(--sub);font-weight:450;padding:2px 0;font-size:14px;line-height:22px}
.opc-dsh .metric strong {font-size:16px;font-weight:650;color:var(--fg)}
.opc-dsh .metric+.metric {position:relative}
.opc-dsh .metric+.metric:before {content:"";position:absolute;inset-inline-end:calc(100% + var(--divider-gap));top:calc(50% - 8px);width:1px;height:16px;background:var(--line2);pointer-events:none}
.opc-dsh button.metric:not(:disabled):hover {background:transparent;color:var(--brand)}
.opc-dsh button.metric.bad,.opc-dsh button.metric.bad:hover {color:var(--error)}
.opc-dsh .hero-actions {display:flex;align-items:center;gap:8px;justify-content:flex-end}
.opc-dsh .hero .main {height:36px;padding:0 15px}
.opc-dsh .hero .icon-button {width:36px;height:36px}
.opc-dsh .notice-row {position:sticky;top:12px;height:0;z-index:2;pointer-events:none}
.opc-dsh .notice {display:flex;align-items:center;gap:12px;width:fit-content;max-width:min(640px,100%);margin:auto;max-height:40vh;overflow:auto;pointer-events:auto;padding:10px 14px;border:1px solid var(--line);border-radius:10px;background:var(--bg);box-shadow:0 4px 16px color-mix(in srgb,var(--fg) 12%,transparent);font-size:13px;color:var(--fg)}
.opc-dsh .notice button {flex:none}
.opc-dsh .notice.bad {color:var(--error);border-color:color-mix(in srgb,var(--error) 35%,var(--line));background:color-mix(in srgb,var(--error) 8%,var(--bg))}
.opc-dsh .notice progress {flex:1 1 80px}
.opc-dsh .tabs {display:flex;flex-wrap:wrap;justify-content:center;align-items:stretch;gap:4px 34px;border-bottom:1px solid var(--line);margin:9px 0 22px}
.opc-dsh button[role=tab] {font-size:15px;height:54px;color:var(--sub);position:relative;padding:0 3px;gap:8px;font-weight:550;flex:none;border:0;border-radius:0;background:none}
.opc-dsh button[role=tab]:hover {color:var(--brand);background:none}
.opc-dsh button[role=tab][aria-selected=true] {color:var(--brand);font-weight:650}
.opc-dsh button[role=tab][aria-selected=true]:after {content:"";position:absolute;bottom:-1px;left:0;right:0;border-radius:5px;background:var(--brand);height:3px}
.opc-dsh button[role=tab] .ico {width:18px;height:18px}
.opc-dsh .card {background:var(--bg);border:1px solid var(--line);border-radius:16px;box-shadow:0 2px 5px color-mix(in srgb,var(--fg) 4%,transparent),0 5px 16px color-mix(in srgb,var(--fg) 2%,transparent)}
.opc-dsh .composer,.opc-dsh .panel {padding:21px 24px}
.opc-dsh .composer {display:flex;flex-direction:column;gap:0}
.opc-dsh .composer textarea {min-height:94px;resize:vertical;margin:14px 0;line-height:1.7;padding:12px 14px;font-size:15px;background:var(--soft);border-radius:11px}
.opc-dsh .composer textarea:focus {background:var(--bg)}
.opc-dsh .composer-foot {display:flex;align-items:center;justify-content:flex-end;gap:10px;flex-wrap:wrap}
.opc-dsh .counter {color:var(--sub);font-size:12px;margin-right:auto;font-variant-numeric:tabular-nums}
.opc-dsh .last-session {border:0;background:transparent;color:var(--brand);padding:4px 0;font-size:13px;margin-right:auto}
.opc-dsh .composer .main,.opc-dsh .composer .secondary {padding:0 18px;height:38px}
.opc-dsh .section {margin-top:26px}
.opc-dsh .section-head {display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 1px 14px}
.opc-dsh .count {display:inline-flex;font-size:12px;line-height:21px;font-weight:600;font-variant-numeric:tabular-nums;background:var(--soft2);border-radius:7px;color:var(--sub);justify-content:center;min-width:23px;padding:0 6px}
.opc-dsh .grid {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.opc-dsh .record {padding:18px 20px;display:flex;flex-direction:column;align-items:stretch;gap:12px;border-radius:14px;min-width:0;transition:border-color .2s,box-shadow .2s}
.opc-dsh .record:hover {border-color:color-mix(in srgb,var(--brand) 30%,var(--line));box-shadow:0 3px 13px color-mix(in srgb,var(--fg) 8%,transparent)}
.opc-dsh .record-top {display:flex;align-items:center;justify-content:space-between;gap:10px}
.opc-dsh .chip {display:inline-flex;align-items:center;gap:5px;font-size:12px;line-height:24px;padding:0 9px;border-radius:6px;color:var(--brand);background:var(--tint);font-weight:550}
.opc-dsh .chip .ico {width:14px;height:14px}
.opc-dsh .chip.purple {color:color-mix(in srgb,var(--brand) 72%,var(--fg));background:color-mix(in srgb,var(--brand) 12%,var(--bg))}
.opc-dsh .record h3 {display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.opc-dsh .record p {line-height:1.8;overflow-wrap:anywhere}
.opc-dsh .task-foot {display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:auto;padding-top:2px}
.opc-dsh .task-meta {display:flex;align-items:center;gap:12px;flex-wrap:wrap;font-size:13px;color:var(--sub)}
.opc-dsh .status {display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.opc-dsh .status:before {content:"";width:7px;height:7px;border-radius:50%;background:var(--idle)}
.opc-dsh .status.active {color:var(--good)}
.opc-dsh .status.active:before {background:var(--good)}
.opc-dsh .status.planned {color:var(--warn)}
.opc-dsh .status.planned:before {background:var(--warn)}
.opc-dsh .session-toggle {border:0;background:transparent;color:var(--sub);padding:2px 0;font-size:13px;gap:4px}
.opc-dsh .session-toggle:hover {color:var(--brand);background:transparent}
.opc-dsh .session-toggle .ico {width:14px;height:14px;transition:transform .16s}
.opc-dsh .session-toggle.open .ico {transform:rotate(90deg)}
.opc-dsh .record-actions {display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.opc-dsh .continue-new {border:1px solid transparent;background:transparent;color:var(--sub);font-size:13px;padding:6px 10px;border-radius:8px}
.opc-dsh .continue-new:hover {color:var(--brand);background:var(--tint)}
.opc-dsh .record .inset {margin-top:2px;padding:14px;background:var(--soft);border:1px solid var(--line);border-radius:11px;display:grid;gap:10px}
.opc-dsh .record .inset .split {gap:8px}
.opc-dsh .record .inset code {font-size:12px}
.opc-dsh .link-button {border:0;background:transparent;color:var(--brand);font-size:13px;padding:4px 6px;gap:5px;border-radius:7px}
.opc-dsh .link-button:hover {background:var(--tint);color:var(--brand)}
.opc-dsh .link-button .ico {width:15px;height:15px}
.opc-dsh .empty {grid-column:1/-1;padding:26px;text-align:center;color:var(--sub);border-style:dashed}
.opc-dsh .blocked-banner {display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;padding:14px 18px}
.opc-dsh .panel {display:flex;flex-direction:column;gap:15px;min-width:0}
.opc-dsh .panel>p {font-size:13px;line-height:1.7}
.opc-dsh .panel>p:not(.bad) {color:var(--sub)}
.opc-dsh main>.panel+.panel {margin-top:16px}
.opc-dsh .settings {display:grid;grid-template-columns:205px minmax(0,1fr);gap:20px;align-items:start}
.opc-dsh .side {display:grid;gap:4px;padding:10px;position:sticky;top:16px}
.opc-dsh .setting-link {justify-content:flex-start;border:0;background:transparent;border-radius:8px;padding:11px 12px;gap:10px;color:var(--sub);font-size:14px}
.opc-dsh .setting-link:hover,.opc-dsh .setting-link.current {background:var(--tint);color:var(--brand)}
.opc-dsh .setting-link.current {font-weight:600;box-shadow:inset 3px 0 0 var(--brand)}
.opc-dsh .settings-body {display:grid;gap:16px;min-width:0}
.opc-dsh label.field {display:grid;gap:6px;font-size:13px;color:var(--sub);min-width:0}
.opc-dsh .stack {display:grid;gap:12px}
.opc-dsh .inset {display:grid;gap:10px;padding:14px;background:var(--soft);border:1px solid var(--line);border-radius:11px}
.opc-dsh .fields {display:flex;gap:12px;align-items:end;flex-wrap:wrap}
.opc-dsh .fields label.field {flex:1 1 120px;font-size:13px;color:var(--sub);display:grid;gap:6px;min-width:0}
.opc-dsh .fields label.long,.opc-dsh .fields label.space {flex:3 1 245px}
.opc-dsh .switch-row {display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;padding-top:13px;border-top:1px solid var(--line);cursor:pointer;font-size:14px;font-weight:500}
.opc-dsh .switch-row .switch-copy {display:grid;gap:2px}
.opc-dsh .switch-row small {display:block;font-weight:400}
.opc-dsh input.toggle-input[type=checkbox] {-webkit-appearance:none;appearance:none;position:relative;flex:none;width:38px;height:22px;margin:0;border:0;border-radius:20px;background:var(--line2);cursor:pointer;transition:background .16s}
.opc-dsh input.toggle-input[type=checkbox]:before {content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--bg);box-shadow:0 1px 3px color-mix(in srgb,var(--fg) 18%,transparent);transition:transform .16s}
.opc-dsh input.toggle-input[type=checkbox]:checked {background:var(--brand)}
.opc-dsh input.toggle-input[type=checkbox]:checked:before {transform:translateX(16px)}
.opc-dsh input.toggle-input[type=checkbox]:disabled {opacity:.45;cursor:not-allowed}
.opc-dsh .daily-row {display:grid;gap:8px}
.opc-dsh .repo-fields {display:grid;grid-template-columns:minmax(0,1fr) 130px 130px auto;gap:10px;align-items:end}
.opc-dsh .repo-item {border-top:1px solid var(--line);padding-top:13px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.opc-dsh .repo-item strong {display:block;font-size:14px;font-weight:600;overflow-wrap:anywhere}
.opc-dsh .repo-item .muted {margin-top:2px;font-size:12px}
.opc-dsh .source-group {display:grid;gap:10px}
.opc-dsh .source-group>.muted {font-size:13px;font-weight:600;color:var(--fg)}
.opc-dsh .connector-fields {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.opc-dsh .connector-slot {display:grid;gap:6px;font-size:13px;color:var(--sub)}
.opc-dsh .connector-slot select {width:100%}
.opc-dsh .picked {font:12px/1.4 ui-monospace,monospace;color:var(--sub);overflow-wrap:anywhere}
.opc-dsh pre {max-height:320px;overflow:auto;padding:14px;background:var(--soft);border:1px solid var(--line);border-radius:9px;margin:0;font:12px/1.7 ui-monospace,monospace;overflow-wrap:anywhere;white-space:pre-wrap}
.opc-dsh code {font:12px/1.65 ui-monospace,monospace;overflow-wrap:anywhere}
.opc-dsh .stats {display:grid;grid-template-columns:repeat(4,1fr);gap:8px;padding:14px;border-radius:10px;background:var(--soft)}
.opc-dsh .stats b {display:block;font-size:20px;font-weight:550;font-variant-numeric:tabular-nums}
.opc-dsh .stats div {padding-left:12px;border-left:1px solid var(--line)}
.opc-dsh .stats div:first-child {border:0;padding-left:0}
.opc-dsh .fact-preview {white-space:pre-wrap;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}
.opc-dsh .fact-pages {display:flex;align-items:center;justify-content:center;gap:14px;flex-wrap:wrap}
.opc-dsh input:not([type=checkbox]),.opc-dsh textarea,.opc-dsh select,.opc-dsh button {border:1px solid var(--line2);border-radius:9px;background:var(--bg);color:var(--fg);font:inherit;padding:7px 12px;line-height:20px}
.opc-dsh button {display:inline-flex;align-items:center;justify-content:center;gap:7px;cursor:pointer;font-size:13px;font-weight:550;max-width:100%;white-space:normal;transition:background .16s,color .16s,border-color .16s,box-shadow .16s}
.opc-dsh button:where(:not(:disabled):hover) {background:var(--soft);color:var(--fg)}
.opc-dsh button.main,.opc-dsh button.primary {background:var(--brand);color:var(--bg);border-color:var(--brand);box-shadow:0 2px 4px color-mix(in srgb,var(--brand) 22%,transparent)}
.opc-dsh button:is(.main,.primary):not(:disabled):hover {background:color-mix(in srgb,var(--brand) 88%,var(--fg));color:var(--bg);border-color:var(--brand)}
.opc-dsh button.secondary {color:var(--brand);border-color:color-mix(in srgb,var(--brand) 24%,var(--line));background:var(--tint)}
.opc-dsh button.secondary:not(:disabled):hover {background:color-mix(in srgb,var(--brand) 13%,var(--bg));color:var(--brand)}
.opc-dsh button.light {color:var(--sub);background:transparent;border-color:transparent;padding:5px 7px}
.opc-dsh button.light:not(:disabled):hover {color:var(--brand);background:var(--tint)}
.opc-dsh button.icon-button {padding:0;width:36px;height:36px;flex:none}
.opc-dsh button:disabled {cursor:not-allowed;opacity:.48}
.opc-dsh :focus-visible {outline:2px solid var(--brand);outline-offset:2px}
.opc-dsh input:not([type=checkbox]),.opc-dsh textarea,.opc-dsh select,.opc-dsh progress {width:100%;accent-color:var(--brand)}
.opc-dsh input:not([type=checkbox]):focus,.opc-dsh textarea:focus,.opc-dsh select:focus {outline:0;border-color:color-mix(in srgb,var(--brand) 70%,var(--line));box-shadow:0 0 0 3px color-mix(in srgb,var(--brand) 12%,transparent)}
.opc-dsh ::placeholder {color:var(--sub);opacity:.8}
.opc-dsh textarea {resize:vertical;min-height:82px}
.opc-dsh input[type=checkbox] {width:16px;height:16px;margin:0;flex:none;accent-color:var(--brand)}
.opc-dsh progress {display:block;height:5px;margin:0}
.opc-dsh summary {cursor:pointer;font-weight:550}
.opc-dsh details[open]>summary {margin-bottom:12px}
.opc-dsh .fact-tags {display:flex;flex-wrap:wrap;gap:8px}
.opc-dsh .fact-tags button {border-radius:20px;padding:5px 12px;color:var(--sub)}
.opc-dsh .fact-tags button[aria-pressed=true] {color:var(--brand);background:var(--tint);border-color:var(--brand)}
.opc-dsh .fact-tags b {font-size:12px;font-weight:500;font-variant-numeric:tabular-nums}
.opc-dsh button.library-record {display:flex;text-align:start;align-items:stretch;justify-content:flex-start;gap:10px;padding:16px 18px;font-size:14px;font-weight:400;overflow-wrap:anywhere}
.opc-dsh .library-record strong {font-size:16px;line-height:1.5}
.opc-dsh .needs-review {color:var(--warn);font-weight:600}
.opc-dsh .library-record .split:last-child {margin-top:auto;color:var(--sub);font-size:13px}
.opc-dsh .fact-drawer {margin:0 0 0 auto;inset:0;width:min(540px,100%);height:100%;max-height:100%;max-width:100%;background:var(--bg);color:var(--fg);border:0;border-inline-start:1px solid var(--line);padding:0;overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere}
.opc-dsh .fact-drawer::backdrop {background:color-mix(in srgb,var(--fg) 18%,transparent)}
.opc-dsh .drawer-head {position:sticky;top:0;background:var(--bg);padding:14px 20px;border-bottom:1px solid var(--line)}
.opc-dsh .fact-drawer .panel {gap:18px}
.opc-dsh .fact-drawer .panel>p.fact-text {white-space:pre-wrap;line-height:1.85;font-size:15px;color:var(--fg);user-select:text}
.opc-dsh .fact-drawer details,.opc-dsh .maintenance {border-top:1px solid var(--line);padding-top:16px}
.opc-dsh button.bad {border-color:var(--error);color:var(--error)}
.opc-dsh .review-timing {display:flex;gap:12px 24px;flex-wrap:wrap}
.opc-dsh .review-timing>div {flex:1 1 165px}
.opc-dsh .review-timing strong {display:block;font-variant-numeric:tabular-nums}
.opc-dsh .review-list {display:grid;gap:0;list-style:none;margin:0;padding:0 18px}
.opc-dsh .review-list>li {padding:14px 0;display:grid;gap:5px}
.opc-dsh .review-list>li+li {border-top:1px solid var(--line)}
.opc-dsh .review-clues {max-height:24rem;overflow:auto;overflow-wrap:anywhere}
.opc-dsh .review-clues .pill {justify-self:start}
@container (max-width:960px) {
  .opc-dsh .grid {grid-template-columns:1fr}
  .opc-dsh .hero {padding:22px 24px;min-height:174px}
  .opc-dsh .art {height:81%;right:-26px;bottom:22%}
  .opc-dsh .settings {grid-template-columns:1fr}
  .opc-dsh .side {position:static;display:flex;flex-wrap:wrap;gap:4px;padding:8px}
  .opc-dsh .setting-link {padding:7px 10px;font-size:13px}
  .opc-dsh .record {padding:18px 20px}
  .opc-dsh .metrics {--divider-gap:14px}
  .opc-dsh .repo-fields {grid-template-columns:1fr 1fr auto}
  .opc-dsh .repo-fields>label:first-child {grid-column:1/-1}
  .opc-dsh .connector-fields {grid-template-columns:repeat(2,minmax(0,1fr))}
}
@container (max-width:740px) {
  .opc-dsh .inner,.opc-dsh main {padding-inline:16px}
  .opc-dsh .page-header {padding-top:16px}
  .opc-dsh .art {height:125px;right:-44px;bottom:auto;top:0}
  .opc-dsh .hero {padding:19px 20px;gap:12px}
  .opc-dsh .hero-foot {flex-direction:column;align-items:flex-start;gap:14px}
  .opc-dsh .hero-actions {align-self:flex-end}
  .opc-dsh .metrics {margin-top:5px}
  .opc-dsh .tabs {gap:clamp(10px,3.4cqw,34px);margin:4px 0 16px}
  .opc-dsh button[role=tab] {font-size:14px;padding:0 2px;height:51px;gap:5px}
  .opc-dsh button[role=tab] .ico {width:16px;height:16px}
  .opc-dsh .panel,.opc-dsh .composer,.opc-dsh .record {padding:16px}
  .opc-dsh .section {margin-top:21px}
  .opc-dsh .section-head {margin-bottom:12px}
  .opc-dsh .grid {gap:12px}
  .opc-dsh .brand {gap:7px}
  .opc-dsh .preview {gap:6px}
  .opc-dsh h1 {font-size:28px}
  .opc-dsh .composer textarea {margin:12px 0}
  .opc-dsh .composer .main,.opc-dsh .composer .secondary {padding:0 14px}
  .opc-dsh .counter {display:none}
  .opc-dsh .side .ico {display:none}
  .opc-dsh .fields label.long,.opc-dsh .fields label.space {flex-basis:100%}
  .opc-dsh .stats {grid-template-columns:repeat(2,minmax(0,1fr))}
  .opc-dsh .stats div:nth-child(3) {border:0;padding-left:0}
}
@container (max-width:540px) {
  .opc-dsh .art {height:108px;right:-52px;top:2px}
  .opc-dsh .hero {padding:16px;gap:10px;border-radius:16px}
  .opc-dsh .brand {font-size:13px}
  .opc-dsh .brandmark {width:27px;height:27px}
  .opc-dsh .brandmark .ico {width:18px;height:18px}
  .opc-dsh .version {display:none}
  .opc-dsh .preview {font-size:11px}
  .opc-dsh h1 {font-size:26px}
  .opc-dsh .metrics {width:100%;--divider-gap:10px}
  .opc-dsh .metric {font-size:12px;gap:4px}
  .opc-dsh .metric .ico {width:15px;height:15px}
  .opc-dsh .metric strong {font-size:14px}
  .opc-dsh .hero .main {height:32px;font-size:13px}
  .opc-dsh .hero .icon-button {width:32px;height:32px}
  .opc-dsh .tabs .ico {display:none}
  .opc-dsh button[role=tab] {font-size:14px}
  .opc-dsh button {font-size:14px}
  .opc-dsh .task-foot {flex-wrap:wrap;gap:8px}
  .opc-dsh .record-actions {margin-left:auto;gap:6px}
  .opc-dsh .record h3 {font-size:15px}
  .opc-dsh .continue-new,.opc-dsh .task-meta {font-size:12px}
  .opc-dsh .task-meta {gap:8px}
  .opc-dsh h2 {font-size:17px}
  .opc-dsh .composer textarea {font-size:14px;min-height:100px}
  .opc-dsh .connector-fields {grid-template-columns:1fr}
}
@container (max-width:420px) {
  .opc-dsh .inner,.opc-dsh main {padding-inline:12px}
  .opc-dsh .art {height:min(94px,27cqw);right:-52px}
  .opc-dsh .hero {padding:14px}
  .opc-dsh .metrics {--divider-gap:7px}
  .opc-dsh .metric .ico {display:none}
  .opc-dsh .tabs {gap:4px 14px}
  .opc-dsh button[role=tab] {font-size:13px;height:48px}
  .opc-dsh .composer .main,.opc-dsh .composer .secondary {padding:0 11px}
  .opc-dsh .record-actions {gap:3px}
  .opc-dsh .continue-new {padding:5px 6px}
  .opc-dsh .repo-fields {grid-template-columns:1fr 1fr}
  .opc-dsh .repo-fields>button {grid-column:1/-1}
  .opc-dsh .stats {grid-template-columns:1fr 1fr}
}
    `
    function Icon({ size = 18 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round', strokeLinecap: 'round', 'aria-hidden': true },
        h('rect', { x: 3, y: 5, width: 18, height: 15, rx: 3 }),
        h('path', { d: 'M8 5V3h8v2M7 10l3 2.5L7 15m6 0h4' }))
    }
    // Isolate the illustration's gradients and <use> references from the host DOM.
    const storefront = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(`<svg viewBox="0 0 620 190" fill="none" xmlns="http://www.w3.org/2000/svg">
<defs>
 <linearGradient id="sky" x2="0" y2="1"><stop stop-color="#cfdefe"/><stop offset="1" stop-color="#eaf1ff"/></linearGradient>
 <linearGradient id="glass" x2=".4" y2="1"><stop stop-color="#8bb2ff"/><stop offset="1" stop-color="#d3e5ff"/></linearGradient>
 <linearGradient id="sidewall" x2="1" y2=".5"><stop stop-color="#98baff"/><stop offset="1" stop-color="#c1d7ff"/></linearGradient>
 <linearGradient id="awning" x2="0" y2="1"><stop stop-color="#789fff"/><stop offset="1" stop-color="#487cf6"/></linearGradient>
 <linearGradient id="tree" x2="1" y2=".6"><stop stop-color="#c3d9ff"/><stop offset="1" stop-color="#89b0ff"/></linearGradient>
 <pattern id="windows" width="10" height="11" patternUnits="userSpaceOnUse"><rect x="2" y="2" width="4" height="6" rx="1" fill="#fff" opacity=".7"/></pattern>
 <pattern id="dots" width="15" height="15" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r=".85" fill="#97b5f7"/></pattern>
 <g id="tower"><rect width="36" height="112" rx="3" fill="url(#sky)"/><path d="M5 6h26v99H5z" fill="url(#windows)"/></g>
 <g id="poplar"><ellipse cy="1" rx="12" ry="3" fill="#a2bdfc" opacity=".5"/><path d="M0-7C-22-7-9-57 0-57s22 50 0 50" fill="url(#tree)"/><path d="M0 0v-34m0 15 6-8m-6 14-6-6" stroke="#6996f1" stroke-width="1.5" stroke-linecap="round"/></g>
</defs>
<path d="M87 149Q188 97 258 127T475 103T630 94V190H87Z" fill="#dce8ff" opacity=".55"/>
<path d="M60 135h558M93 152h527M154 173h466M261 118l-161 72m212-69-85 69m152-69 66 69m-9-69 162 69" stroke="#c8d9fc" opacity=".55"/>
<path d="M92 19h121v75H92zM505 0h106v73H505z" fill="url(#dots)" opacity=".5"/>
<g opacity=".7"><use href="#tower" transform="translate(121 104) scale(.68 .35)"/><use href="#tower" transform="translate(152 77) scale(.86 .62)"/><use href="#tower" transform="translate(188 92) scale(1 .48)"/><use href="#tower" transform="translate(215 56) scale(.95 .8)"/><use href="#tower" transform="translate(240 86) scale(1 .53)"/><use href="#tower" transform="translate(431 76) scale(1 .65)"/><use href="#tower" transform="translate(473 53) scale(1.2 .91)"/><use href="#tower" transform="translate(522 87) scale(1.1 .68)"/><use href="#tower" transform="translate(551 69) scale(.8 .79)"/><use href="#tower" transform="translate(588 101) scale(1.2 .48)"/></g>
<g fill="white" opacity=".9"><path d="M117 72q0-10 12-10c3-19 31-22 36-2q12-3 15 12Z"/><path d="M432 40q0-8 10-8c4-16 25-15 29-1q12-1 13 9Z"/><path d="M540 59q2-7 10-7 10-23 24 0 9 0 9 7Z"/></g>
<g stroke="#91aff6" stroke-width="2" stroke-linecap="round"><path d="M196 43v10m-5-5h10m247 8v8m-4-4h8M104 94v6m-3-3h6"/><circle cx="258" cy="28" r="2" stroke-width="1.5"/><circle cx="534" cy="32" r="2.5" stroke-width="1.5"/></g>
<ellipse cx="334" cy="160" rx="157" ry="14" fill="#a6c3fe" opacity=".25"/><use href="#poplar" transform="translate(222 150) scale(.9)"/><use href="#poplar" transform="translate(243 148) scale(1.33)"/><use href="#poplar" transform="translate(441 147) scale(1.2)"/><use href="#poplar" transform="translate(459 144) scale(.78)"/>
<g stroke-linejoin="round"><path d="m241 150 28-12h159l-26 16H241z" fill="white"/><path d="M241 150h161v6H241z" fill="#a1bffd"/><path d="m402 150 26-12v6l-26 12z" fill="#719dfc"/>
<path d="M258 51h133v99H258z" fill="#f9fbff"/><path d="m391 51 24-13v100l-24 12z" fill="url(#sidewall)"/><path d="M253 49h141v12H253z" fill="#b8d1ff"/><path d="m253 49 24-12h141l-24 12z" fill="white"/><path d="m394 49 24-12v12l-24 12z" fill="#769ef1"/>
<path d="M267 90h79v50h-79zM353 90h29v60h-29z" fill="url(#glass)" stroke="#82a9f8" stroke-width="2"/><path d="m270 129 30-30h11l-39 39h-2zm30 9 39-39h6v4l-35 35zm55-17 24-24v11l-24 24z" fill="white" opacity=".44"/>
<path d="M306 96v44m61-47v57" stroke="#f5f8ff" stroke-width="3"/><path d="M371 122v7" stroke="#6996ef" stroke-width="2" stroke-linecap="round"/><path d="m397 91 12-6v40l-12 6z" fill="#7ea9f8"/><path d="m400 96 7-4v31l-7 4z" fill="url(#glass)"/>
<path d="M248 82h145v9q-7 13-16 3-8 10-16 0-8 10-16 0-8 10-16 0-8 10-16 0-8 10-16 0-8 10-16 0-8 10-16 0-10 10-17-2z" fill="#7394df" opacity=".22"/>
<path d="M246 81 255 60h137l-2 21Z" fill="#fff"/><path d="M246 81 255 60h15l-8 21zm32 0 7-21h15l-6 21zm32 0 5-21h16l-5 21zm32 0 4-21h15l-3 21zm32 0 2-21h16l-2 21z" fill="url(#awning)"/>
<path d="M246 81h16v6a8 8 0 0 1-16 0zm32 0h16v6a8 8 0 0 1-16 0zm32 0h16v6a8 8 0 0 1-16 0zm32 0h16v6a8 8 0 0 1-16 0zm32 0h16v6a8 8 0 0 1-16 0z" fill="#3569df"/>
<path d="M262 81h16v6a8 8 0 0 1-16 0zm32 0h16v6a8 8 0 0 1-16 0zm32 0h16v6a8 8 0 0 1-16 0zm32 0h16v6a8 8 0 0 1-16 0z" fill="#f7fbff"/><path d="m390 81 2-21 6 17-8 10z" fill="#295bc8"/>
<circle cx="324" cy="39" r="24" fill="#9abafe"/><circle cx="322" cy="38" r="23" fill="white"/><circle cx="322" cy="38" r="19" fill="url(#awning)"/><path d="M313 34h18l1 12h-20z" fill="white"/><path d="M318 35v-3a4 4 0 0 1 8 0v3" stroke="white" stroke-width="2"/><path d="M318 38q4 6 8 0" stroke="#608bfa" stroke-width="1.6" stroke-linecap="round"/>
<path d="M263 138h83v5h-83z" fill="#b6d0ff"/><path d="M350 148h35v4h-35zM346 153h43v4h-43z" fill="#d3e3ff"/>
<g transform="translate(210 130)"><path d="m0 6 13-6h29L30 6" fill="#fff"/><path d="M0 6h30v23H0z" fill="#a1befd"/><path d="m30 6 12-6v23l-12 6z" fill="#739cf5"/><path d="M11 6 23 0h8L19 6v9l-4-2-4 2z" fill="#dfeaff"/></g>
<g transform="translate(389 119)"><path d="M4 8h35l4 37H0z" fill="url(#awning)"/><path d="m39 8 7-3 6 34-9 6z" fill="#386ee1"/><path d="M12 13V7a9 9 0 0 1 18 0v6" stroke="#3164d8" stroke-width="3" stroke-linecap="round"/><path d="M14 23q7 12 15 0" stroke="white" stroke-width="3" stroke-linecap="round"/></g></g>
</svg>`)
    const glyphs = {
      terminal: h('path', { d: 'm5 6 6 6-6 6m8 0h6' }),
      repo: h('path', { d: 'M5 19V5a2 2 0 0 1 2-2h12v14H7a2 2 0 1 0 0 4h12m-1-4v4M9 3v7l2.5-2 2.5 2V3' }),
      plug: h('path', { d: 'm14 4 3 3m0 3 4-4m-9 1 4-4m-6 2 9 9m-7-7-5 5a3.6 3.6 0 0 0 5 5l5-5m-9 4-5 5' }),
      clock: [h('circle', { cx: '12', cy: '12', r: '9' }), h('path', { d: 'M12 7v5l3.5 2' })],
      swap: h('path', { d: 'M3 7h17l-4-4m5 14H4l4 4' }),
      refresh: h('path', { d: 'M20 10a8.3 8.3 0 0 0-14-4L3.5 9M3.5 4v5H9m-5 5a8.3 8.3 0 0 0 14 4l2.5-3m0 5v-5H15' }),
      home: [h('rect', { x: '3', y: '3', width: '7', height: '7', rx: '1.5' }), h('rect', { x: '14', y: '3', width: '7', height: '7', rx: '1.5' }), h('rect', { x: '3', y: '14', width: '7', height: '7', rx: '1.5' }), h('rect', { x: '14', y: '14', width: '7', height: '7', rx: '1.5' })],
      library: h('path', { d: 'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14' }),
      reviews: h('path', { d: 'M3 3v16a2 2 0 0 0 2 2h16M7 15l5-5 3 3 6-7m-5 0h5v5' }),
      settings: [h('path', { d: 'm10 2-.6 2.3-2 .9-2.1-1.1-2.4 4 1.8 1.7v4.3l-1.8 1.8 2.4 4 2.1-1.1 2 .9.6 2.3h4l.6-2.3 2-.9 2.1 1.1 2.4-4-1.8-1.8V9.8l1.8-1.7-2.4-4-2.1 1.1-2-.9L14 2z' }), h('circle', { cx: '12', cy: '12', r: '3.3' })],
      edit: h('path', { d: 'M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M9 15l1-4 9-9 3 3-9 9z' }),
      search: [h('circle', { cx: '10.5', cy: '10.5', r: '7.5' }), h('path', { d: 'm16 16 5 5' })],
      layers: h('path', { d: 'm2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5' }),
      history: h('path', { d: 'M3 4v5h5M3.5 9a9 9 0 1 1 1.8 9M12 7v5l3 2' }),
      arrow: h('path', { d: 'M4 12h16m-6-6 6 6-6 6' }),
      right: h('path', { d: 'm9 6 6 6-6 6' }),
      file: h('path', { d: 'M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10l-7-7v7h7M8 14h8m-8 3h5' }),
      folder: h('path', { d: 'M2 18V6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z' }),
    }
    const icon = (name, size = 17) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.8, strokeLinejoin: 'round', strokeLinecap: 'round', 'aria-hidden': true }, ...(Array.isArray(glyphs[name]) ? glyphs[name] : [glyphs[name]]))
    const row = (...nodes) => h('div', { className: 'line' }, ...nodes)
    const split = (...nodes) => h('div', { className: 'split' }, ...nodes)
    const muted = text => h('p', { className: 'muted' }, text)
    const title = text => h('h2', null, text)
    const strong = text => h('strong', null, text)
    const pill = text => h('span', { className: 'pill' }, text)
    const inset = (...nodes) => h('div', { className: 'inset' }, ...nodes)
    const select = (label, value, options, update, disabled = false) => h('label', { className: 'field' }, label,
      h('select', { value, disabled, onChange: e => update(e.target.value) },
        ...options.map(([key, label]) => h('option', { key, value: key }, label))))
    const date = (at, timeStyle = 'short') => at ? new Date(at).toLocaleString(undefined, { dateStyle: 'short', timeStyle }) : '—'
    const labels = (t, key) => ({
      分析: t('分析','Analysis'), 迭代: t('迭代','Iteration'),
      business: t('业务规则','Business'), architecture: t('系统架构','Architecture'), api: t('接口资料','API'),
      data: t('数据资料','Data'), troubleshooting: t('排障经验','Troubleshooting'),
      preference: t('用户偏好','Preference'), delivery: t('交付','Delivery'),
    })[key] || key

    function TaskCard({ task, ctx, ui, tasks, open, created }) {
      const { t, btn, field, blocked, busy, run, root } = ui
      const [mode, setMode] = useState('')
      const [input, setInput] = useState('')
      const [link, setLink] = useState('')
      const { id, sessionIds } = task
      const toggle = value => () => setMode(mode === value ? '' : value)
      const list = mode === 'details' ? ctx.get('sessions')?.list?.getSnapshot() : null
      const choices = list ? candidates(list, root, tasks) : []
      const sessionInfo = sid => {
        const summary = list?.byId?.[sid]
        const name = list?.projectionsBySession?.[sid]?.values?.title ?? summary?.projections?.values?.title
        return [name, summary?.updatedAt && date(summary.updatedAt)].filter(Boolean).join(' · ')
      }
      const resume = t('新会话继续', 'Continue in a new session')
      const linkLabel = t('关联已有会话', 'Link existing session')
      const statusClass = task.status === '进行中' ? 'active' : /已记录/.test(task.status) ? 'planned' : ''
      return h('article', { className: 'card record task-record' },
        h('div', { className: 'record-top' }, h('span', { className: `chip ${task.kind === '分析' ? '' : 'purple'}` },
          icon(task.kind === '分析' ? 'search' : 'layers', 14), labels(t, task.kind)), h('time', null, date(task.updatedAt))),
        h('h3', { title: task.title }, task.title),
        h('div', { className: 'task-foot' },
          h('div', { className: 'task-meta' },
            h('span', { className: `status ${statusClass}` }, task.status),
            h('button', { type: 'button', className: `session-toggle ${mode === 'details' ? 'open' : ''}`, onClick: toggle('details'), 'aria-expanded': mode === 'details' },
              `${sessionIds.length} ${t('个会话', 'sessions')}`, icon('right', 14))),
          h('div', { className: 'record-actions' },
            h('button', { type: 'button', className: 'continue-new', onClick: toggle('continue'), disabled: blocked || !!busy, 'aria-expanded': mode === 'continue' }, resume),
            btn(t('继续', 'Continue'), () => open(latest(task)), blocked || !latest(task), true))),
        mode === 'continue' && h('div', { className: 'inset' },
          muted(t('将携带任务摘要开启新会话，原会话仍会保留。', 'Start a new session with a task summary. Previous sessions are kept.')),
          h('textarea', { value: input, maxLength: 30000, rows: 2, disabled: blocked || !!busy, onChange: e => setInput(e.target.value),
            'aria-label': resume, placeholder: t('补充下一步要求（可选）', 'Next steps (optional)') }),
          row(btn(t('创建并继续','Create and continue'), () => run(resume, 'continueTask', { id, input: input.trim() }, out => {
            created(out); setInput(''); setMode('')
          }), blocked, true), btn(t('取消', 'Cancel'), toggle('continue')))),
        mode === 'details' && h('div', { className: 'inset' },
          task.folder && h('code', null, task.folder),
          task.archives?.length ? muted(task.archives.join(' · ')) : null,
          strong(t('关联会话', 'Linked sessions')),
          !sessionIds.length && muted(t('无可打开的会话，可在新会话里继续。', 'No visible sessions. Continue in a new one.')),
          ...[...sessionIds].reverse().map(sid => h('div', { className: 'split', key: sid },
            h('div', { className: 'space' }, muted(sessionInfo(sid)), h('code', null, sid)),
            btn(sid === latest(task) ? t('打开最近会话','Open latest') : t('打开','Open'), () => open(sid), blocked))),
          muted(t('关联仅用于任务管理，不影响复盘。请核对会话，关联后无法在此解绑。', 'Links organize tasks and do not affect reviews. Check the session first; you cannot unlink here.')),
          choices.length > 0 && select(t('本项目未关联的会话', 'Unlinked sessions in this project'),
            choices.some(s => s.sessionId === link) ? link : '', [['', t('从列表选择或在下方输入 ID', 'Select or enter ID below')],
              ...choices.map(s => [s.sessionId, `${sessionInfo(s.sessionId)} · ${s.sessionId}`])], setLink, blocked || !!busy),
          h('div', { className: 'line end' }, field(t('同项目会话 ID', 'Session ID in this project'), link, setLink, 'session-…', 'space', blocked),
            btn(linkLabel, () => run(linkLabel, 'linkSession', { id, sessionId: link.trim() }, out => {
              setLink(''); ui.notify(out.message || t('已关联', 'Linked'))
            }), blocked || !link.trim() || sessionIds.includes(link.trim())))))
    }

    const stats = pairs => h('div', { className: 'stats' }, ...pairs.map(([label, value]) =>
      h('div', { key: label }, h('small', null, label), h('b', null, value ?? '—'))))

    const verificationBadge = info => info && h('small', { className: info.stale ? 'needs-review' : '' }, info.badge)
    function FactDetails({ item, facts, t, selectFact }) {
      const dialog = useRef(null)
      const [copied, setCopied] = useState('')
      const info = verificationInfo(item, t)
      const related = relatedFacts(facts, item)
      useEffect(() => {
        const node = dialog.current
        node.showModal()
        return () => node.close()
      }, [])
      async function copy() {
        try {
          await navigator.clipboard.writeText(item.text)
          setCopied(t('已复制','Copied'))
        } catch {
          setCopied(t('复制失败，请手动选取正文。','Copy failed. Select the text to copy it manually.'))
        }
      }
      const close = () => { dialog.current.close(); selectFact('') }
      return h('dialog', { ref: dialog, className: 'fact-drawer', 'aria-labelledby': 'opc-fact-title',
        onCancel: e => { e.preventDefault(); close() } },
        h('div', { className: 'split drawer-head' }, pill(labels(t, item.category)),
          h('button', { type: 'button', onClick: close }, t('关闭','Close'))),
        h('div', { className: 'panel' },
          h('h2', { id: 'opc-fact-title' }, item.title),
          verificationBadge(info),
          muted(`${item.scope || t('项目通用','Project-wide')} · ${t('更新于','Updated')} ${date(item.updatedAt)}`),
          h('p', { className: 'fact-text' }, item.text),
          row(h('button', { type: 'button', onClick: copy }, t('复制结论','Copy conclusion')), h('small', { role: 'status' }, copied)),
          info && h('details', null, h('summary', null, t('验证依据','Verification basis')),
            inset(strong(info.basis), muted(`${t('验证时间','Verified at')} ${date(info.at)}`), h('p', null, info.summary),
              ...info.proofs.map((p, i) => h('div', { key: i }, h('div', null, p.label),
                h('small', null, `${t('历史观测时间','Observed at')} ${date(p.at)} · ${p.freshness}`))))),
          related.length > 0 && h('details', null, h('summary', null, t('关联知识 · 同分类和范围','Related · same category and scope')),
            h('div', { className: 'stack' }, ...related.map(f => h('button', { type: 'button', key: f.id, onClick: () => selectFact(f.id) }, f.title))))))
    }

    function FactLibrary({ snap, ui, viewReviews }) {
      const { t, btn } = ui
      const { facts = [], usage = {} } = snap.v2
      const [query, setQuery] = useState('')
      const [category, setCategory] = useState('')
      const [page, setPage] = useState(0)
      const [selected, selectFact] = useState('')
      const pageStart = useRef(null)
      const [, tick] = useState(0)
      const { active, recent, recheck, counts, items, total, current, pages } = libraryView(facts, { query, category, page })
      useEffect(() => {
        if (!Number.isFinite(recheck)) return
        const check = () => { if (Date.now() >= recheck) tick(n => n + 1) }
        const timer = window.setTimeout(check, Math.max(0, recheck - Date.now()))
        document.addEventListener('visibilitychange', check)
        return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', check) }
      }, [recheck])
      const item = active.find(f => f.id === selected)
      const turn = page => {
        setPage(page)
        pageStart.current?.focus({ preventScroll: true })
        pageStart.current?.scrollIntoView({ block: 'start' })
      }
      const search = t('搜索标题、正文、范围或依据','Search titles, text, scope or evidence')
      return h('section', { className: 'card panel' },
        split(title(t('项目知识库','Project knowledge')), btn(t('查看复盘','View reviews'), viewReviews, false, 'light')),
        stats([[t('知识总数','Total entries'), active.length], [t('近 7 日新增','Added in 7 days'), recent],
          [t('自动召回','Auto recalls'), usage.automatic], [t('主动检索','Searches'), usage.searches]]),
        usage.scope === 'memory' && muted(t('召回与检索次数仅统计本次运行。','Recall and search counts cover only this runtime.')),
        h('input', { type: 'search', value: query, 'aria-label': search, placeholder: search,
          onChange: e => { setQuery(e.target.value); setPage(0) } }),
        h('div', { className: 'fact-tags', role: 'group', 'aria-label': t('分类','Categories') },
          ...['', 'business', 'architecture', 'api', 'data', 'troubleshooting', 'delivery', 'preference'].map(key =>
            h('button', { key, type: 'button', 'aria-pressed': category === key, onClick: () => { setCategory(key); setPage(0) } },
              key ? labels(t, key) : t('全部','All'), h('b', null, counts.get(key) || 0)))),
        h('div', { ref: pageStart, tabIndex: -1, className: 'muted', 'aria-live': 'polite' },
          total ? t(`共 ${total} 条 · 第 ${current + 1} 页`, `${total} entries · Page ${current + 1}`) : active.length ?
            t('没有匹配的知识，请更换关键词或分类。','No matches. Try a different keyword or category.') :
            t('暂无已验证的知识。复盘后，有充分依据的结论会自动出现在这里。','No verified entries yet. Supported conclusions will appear here after a review.')),
        total > 0 && h('div', { className: 'grid' }, ...items.map(f => h('button', { type: 'button', key: f.id, className: 'card record library-record',
          'aria-haspopup': 'dialog', onClick: () => selectFact(f.id) },
          h('span', { className: 'split' }, h('span', { className: 'chip' }, labels(t, f.category)), h('time', null, date(f.updatedAt))),
          verificationBadge(verificationInfo(f, t)),
          strong(f.title), h('span', { className: 'fact-preview' }, f.text),
          h('span', { className: 'split' }, f.scope || t('项目通用','Project-wide'), icon('right', 15))))),
        pages > 1 && h('div', { className: 'fact-pages' }, btn(t('上一页','Previous'), () => turn(current - 1), !current),
          muted(`${current + 1} / ${pages}`), btn(t('下一页','Next'), () => turn(current + 1), current + 1 >= pages)),
        item && h(FactDetails, { key: item.id, item, facts: active, t, selectFact }))
    }

    const changes = (r, t) => [[t('新增','Added'), r.added], [t('更新','Updated'), r.updated],
      [t('合并','Merged'), r.merged], [t('清理','Removed'), r.invalidated]]
    const origin = (r, t) => r.automatic ? t('自动','Automatic') : r.automatic === false ? t('手动','Manual') : '—'
    function RunList({ runs, t }) {
      if (!runs.length) return h('div', { className: 'card empty' }, t('暂无复盘记录。','No reviews yet.'))
      return h('ol', { className: 'card review-list' }, ...runs.map((r, i) => h('li', { key: `${r.at}-${i}` },
        split(row(h('time', null, date(r.at)), h('small', null, origin(r, t))), strong(runSummary(r, t))),
        row(...changes(r, t).map(([label, n]) => h('small', { key: label }, `${label} ${n ?? '—'}`)),
          r.cluesAdded > 0 && h('small', null, t(`新增线索 ${r.cluesAdded}`, `${r.cluesAdded} new leads`)),
          h('small', null, t(`调用 ${r.calls ?? '—'} 次`, `${r.calls ?? '—'} calls`))))))
    }

    function WorkspaceReviews({ ui, snap, modelSettings, progress, draft }) {
      const { t, btn, run, blocked } = ui
      const { job = {}, settings } = snap.evolution
      const calls = job.running && Number.isInteger(job.calls) ? job.calls : snap.v2.runtime.calls
      const { latest, earlier } = reviewResults(snap.v2.runtime)
      const { clues = [], backfillAvailable } = snap.v2.runtime
      const pending = pendingClues(clues)
      const backfill = t('回补历史会话','Backfill past chats')
      const disabled = blocked || job.running || snap.sync?.running
      function requestBackfill() {
        if (!window.confirm([ui.root, `${settings.provider} / ${settings.model} · ${t('今日已用','Used today')} ${calls}/${settings.limit}`, historyNotice(t),
          t('确认回补已授权的历史会话？','Backfill authorized past chats?')].join('\n\n'))) return
        run(backfill, 'backfill', reviewArgs(snap, 'backfill', { confirm: true }))
      }
      function decide(clue, confirm) {
        const label = confirm ? t('确认入库','Confirm as knowledge') : t('忽略','Ignore')
        const question = confirm ? t('确认这条结论可供后续召回？它不会绑定实时代码。','Allow future recall of this conclusion? It is not tied to live code.') :
          t('忽略这条线索？','Ignore this lead?')
        if (window.confirm([ui.root, clue.title, clue.text, question].filter(Boolean).join('\n\n'))) {
          run(label, confirm ? 'confirmClue' : 'ignoreClue', { id: clue.id })
        }
      }
      const feedback = reviewStatusText(job, latest, t)
      const review = t('立即复盘','Review now')
      const limited = !!settings.model && calls >= settings.limit
      const timing = (label, text) => h('div', null, h('small', null, label), strong(text))
      return h(React.Fragment, null,
        h('section', { className: 'card panel' },
          split(title(t('复盘进化','Reviews')), !job.running && btn(review, () => run(review, 'reviewNow', reviewArgs(snap, 'reviewNow')),
            blocked || limited || snap.sync?.running, true)),
          h('div', { className: 'review-timing' },
            timing(t('上次复盘','Last review'), date(latest?.at || snap.v2.runtime.lastScanAt, 'medium')),
            timing(t('下次自动复盘（北京时间）','Next automatic review (Beijing)'), nextReview(snap, t)),
            timing(t('今日调用 / 上限','Calls today / limit'), `${calls ?? '—'} / ${settings.limit}`)),
          split(muted(settings.model ? `${settings.provider} / ${settings.model}` : t('未选模型，仅在本地校验已有知识。','No model selected. Only existing knowledge is checked locally.')),
            btn(t('复盘设置','Review settings'), modelSettings, false, 'light')),
          settings.model && muted(historyNotice(t)),
          settings.model && snap.v2.reviewArchives && muted(archiveNotice(t)),
          backfillAvailable && inset(split(strong(t('证据采集已升级，可按需回补历史会话。','Evidence collection improved. Backfill past chats if needed.')),
            btn(backfill, requestBackfill, disabled || limited || !settings.model || !!draft)),
            !settings.model && muted(t('请先保存复盘模型。','Save a review model first.')),
            draft && muted(t('请先保存或放弃更改再回补。','Save or discard changes before backfilling.'))),
          draft && muted(t('有未保存的更改，复盘使用已保存的设置。','Reviews use saved settings, not unsaved changes.')),
          limited && !job.running && latest?.result !== 'limited' && muted(t('今日额度已用完，明天可继续。','Daily limit reached. Continue tomorrow.')),
          progress,
          feedback && h('div', { className: 'inset', role: 'status', key: latest?.at }, feedback)),
        latest && h('section', { className: 'card panel', 'aria-live': 'polite' },
          split(title(t('最近一次成果','Latest results')), row(pill(origin(latest, t)), strong(runSummary(latest, t)))),
          stats(changes(latest, t)),
          muted(t(`处理 ${latest.processed ?? '—'} 个分片 · 调用 ${latest.calls ?? '—'} 次`, `${latest.processed ?? '—'} chunks processed · ${latest.calls ?? '—'} calls`)),
          latest.diagnostics && h('details', null, h('summary', null, t('复盘诊断','Review diagnostics')),
            inset(...diagnosticLines(latest.diagnostics, t).map((line, i) => h('p', { key: i }, line)))),
          latest.result === 'failed' && !job.error && latest.message && h('p', { className: 'bad' }, latest.message)),
        pending.length > 0 && h('details', { className: 'card panel' },
          h('summary', null, t(`待核验线索（${pending.length}）`, `Unverified leads (${pending.length})`)),
          muted(t('这些内容由模型提取，未经核验，不作为事实，也不会自动召回。','These model suggestions are not verified facts and are excluded from recall.')),
          h('ul', { className: 'review-list review-clues' }, ...pending.map((clue, i) => {
            const { category, text, id, seenCount, sourceCount, sources = [] } = clue
            const restricted = ['api', 'data', 'preference'].includes(category)
            return h('li', { key: id || i },
              split(strong(clue.title || labels(t, category)), muted(t(`出现 ${seenCount ?? '—'} 次 · ${sourceCount ?? '—'} 个来源`,
                `Seen ${seenCount ?? '—'} times · ${sourceCount ?? '—'} sources`))),
              pill(labels(t, category)), h('p', null, text),
              clue.lastSeenAt && muted(t(`首次出现 ${date(clue.firstSeenAt)} · 最近出现 ${date(clue.lastSeenAt)}`,
                `First seen ${date(clue.firstSeenAt)} · Last seen ${date(clue.lastSeenAt)}`)),
              clue.repoHints?.length > 0 && muted(`${t('仓库','Repositories')}: ${clue.repoHints.join(' · ')}`),
              clue.fileHints?.length > 0 && muted(`${t('文件','Files')}: ${clue.fileHints.join(' · ')}`),
              clue.tableHints?.length > 0 && muted(`${t('表','Tables')}: ${clue.tableHints.join(' · ')}`),
              sources.length > 0 && h('details', null, h('summary', null, t('查看来源','View sources')),
                ...sources.map((s, j) => h('div', { key: j }, s.label, ' · ', date(s.at)))),
              id && row(restricted ? muted(t('此分类需独立核验，不能手动确认。','This category requires independent verification.')) :
                btn(t('确认入库','Confirm as knowledge'), () => decide(clue, true), disabled),
              btn(t('忽略','Ignore'), () => decide(clue, false), disabled, 'light')))
          }))),
        (!latest || earlier.length > 0) && h('section', { className: 'section' },
          h('div', { className: 'section-head' }, title(t('复盘历史','Review history'))), h(RunList, { t, runs: earlier })))
    }

    function Maintenance({ ui, snap, draft }) {
      const { t, btn, run, root, blocked } = ui
      const plan = rebuildPlan(snap, t)
      const label = t('清空并重建知识库','Clear and rebuild knowledge')
      function confirmRebuild() {
        if (!plan.args || !window.confirm([root, plan.scope, plan.cost,
          t('将按已保存的授权范围从历史重新生成，可能重复计费。继续？','Rebuild from history within the saved permissions? This may incur repeat charges.')].join('\n\n'))) return
        if (!window.confirm(`${root}\n${t('确认清空并重建？停止复盘不会还原备份。','Clear and rebuild? Stopping the review will not restore the backup.')}`)) return
        run(label, 'rebuildKnowledge', plan.args)
      }
      const backup = snap.v2.runtime.lastBackup
      return h('details', { className: 'maintenance' }, h('summary', null, t('高级维护','Advanced maintenance')),
        inset(muted(t('先在项目内备份，再清空知识、线索、复盘记录和统计，从已授权的项目会话及单独授权的归档重新生成。中断后可继续复盘，无需再次清空。',
          'Back up locally, clear entries, leads, review records and counts, then rebuild from authorized chats and separately authorized archives. Resume interrupted work with a normal review.')),
          backup && muted(`${t('最近备份','Latest backup')}: ${backup}`),
          draft ? muted(t('请先保存或放弃复盘设置更改。','Save or discard review settings first.')) : plan.reason && muted(plan.reason),
          h('div', { className: 'end' }, btn(label, confirmRebuild, blocked || !!draft || !plan.args, 'bad'))))
    }

    const switchRow = (label, checked, onChange, disabled) => h('label', { className: 'switch-row' },
      h('span', { className: 'switch-copy' }, label),
      h('input', { type: 'checkbox', role: 'switch', className: 'toggle-input', 'aria-checked': !!checked, checked: !!checked, disabled: !!disabled, onChange: e => onChange(e.target.checked) }))

    function RepoSync({ ui, snap, error }) {
      const { t, btn, toggle, run, blocked, root } = ui
      const { enabled, revision, running, last, current, done, total, stopping } = snap.sync
      const count = snap.repos.length, reviewing = snap.evolution.job?.running
      const schedule = t('每日自动同步生产代码', 'Sync production code daily')
      const manual = t('立即同步全部', 'Sync all now')
      const scope = t(`本项目已关联 ${count} 个仓库。仅快进当前已检出的生产分支，不切换分支、不覆盖未提交改动。`,
        `${count} repositories linked. Only checked-out production branches are fast-forwarded. No branch switching or overwriting local changes.`)
      const timing = t('北京时间每天 01:30，DSH 运行时执行。当天错过会补跑，切换项目不影响已开启的同步。不消耗模型额度。',
        'Daily at 01:30 Beijing time while DSH runs. Missed runs catch up the same day, even after switching projects. No model usage.')
      return inset(
        split(toggle(schedule, enabled, on => {
          if (on && !window.confirm([root, scope, timing, t('也会同步今后关联的仓库。若已过 01:30，可能立即补跑。确认开启？',
            'Future linked repositories are included. A run may start shortly if past 01:30. Enable?')].join('\n\n'))) return
          run(schedule, 'setAutoSync', { enabled: on, revision }, () => ui.notify(on ? t('已开启自动同步','Daily sync enabled') : t('已关闭自动同步','Daily sync disabled')))
        }, timing, blocked || running || (!count && !enabled)),
        running ? btn(stopping ? t('正在停止…','Stopping…') : t('当前仓库完成后停止','Stop after current repository'),
          () => run(t('停止同步','Stop sync'), 'stopSync'), blocked || stopping) :
          btn(manual, () => {
            if (window.confirm(`${root}\n\n${scope}\n\n${t('立即同步全部生产分支？','Sync all production branches now?')}`)) run(manual, 'syncRepos', { revision })
          }, blocked || !count || reviewing, true)),
        muted(timing),
        reviewing && muted(t('当前复盘结束后再同步代码。','Wait for the current review to finish before syncing.')),
        running && h('div', { role: 'status' }, split(strong(`${done}/${total} · ${current}`), h('progress', { value: done, max: total, 'aria-label': manual }))),
        error && h('p', { role: 'alert', className: 'bad' }, error),
        split(last ? h('span', { className: last.skipped || last.failed || last.stopped ? 'bad' : 'muted' },
          `${date(last.at)} · ${syncSummary(last, t)}`) : muted(t('尚无批量同步记录','No batch sync yet')),
        btn(t('刷新状态','Refresh status'), () => run(t('刷新仓库','Refresh repositories'), 'snapshot'), blocked, 'light')))
    }

    function ModelSettings({ ui, snap, draft, setDraft }) {
      const { root, btn, t, run, blocked, busy } = ui
      const [models, setModels] = useState(null)
      const [error, setError] = useState('')
      const [attempt, setAttempt] = useState(0)
      useEffect(() => {
        const ctrl = new AbortController()
        setModels(null); setError('')
        call('models', undefined, root, ctrl.signal).then(out => {
          if (!ctrl.signal.aborted) setModels(out.models)
        }).catch(err => { if (!ctrl.signal.aborted) setError(err.message) })
        return () => ctrl.abort()
      }, [root, attempt])
      const current = snap.evolution.settings
      const settings = draft || { ...current, reviewArchives: snap.v2?.reviewArchives }
      const change = values => setDraft({ ...settings, ...values })
      const limited = snap.v2?.taskOnly || !snap.v2?.evidence
      const args = settingsArgs(settings, limited)
      const routes = models || []
      const selected = routes.findIndex(m => m.provider === settings.provider && m.model === settings.model)
      const options = [['', t('停用模型复盘','Disable model reviews')], ...routes.map((m, i) => [String(i), `${m.provider} / ${m.model}`])]
      if (settings.model && selected < 0) options.push(['-1', `${settings.provider} / ${settings.model}`])
      const disabled = blocked || !!busy || snap.evolution.job?.running
      const save = t('保存复盘设置','Save review settings')
      return h('section', { className: 'card panel', id: 'opc-setting-model' },
        h('div', { className: 'split' },
          h('h2', null, icon('clock', 20), t('知识与复盘', 'Knowledge & reviews')),
          btn(t('刷新模型','Reload models'), () => setAttempt(attempt + 1), !models && !error, 'light')),
        limited && muted(t('目前仅使用原授权材料。选择模型并确认保存后，才会使用以下完整范围。', 'Only previously authorized material is used. Choose a model and confirm saving to allow the full scope below.')),
        h('p', { style: { whiteSpace: 'pre-line' } }, modelNotice(t)),
        muted(historyNotice(t)),
        h('div', { className: 'fields' },
          h('label', { className: 'field long' }, t('DSH 模型', 'DSH model'),
            h('select', { value: settings.model ? String(selected) : '', disabled, onChange: e => {
              const value = e.target.value
              if (value === '') change({ provider: '', model: '', auto: false, reviewArchives: false })
              else if (routes[value]) change({ provider: routes[value].provider, model: routes[value].model })
            } }, ...options.map(([key, label]) => h('option', { key, value: key }, label)))),
          h('label', { className: 'field' }, t('每日调用上限（1–300）', 'Daily call limit (1–300)'),
            h('input', { type: 'number', min: 1, max: 300, step: 1, disabled, value: settings.limit, onChange: e => change({ limit: e.target.value }) }))),
        h('label', { className: 'row' },
          h('input', { type: 'checkbox', checked: !!settings.model && !limited && settings.reviewArchives === true,
            disabled: disabled || !settings.model || limited || typeof snap.v2?.reviewArchives !== 'boolean',
            onChange: e => change({ reviewArchives: e.target.checked }) }),
          t('单独授权复盘项目归档（可选）','Include project archives in reviews (optional)')),
        muted(archiveNotice(t)),
        limited && muted(t('请先确认并保存项目会话授权，再单独启用归档。','Confirm and save project chat permissions before enabling archives separately.')),
        error ? h('p', { className: 'bad', role: 'alert' }, error) : !models ? h('p', { className: 'muted' }, t('正在读取 DSH 模型…','Loading DSH models…')) :
          !models.length ? h('p', { className: 'muted' }, t('没有可用模型，请先在 DSH 配置模型。','No models found. Configure a model in DSH first.')) :
            settings.model && selected < 0 && h('p', { className: 'muted' }, t('当前模型不在列表中，请重新选择。','The selected model is unavailable. Select another.')),
        !args && h('p', { className: 'bad' }, t('请输入 1 到 300 的整数。','Enter an integer between 1 and 300.')),
        h('div', { className: 'end' },
          draft && btn(t('放弃更改', 'Discard'), () => setDraft(null)),
          btn(save, () => {
            if (args.model && !window.confirm(settingsPlan(snap, args, t))) return
            run(save, 'saveReviewSettings', reviewArgs(snap, 'saveReviewSettings', args), () => { ui.notify(t('复盘设置已保存','Review settings saved')); setDraft(null) })
          }, disabled || !draft && !(limited && current.model) || !args || (!!settings.model && selected < 0), true)),
        h('div', { className: 'daily-row' },
          switchRow(t('每日自动复盘 · 北京时间 02:00', 'Daily review · 02:00 Beijing time'), snap.daily, checked => {
            run(t('设置每日自动复盘','Schedule daily review'), 'setDaily', reviewArgs(snap, 'setDaily', checked))
          }, disabled || !!draft),
          draft && muted(t('请先保存或放弃更改，再切换日程。','Save or discard changes before switching the schedule.')),
          muted(t('开关立即保存。今日已过 02:00 且尚未自动复盘时，开启后可能立即执行并计费。自动和手动复盘共用已保存的模型及每日额度；未选择模型时仅在本地校验。',
            'Saved immediately. If today’s 02:00 review has not run, enabling may start it now and incur charges. Automatic and manual reviews share the saved model and daily budget. Without a model, only local checks run.'))),
        ui.ready && h(Maintenance, { ui, snap, draft }))
    }

    function About({ snap, t }) {
      const { plugin } = snap
      if (!plugin) return h('section', { className: 'card panel' }, title(t('关于插件','About')), muted(t('请重启 DSH 加载版本信息。','Restart DSH to load version information.')))
      return h('section', { className: 'card panel' }, split(title(t('关于插件','About')), pill(`v${plugin.version}`)),
        muted(`${plugin.name} · ${t('兼容 DSH','Requires DSH')} ${plugin.dshRange}`),
        h('details', null, h('summary', { style: { cursor: 'pointer' } }, t('更新日志','Release notes')),
          ...plugin.releases.map(r => h('article', { key: r.version, className: 'stack' },
            split(strong(`v${r.version}`), r.date && muted(r.date)),
            h('ul', null, ...r.items.map((item, i) => h('li', { key: i }, item)))))))
    }

    function page(ctx) {
      const locale = ctx.locale
      const subscribe = fn => locale.subscribe(fn)
      const getLocale = () => locale.getSnapshot().active
      return function Workbench() {
        const lang = useSyncExternalStore(subscribe, getLocale)
        const t = (zh, en) => lang.startsWith('zh') ? zh : en
        const [snap, setSnap] = useState(null)
        const [busy, setBusy] = useState('')
        const [notice, setNotice] = useState(null)
        const [path, setPath] = useState('')
        const [url, setUrl] = useState('')
        const [prod, setProd] = useState('prod')
        const [test, setTest] = useState('test')
        const [input, setInput] = useState('')
        const [tab, setTab] = useState('home')
        const [agents, setAgents] = useState(null)
        const [draft, setDraft] = useState(null)
        const [cancelling, setCancelling] = useState(false)
        const [pollError, setPollError] = useState(null)
        const [pollTick, setPollTick] = useState(0)
        const [syncError, setSyncError] = useState('')
        const [resultsFor, setResultsFor] = useState('')
        const [count, setCount] = useState(6)
        const [session, setSession] = useState('')
        const settingRefs = useRef({})
        const [activeSetting, setActiveSetting] = useState('workspace')
        const viewport = useRef(null)
        const lock = useRef(false)
        const manualReview = useRef(null)
        const alive = useRef(true)
        const root = snap?.workspace || ''
        const changed = path.trim() !== root
        const blocked = !snap?.configured || changed
        const pendingSetting = useRef('')
        const [settingTick, setSettingTick] = useState(0)
        const scrollToSection = id => {
          pendingSetting.current = id
          setActiveSetting(id)
          setSettingTick(tick => tick + 1)
        }
        const { job = {}, settings = {} } = snap?.evolution || {}
        const ready = snap?.v2?.migration?.ready === true
        const { latest: lastCheck, earlier } = ready ? reviewResults(snap.v2.runtime) : {}
        const runs = lastCheck ? [lastCheck, ...earlier.slice(0, 3)] : []
        const tasks = snap?.tasks || []
        const tabs = [['home', t('工作台','Workbench')], ['library', t('知识库','Knowledge')], ['reviews', t('复盘进化','Reviews')], ['settings', t('项目设置','Project settings')]]
        const go = key => {
          setTab(key); setNotice(null)
          if (key === 'settings') setActiveSetting('workspace')
          if (viewport.current) viewport.current.scrollTop = 0
        }
        const notify = (text, error = false) => setNotice({ text, error })
        useEffect(() => {
          if (!notice || notice.error || busy) return
          const timer = window.setTimeout(() => setNotice(null), 4500)
          return () => window.clearTimeout(timer)
        }, [notice, busy])
        const btn = (text, onClick, disabled = false, primary = false) => h('button', {
          type: 'button', disabled: !!busy || disabled, onClick, className: primary === true ? 'main' : primary || '',
        }, text)
        const field = (caption, value, update, placeholder, cls = '', disabled = false) => h('label', { className: `field ${cls}` }, caption,
          h('input', { value, placeholder, spellCheck: false, autoComplete: 'off', disabled: !!busy || disabled, onChange: e => update(e.target.value) }))
        const toggle = (label, checked, change, title, disabled = blocked) => h('label', { key: title || label, className: 'chip', title },
          h('input', { type: 'checkbox', checked: !!checked, disabled: !!busy || disabled, onChange: e => change(e.target.checked) }), label)
        const ui = { t, btn, field, toggle, blocked, busy, notify, run, root, ready }
        async function refresh(signal, reset = false) {
          const next = await call('snapshot', undefined, root, signal)
          if (!alive.current || signal?.aborted) return
          if (reset || next.workspace !== root) {
            manualReview.current = null
            pendingSetting.current = ''
            setPath(next.workspace || '')
            setUrl(''); setInput(''); setSession(''); setTest('test'); setProd('prod')
            setDraft(null); setCount(6); setTab('home')
            if (viewport.current) viewport.current.scrollTop = 0
          }
          setAgents(null)
          if (next.evolution?.job?.running || next.sync?.running) setPollTick(tick => tick + 1)
          setSnap(next)
          if (manualReview.current) {
            const message = manualResult(manualReview.current.at, next.evolution?.job, next.v2?.runtime?.lastRun, t)
            if (message) { manualReview.current = null; setNotice(message) }
          }
        }
        useEffect(() => {
          alive.current = true
          const ctrl = new AbortController()
          refresh(ctrl.signal, true).catch(err => { if (!ctrl.signal.aborted) notify(err.message, true) })
          return () => { alive.current = false; ctrl.abort() }
        }, [])
        useEffect(() => {
          if (tab === 'reviews' || tab === 'library') run(t('刷新项目资料','Refreshing project data'), 'snapshot')
        }, [tab])
        useEffect(() => {
          setSyncError('')
          if (!snap?.sync?.running) return
          return watchReview(root, next => {
            setSyncError('')
            setSnap(prev => prev.workspace !== root ? prev : { ...prev, sync: next })
            if (!next.running) setResultsFor(root)
          }, (err, delay) => setSyncError(delay ? err.message : t('同步状态未知，请刷新状态。','Sync status unknown. Refresh to check.')), window, 'syncStatus')
        }, [root, snap?.sync?.running, pollTick, lang])
        // Detect scheduled starts and short batches without repeatedly scanning all checkouts.
        useEffect(() => {
          const current = snap?.sync
          if (!current || current.running || !snap.configured || tab !== 'settings') return
          const ctrl = new AbortController()
          let reading = false
          async function probe() {
            if (reading || document.hidden || lock.current) return
            reading = true
            try {
              const next = await call('syncStatus', undefined, root, ctrl.signal)
              if (ctrl.signal.aborted || lock.current) return
              setSyncError('')
              if (current.revision !== next.revision || current.last?.id !== next.last?.id) setResultsFor(root)
              else if (next.running || next.error !== current.error) setSnap(prev => prev.sync === current ? { ...prev, sync: next } : prev)
            } catch (err) {
              if (!ctrl.signal.aborted) setSyncError(err.message)
            } finally { reading = false }
          }
          probe()
          const timer = current.enabled && window.setInterval(probe, 15000)
          document.addEventListener('visibilitychange', probe, { signal: ctrl.signal })
          return () => { ctrl.abort(); if (timer) window.clearInterval(timer) }
        }, [tab, root, snap?.sync])
        useEffect(() => {
          if (tab !== 'settings' || !snap) return
          const frame = viewport.current
          if (!frame) return
          const target = pendingSetting.current
          if (target) {
            const node = settingRefs.current[target]
            if (node) {
              node.focus({ preventScroll: true })
              frame.scrollTo({ top: Math.max(0, node.getBoundingClientRect().top - frame.getBoundingClientRect().top + frame.scrollTop - 20), behavior: 'smooth' })
              pendingSetting.current = ''
            }
          }
          const ctrl = new AbortController()
          frame.addEventListener('scroll', () => {
            let current = 'workspace'
            for (const [id, node] of Object.entries(settingRefs.current)) {
              if (node && node.getBoundingClientRect().top - frame.getBoundingClientRect().top <= 42) current = id
            }
            setActiveSetting(current)
          }, { passive: true, signal: ctrl.signal })
          return () => ctrl.abort()
        }, [tab, root, settingTick, !!snap])
        useEffect(() => {
          setPollError(null)
          if (!job.running) return
          return watchReview(root, next => {
            setPollError(null)
            setSnap(prev => prev.workspace !== root ? prev : { ...prev, evolution: { ...prev.evolution, job: next } })
            if (!next.running) setResultsFor(root)
          }, (error, delay) => setPollError({ message: error.message, delay }), window)
        }, [root, job.running, lang, pollTick])
        // Detect automatic runs, including those that finish between probes.
        useEffect(() => {
          if (!ready || !root || job.running) return
          return watchSchedule(root, job, () => setResultsFor(root), window, document)
        }, [root, ready, job])
        // A simultaneous read-only action may release the lock without refreshing the snapshot.
        useEffect(() => {
          if (!resultsFor || busy || lock.current) return
          setResultsFor('')
          if (resultsFor === root) run(t('读取项目结果','Loading project results'), 'snapshot')
        }, [resultsFor, root, busy])
        // Cancellation must stay available even if a repository operation is pending.
        async function cancelReview() {
          setCancelling(true)
          try {
            const next = await call('cancelReview', undefined, root)
            if (alive.current && !next.running) setResultsFor(root)
            if (alive.current) setSnap(prev => prev.workspace !== root || !prev.evolution.job.running ? prev :
              { ...prev, evolution: { ...prev.evolution, job: next } })
          } catch (error) {
            if (alive.current) notify(error.message, true)
          } finally { if (alive.current) setCancelling(false) }
        }
        async function run(label, method, args, after) {
          if (lock.current) return
          lock.current = true; setBusy(label); setNotice(null)
          let completed = false, rebuildResult = ''
          try {
            if (method !== 'snapshot') {
              const out = await call(method, args, root)
              if (!alive.current) return
              completed = true
              if (method === 'syncRepos' || method === 'stopSync') {
                setSnap(prev => prev.workspace === root ? { ...prev, sync: out } : prev)
                if (out.running) return
              }
              if (method === 'rebuildKnowledge') {
                const status = out.running ? t('已备份并启动重建。','Backup saved and rebuild started.') :
                  t('已清空，但未能启动重建。请刷新后点击「立即复盘」。','Cleared but could not start rebuilding. Refresh and select Review now.')
                rebuildResult = `${status} ${t('备份','Backup')}: ${out.backup}`
                notify(rebuildResult, !out.running)
                // Drop stale knowledge immediately, even if the subsequent snapshot fails.
                setSnap(prev => prev.workspace !== root ? prev : { ...prev,
                  evolution: { ...prev.evolution, job: out },
                  v2: { ...prev.v2, facts: [], usage: {}, rebuildRevision: null,
                    runtime: { calls: out.calls, runs: [], lastBackup: out.backup } } })
                if (out.running) return
              } else if (after) after(out)
              else if (method === 'reviewNow' || method === 'backfill') {
                if (out.running) {
                  manualReview.current = { at: out.at }
                  notify(t('复盘已启动，正在检查项目会话…','Review started. Checking project chats…'))
                } else notify(t('今日额度已用完，未启动复盘。','Daily limit reached. Review not started.'))
              } else notify(out?.message || `${label} · ${t('完成', 'Done')}`)
              if (method === 'getAgentsMd' || method === 'getIndex') return
              if ((method === 'reviewNow' || method === 'backfill' || method === 'cancelReview') && out.running) {
                setSnap(prev => ({ ...prev, evolution: { ...prev.evolution, job: out } }))
                return
              }
            }
            await refresh(undefined)
          } catch (err) {
            if (alive.current) notify(`${rebuildResult ? rebuildResult + ' · ' : ''}${completed ? t('操作已提交，刷新失败，请刷新核对：', 'Submitted. Refresh to verify: ') : ''}${err.message}`, true)
          } finally { lock.current = false; if (alive.current) setBusy('') }
        }
        const project = root.split(/[\\/]/).filter(Boolean).at(-1) || root || t('产研工作台', 'OPC workbench')
        const status = busy || notice ? h('div', { className: 'notice ' + (!busy && notice?.error ? 'bad' : ''), role: !busy && notice?.error ? 'alert' : 'status' },
          h('span', null, busy ? `${busy}…` : notice.text),
          snap && !busy && btn(t('关闭', 'Dismiss'), () => setNotice(null), false, 'light'),
          busy && h('progress', { 'aria-label': busy })) : null
        const summary = snap && h('div', { className: 'metrics', 'aria-label': t('项目概览', 'Project overview') },
          h('button', { type: 'button', className: 'metric', onClick: () => { go('settings'); scrollToSection('repos') }, title: t('查看代码仓库', 'View repositories') },
            icon('repo', 17), t('代码仓库', 'Repositories'), h('strong', null, snap.repos.length)),
          h('button', { type: 'button', className: 'metric', onClick: () => { go('settings'); scrollToSection('connectors') }, title: t('查看连接器规则', 'View connector guidance') },
            icon('plug', 17), t('连接器', 'Connectors'), h('strong', null, new Set(Object.values(snap.connectors || {}).filter(Boolean)).size)),
          h('button', { type: 'button', className: `metric ${job.error || pollError ? 'bad' : ''}`, onClick: () => go('reviews'), title: t('查看复盘进化', 'View reviews') },
            icon('clock', 17), pollError ? t('复盘状态未知', 'Status unknown') : job.running ? t('复盘中', 'Reviewing') : job.error ? t('复盘失败', 'Review failed') :
              !ready && snap.configured ? t('知识库暂不可用','Knowledge unavailable') : !settings.model ? t('仅本地校验','Local checks only') : t('复盘空闲', 'Review idle')))
        const tabIcon = { home: 'home', library: 'library', reviews: 'reviews', settings: 'settings' }
        const settingsNav = (active, goSection) => h('nav', { className: 'side card', 'aria-label': t('项目设置目录', 'Project settings sections') },
          ...[['workspace', 'folder', t('工作空间', 'Workspace')], ['repos', 'repo', t('代码仓库', 'Repositories')],
            ['connectors', 'plug', t('连接器使用规则', 'Connector guidance')], ['model', 'clock', t('知识与复盘', 'Knowledge & reviews')],
            ['agents', 'file', 'AGENTS.md']].filter(([id]) => id !== 'model' || snap.configured).map(([id, glyph, label]) => h('button', { key: id, type: 'button',
              className: `setting-link ${active === id ? 'current' : ''}`, 'aria-current': active === id ? 'location' : undefined,
              onClick: () => goSection(id) }, icon(glyph, 17), label)))
        const navigation = h('div', { className: 'tabs', role: 'tablist', 'aria-label': t('项目导航', 'Project navigation') },
          ...tabs.map(([key, label], i) => h('button', { type: 'button', role: 'tab', id: `opc-${key}`, key,
            'aria-selected': tab === key, 'aria-controls': 'opc-content', tabIndex: tab === key ? 0 : -1,
            onClick: () => go(key), onKeyDown: e => {
              const next = { ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[e.key]
              if (next === undefined) return
              e.preventDefault(); go(tabs[next][0]); e.currentTarget.parentElement.children[next].focus()
            } }, icon(tabIcon[key], 18), label)))
        const wrap = (...nodes) => h('div', { className: 'opc-dsh', ref: viewport }, h('style', null, styles),
          h('div', { className: 'inner notice-row' }, snap && status),
          h('header', { className: 'page-header' }, h('div', { className: 'inner' },
            h('div', { className: 'hero' },
              h('img', { className: 'art', src: storefront, alt: '', 'aria-hidden': true }),
              h('div', { className: 'brand' }, h('span', { className: 'brandmark' }, icon('terminal', 21)), t('OPC 产研工作台', 'OPC workbench'),
                snap?.plugin?.version && h('span', { className: 'version' }, `v${snap.plugin.version}`), h('span', { className: 'preview' }, t('工作台', 'Workbench'))),
              h('h1', { title: root }, root ? project : t('请选择项目目录', 'Select a project folder')),
              h('div', { className: 'hero-foot' }, summary || h('div', null),
                h('div', { className: 'hero-actions' },
                  (snap || notice) && h('button', { type: 'button', className: 'light icon-button', title: t('刷新', 'Refresh'), 'aria-label': t('刷新', 'Refresh'), disabled: !!busy, onClick: () => run(t('刷新', 'Refresh'), 'snapshot') }, icon('refresh', 17)),
                  snap && h('button', { type: 'button', className: 'secondary', onClick: () => { go('settings'); scrollToSection('workspace') } }, icon('swap', 16), t('切换项目', 'Switch project'))))),
            !snap && status,
            snap && navigation)),
          h('main', { id: 'opc-content', role: 'tabpanel', tabIndex: 0, 'aria-labelledby': snap ? `opc-${tab}` : undefined, key: root },
            snap?.warning && h('p', { className: 'bad', role: 'alert' }, snap.warning),
            snap && blocked && tab !== 'settings' && h('div', { className: 'card blocked-banner' },
              h('span', { className: 'muted' }, changed ? t('项目目录尚未应用。', 'Project switch pending.') : t('请先设置可用的项目目录。', 'Set a project folder first.')),
              btn(t('前往项目设置', 'Project settings'), () => go('settings'), false, true)), ...nodes))
        if (!snap) return wrap(!notice && h('div', { className: 'card panel' }, h('p', { className: 'muted' }, t('正在读取工作空间…', 'Loading workspace…')), h('progress', { 'aria-label': t('加载中', 'Loading') })))
        const pull = args => run(t('检查双分支并拉取生产代码', 'Checking branches and pulling production'), 'pull', repoArgs(args), out => {
          notify(`${out.dir || ''} · ${out.message || t('拉取完成', 'Pulled')} ${out.commit || ''}`, out.ok === false)
          if (out.ok !== false && args.url === url) setUrl('')
        })
        const open = id => {
          try {
            const ui = ctx.get('uiWorkspace')
            if (!ui?.openSession) throw new Error()
            ui.openSession(id)
          } catch { notify(t(`无法自动打开，请从侧栏打开：${id}`, `Open the session from the sidebar: ${id}`), true) }
        }
        const created = out => {
          if (!out?.sessionId) throw new Error(t('未返回会话编号', 'Missing session ID'))
          setSession(out.sessionId); notify(t('已新建会话', 'Session created')); open(out.sessionId)
        }
        const start = (method, label, glyph) => h('button', { type: 'button', className: method === 'newAnalysis' ? 'main' : 'secondary', disabled: !!busy || blocked || !input.trim(),
          onClick: () => run(label, method, input.trim(), out => { created(out); setInput('') }) }, icon(glyph, 16), label)
        const progress = snap.sync?.running ? muted(t('生产代码同步中，完成后可复盘。','Production sync running. Reviews can start once it finishes.')) : job.running ? h('div', { className: 'inset', role: 'status' },
          pollError ? split(h('span', { className: 'bad' }, `${pollError.message} · ${pollError.delay ? t('复盘状态读取失败，正在重试…','Unable to read status. Retrying…') : t('复盘状态未知，请重试','Review status unknown. Please retry.')}`),
            btn(t('刷新状态','Refresh status'), () => setPollTick(tick => tick + 1))) :
            split(h('span', null, job.stage === '提炼知识' ? t('正在提炼知识', 'Extracting knowledge') :
              job.stage === '独立核验' ? t('正在独立核验', 'Verifying conclusions') : t('正在检查项目会话', 'Checking project chats')),
              job.total > 0 && h('span', null, t(`已处理 ${job.done} / ${job.total} 个分片`, `${job.done} / ${job.total} chunks processed`)),
              h('progress', { ...(job.total > 0 ? { value: job.done, max: job.total } : {}), 'aria-label': t('复盘进度','Review progress') })),
          row(h('button', { type: 'button', disabled: cancelling, onClick: cancelReview }, t('停止复盘', 'Stop review')))) :
          job.error ? h('p', { className: 'bad', role: 'alert' }, job.error) : null
        const setting = (id, content) => h('div', { tabIndex: -1, ref: node => { settingRefs.current[id] = node } }, content)
        const nav = settingsNav(activeSetting, scrollToSection)
        const modelSettings = () => { go('settings'); scrollToSection(snap.configured ? 'model' : 'workspace') }
        if (!ready && (tab === 'reviews' || tab === 'library')) return wrap(snap.configured && (!snap.warning || snap.warning !== snap.v2?.migration?.warning) &&
          h('p', { className: 'card empty', role: 'alert' }, snap.v2?.migration?.warning || t('知识库暂不可用，请刷新后重试。','Knowledge unavailable. Refresh to retry.')), progress)
        if (tab === 'home') return wrap(
          h('section', { className: 'card composer' },
            h('h2', null, icon('edit', 20), h('label', { htmlFor: 'opc-draft' }, t('新任务', 'New task'))),
            h('textarea', { id: 'opc-draft', value: input, maxLength: 30000, 'aria-label': t('问题或需求', 'Question or request'), rows: 3, disabled: blocked || !!busy, onChange: e => setInput(e.target.value),
              placeholder: blocked ? t('请先应用工作空间目录', 'Apply a workspace first') : t('描述要排查的问题，或输入本次迭代的需求…', 'Describe an issue or an iteration request…') }),
            h('div', { className: 'composer-foot' },
              input ? h('span', { className: 'counter' }, `${input.length.toLocaleString()} / 30,000`) : null,
              session && h('button', { type: 'button', className: 'last-session', disabled: !!busy || blocked, onClick: () => open(session) }, t('打开刚创建的会话', 'Open last session')),
              start('newAnalysis', t('新建分析', 'New analysis'), 'search'), start('newIteration', t('新建迭代', 'New iteration'), 'layers'))),
          h('div', { className: 'activity' },
            h('section', { className: 'section' },
              h('div', { className: 'section-head' }, h('h2', null, icon('history', 20), t('最近任务', 'Recent tasks'), h('span', { className: 'count' }, tasks.length)),
                count > 6 && tasks.length > 6 && btn(t('收起任务', 'Show fewer'), () => setCount(6), false, 'light')),
              tasks.length ? h('div', { className: 'grid' }, ...tasks.slice(0, count).map(task => h(TaskCard, { key: task.id, task, ctx, ui, tasks, open, created }))) :
                h('div', { className: 'card empty' }, t('从上方发起分析或迭代，之后可以在这里继续。', 'Start an analysis or iteration above to continue it here later.')),
              tasks.length > count && h('div', { className: 'end', style: { marginTop: '14px' } }, btn(t('更多任务', 'More tasks'), () => setCount(count + 6)))),
            h('section', { className: 'section' },
              h('div', { className: 'section-head' }, h('h2', null, icon('reviews', 20), t('最近复盘', 'Recent reviews')),
                h('button', { type: 'button', className: 'link-button', onClick: () => go('reviews') }, t('全部复盘', 'All reviews'), icon('arrow', 15))),
              progress && h('div', { style: { marginBottom: '14px' } }, progress),
              h(RunList, { t, runs }))))
        if (tab === 'library') return wrap(h(FactLibrary, { snap, ui, viewReviews: () => go('reviews') }))
        if (tab === 'reviews') return wrap(h(WorkspaceReviews, { snap, ui, modelSettings, progress, draft }))
        const groups = { prod: t('生产', 'Production'), test: t('测试', 'Test') }
        return wrap(h('div', { className: 'settings' }, nav, h('div', { className: 'settings-body' },
          setting('workspace', h('section', { className: 'card panel' },
            h('h2', null, icon('folder', 20), t('工作空间', 'Workspace')),
            h('div', { className: 'fields' },
              field(t('本机目录', 'Local directory'), path, setPath, '/Users/you/coding/project', 'long'),
              btn(t('选择目录', 'Browse'), async () => {
                let picked = null
                try { picked = await ctx.get('uiWorkspace')?.pickDirectory?.() }
                catch { notify(t('无法选择目录，请输入本机绝对路径。', 'Enter a local absolute path instead.'), true) }
                if (typeof picked === 'string' && picked) setPath(picked)
              }),
              btn(t('应用', 'Apply'), () => {
                run(t('设置工作空间', 'Set workspace'), 'setWorkspace', path.trim())
              }, !path.trim() || !changed || job.running, true),
              changed && btn(t('取消', 'Cancel'), () => setPath(root))),
            h('p', null, changed ? t('应用后读取新目录的配置，当前项目未提交的输入会清空。', 'Applying loads the new project and clears unsent drafts.') :
              t('应用时创建 .workbench/ 和 .dsh/skills/，保留已有文件。', 'Creates .workbench/ and .dsh/skills/ without replacing existing files.')),
            job.running && h('p', { className: 'muted' }, t('请等待复盘结束或先取消，再切换项目或修改模型。', 'Wait for or cancel the review before switching projects or changing models.')),
            progress)),
          setting('repos', h('section', { className: 'card panel' },
            h('h2', null, icon('repo', 20), t('代码仓库', 'Repositories')),
            snap.sync && h(RepoSync, { ui, snap, error: syncError || snap.sync.error }),
            h('div', { className: 'repo-fields' }, field(t('SSH 仓库地址', 'SSH repository URL'), url, setUrl, 'git@host:group/repo.git'),
              field(t('生产分支', 'Production'), prod, setProd, 'prod'), field(t('测试分支', 'Test'), test, setTest, 'test'),
              btn(t('拉取', 'Pull'), () => pull({ url, prodBranch: prod, testBranch: test }), blocked || snap.sync?.running || !url.trim() || !prod.trim() || !test.trim(), true)),
            h('p', null, t('先检查两个远程分支，仅拉取生产分支。移除只取消关联，不删除本地目录。', 'Checks both branches, then pulls production only. Removing a repository keeps the local checkout.')),
            snap.repos.length === 0 && h('p', { className: 'muted' }, t('尚未关联仓库。', 'No linked repositories yet.')),
            ...snap.repos.map(repo => h('div', { key: repo.url, className: 'repo-item' },
              h('div', { className: 'space' }, h('strong', { title: repo.url }, repo.dir),
                h('div', { className: 'muted' }, `${repo.prodBranch} / ${repo.testBranch} · ${repo.state?.branch || '?'} @ ${repo.state?.head || repo.lastCommit || '?'}`),
                repo.sync && muted(`${date(repo.sync.at)} · ${{ updated: t('已更新','Updated'), unchanged: t('已是最新','Up to date'), skipped: t('已跳过','Skipped'), failed: t('同步失败','Sync failed') }[repo.sync.state]}${repo.sync.state === 'updated' ? ` · ${repo.sync.previous} → ${repo.sync.commit}` : ''}`),
                (!repo.sync || repo.lastError) && repo.lastPullAt && muted(`${t('上次成功拉取','Last successful pull')} · ${date(repo.lastPullAt)}`),
                repo.lastError && h('p', { className: 'bad' }, repo.lastError)),
              h('div', { className: 'row' }, btn(t('重新拉取', 'Pull again'), () => pull(repo), blocked || snap.sync?.running), btn(t('移除', 'Remove'), () => run(t('移除关联', 'Remove link'), 'removeRepo', repo.url), blocked || snap.sync?.running, 'light')))))),
          setting('connectors', h('section', { className: 'card panel' },
            h('h2', null, icon('plug', 20), t('连接器使用规则', 'Connector guidance')),
            h('p', null, t('选择后自动保存，指导新会话使用哪个数据源，不更改工具权限。选项来自本机 DSH 已配置的 MCP 连接器。', 'Selections save automatically and guide new sessions. Options come from the MCP connectors configured in this DSH profile.')),
            muted(t('用于验证的连接器必须唯一绑定到一个环境和用途。更换或移除连接器会使其旧证据失效，后续复盘可能重新处理历史并计费。',
              'Each verification connector must be uniquely bound to one environment and purpose. Changing or removing a connector invalidates its prior evidence. Later reviews may reprocess history and incur charges.')),
            snap.v2?.evidence && job.running && muted(t('复盘结束后可更改连接器。','Connectors can be changed once the review ends.')),
            ...snap.connectorGroups.map(group => h('div', { key: group.key, className: 'source-group' },
              h('div', { className: 'muted' }, groups[group.key] || group.key),
              h('div', { className: 'connector-fields' }, ...group.slots.map(slot => {
                const chosen = snap.connectors?.[slot.key] || ''
                const options = snap.availableConnectors || []
                const optionNodes = [h('option', { key: '__none__', value: '' }, t('未选择', 'Not selected'))]
                for (const opt of options) optionNodes.push(h('option', { key: opt.name, value: opt.name }, opt.name))
                if (chosen && !options.some(opt => opt.name === chosen)) optionNodes.push(h('option', { key: '__unlisted__', value: chosen }, `${chosen} (${t('未在当前配置中找到', 'not in current profile')})`))
                return h('label', { key: slot.key, className: 'connector-slot' }, slot.label,
                  h('select', { value: chosen, disabled: !!busy || blocked || !!(snap.v2?.evidence && job.running), 'aria-label': slot.label,
                    onChange: e => { const next = { ...(snap.connectors || {}) }; const value = e.target.value; if (value) next[slot.key] = value; else delete next[slot.key]; run(t('保存连接器', 'Save connectors'), 'setConnectors', next) } }, optionNodes),
                  chosen ? h('span', { className: 'picked' }, `${slot.label} → ${chosen}`) : null)
              })))))),
          snap.configured && setting('model', h(ModelSettings, { ui, snap, draft, setDraft })),
          setting('agents', h('section', { className: 'card panel' },
            h('h2', null, icon('file', 20), 'AGENTS.md'),
            h('p', null, snap.agentsMd?.exists ? t('更新仓库与连接器信息，保留托管区外的文字。', 'Updates repository and connector details; keeps text outside managed sections.') : t('首次成功拉取后生成。', 'Created on first successful pull.')),
            agents !== null && h('pre', { tabIndex: 0 }, agents),
            h('div', { className: 'end' },
              btn(agents === null ? t('查看 AGENTS.md', 'View AGENTS.md') : t('收起 AGENTS.md', 'Hide AGENTS.md'), () => agents !== null ? setAgents(null) :
                run(t('读取工作说明', 'Read instructions'), 'getAgentsMd', undefined, out => setAgents(out.text || t('暂无内容', 'Empty file'))), blocked || !snap.agentsMd?.exists),
              btn(t('更新 AGENTS.md', 'Update AGENTS.md'), () => run(t('更新工作说明', 'Update instructions'), 'updateAgentsMd'), blocked || !snap.repos.length, true)))),
          h('div', { className: 'about' }, h(About, { snap, t })))))
      }
    }
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'opc-workbench', order: 20,
          label: () => ctx.locale.getSnapshot().active.startsWith('zh') ? '产研工作台' : 'OPC workbench',
        }, Icon))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'opc-workbench' }, page(ctx)))
      },
    }
  },
})
