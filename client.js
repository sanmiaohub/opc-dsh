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
  function related(history, id) {
    return history.filter(item => item.taskIds?.includes(id) || item.changes?.some(change => change.taskId === id))
  }
  function candidates(list, workspace, tasks) {
    const used = new Set(tasks.flatMap(task => task.sessionIds))
    return (list?.ids || []).map(id => list.byId[id]).filter(s => s && s.cwd === workspace &&
      !s.blank && s.origin !== 'subagent' && !used.has(s.sessionId))
  }
  function filterLibrary(entries, { type, status, query }) {
    const needle = query.trim().toLowerCase()
    return entries.filter(item => (!type || item.type === type) && (!status || item.status === status) &&
      (!needle || [item.title, item.body, item.id, item.domain, item.entry, item.rootCause, ...(item.repos || []),
        ...(item.evidence || [])].join('\n').toLowerCase().includes(needle)))
  }
  const currentFact = item => ['active', 'candidate', 'conflict'].includes(item.status)
  function knowledgeMode(migration) {
    if (!migration) return 'legacy'
    if (migration.interrupted) return 'blocked'
    if (migration.version === 2 && migration.needsConsent) return migration.warning || migration.ready ? 'blocked' : 'consent'
    if (migration.version === 2 && migration.ready === true) return 'workspace'
    if (migration.warning || ![0, 1].includes(migration.version) || migration.ready) return 'blocked'
    return 'legacy'
  }
  function migrationPlan(settings, daily, t) {
    if (!settings.model) return t('尚未选择模型。启用后将等待配置模型再分析会话。','No model selected. Session analysis will wait for a model.')
    const route = `${settings.provider} / ${settings.model} · ${t(`每日最多 ${settings.limit} 次`, `Up to ${settings.limit} calls per day`)}`
    const jobs = [settings.incremental && t('自动增量复盘','Automatic incremental review'), daily && t('每日深度复盘（北京时间 02:00）','Daily deep review (02:00 Asia/Shanghai)')].filter(Boolean)
    return `${route}\n${jobs.length ? t(`启用后按已保存的设置处理历史：${jobs.join('、')}。`, `History will be processed according to saved settings: ${jobs.join(', ')}.`) :
      t('自动增量与每日复盘均已关闭。启用后请手动发起增量复盘处理历史。','Both schedules are off. Start an incremental review manually to process history.')}`
  }
  function evidenceNotice(t) {
    return t('复盘会读取本项目内已引用的代码位置，将筛选后的代码片段，以及已完成的只读工具调用中的脱敏结构与统计发送给复盘模型。不会主动访问数据库。每批独立验证额外占用 1 次模型调用额度。',
      'Reviews read referenced code locations in this project and send selected snippets and redacted structures and statistics from completed read-only tool calls to the review model. Reviews do not query databases directly. Each independent verification batch uses one additional model call.')
  }
  function evidenceConsent(snap, t) {
    return [snap.workspace, evidenceNotice(t),
      t('开启后会重新分片处理已有历史，消耗复盘额度并可能产生费用。过滤无法保证移除所有敏感信息。关闭验证不会清除历史。',
        'Enabling this reprocesses existing history in chunks, using the review budget and potentially incurring charges. Sensitive content may remain. Turning verification off does not delete history.'),
      migrationPlan(snap.evolution.settings, snap.daily, t), t('为此工作区开启证据验证？','Enable evidence verification for this workspace?')].join('\n\n')
  }
  function verificationInfo(item, t) {
    const v = item.verification
    if (!v || item.userEdited || !Array.isArray(v.proofs)) return null
    const kinds = { code: t('代码','Code'), schema: t('表结构','Schema'), database: t('数据库','Database'), redis: 'Redis', log: t('日志','Log') }
    const scopes = { workspace: t('工作区','Workspace'), prod: t('生产环境','Production'), test: t('测试环境','Test') }
    const proofs = v.proofs.map(p => ({ label: [kinds[p.kind], scopes[p.scope], p.label].filter(Boolean).join(' · '), at: p.at,
      freshness: p.kind === 'code' ? t('按当前代码内容核对','Checked against current code') :
        p.kind === 'schema' ? t('表结构最长有效 7 天','Schema valid for up to 7 days') : t('统计最长有效 24 小时','Statistics valid for up to 24 hours') }))
    const basis = v.basis === 'user' ? t('用户明确的长期偏好','Explicit long-term user preference') :
      v.basis === 'evidence' && proofs.length ? (item.status === 'active' && !item.stale ? t('已自动验证','Automatically verified') : t('历史证据','Historical evidence')) : null
    return basis && { basis, at: v.at, summary: v.summary, proofs }
  }
  function filterFacts(facts, { category, status = 'current', query = '' }) {
    const words = query.toLowerCase().trim().split(/\s+/u).filter(Boolean)
    return facts.filter(item => {
      if (category && category !== item.category) return false
      if (status === 'current' ? !currentFact(item) : status && status !== item.status) return false
      if (!words.length) return true
      const text = [item.title, item.text, item.key, item.scope, item.alternative, ...(item.aliases || []), item.verification?.summary,
        ...(item.verification?.proofs || []).map(p => `${p.label} ${p.scope}`)].join('\n').toLowerCase()
      return words.every(word => text.includes(word))
    })
  }
  function factArgs(item, action, edit, target) {
    if (!currentFact(item)) return null
    const args = { id: item.id, action, version: item.version }
    if (action === 'edit') {
      const text = edit?.text.trim().replace(/\s+/gu, ' ')
      return text && text.length <= 2000 && edit.version === item.version && edit.original === item.text && text !== item.text ? { ...args, text } : null
    }
    const fold = scope => (scope || '').normalize('NFKC').trim().toLowerCase()
    if (action === 'merge') return target && target.id !== item.id && ['active', 'candidate'].includes(target.status) && fold(target.scope) === fold(item.scope) && target.category === item.category
      ? { ...args, targetId: target.id, targetVersion: target.version } : null
    return action === 'invalidate' ? args : null
  }
  function reviewFactArgs(snap, item) {
    if (snap.v2?.evidence !== true || !snap.evolution.settings.model || snap.evolution.job?.running || item.userEdited ||
        !['candidate', 'conflict'].includes(item.status) || !item.id || !Number.isSafeInteger(item.version) || item.version < 1) return null
    return { ...reviewArgs(snap, 'reviewNow', true), factId: item.id, factVersion: item.version }
  }
  function draftEntries(entries, edits) {
    const current = new Map(entries.map(item => [item.id, item]))
    return Array.from(edits, ([id, edit]) => current.get(id) ?? { id, title: edit.title, missing: true })
  }
  function settingsArgs({ provider, model, limit, incremental }) {
    limit = Number(limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return null
    return { provider, model, limit, auto: !!model, incremental: !!model && !!incremental }
  }
  function reviewArgs(snap, method, value) {
    const expectedSettings = snap.evolution.settings
    if (method === 'reviewNow') return { deep: value, expectedSettings }
    if (method === 'setDaily') return { enabled: value, expectedSettings }
    return { ...value, expectedSettings, expectedDaily: snap.daily }
  }
  function rebuildPlan(snap, drafts, t) {
    const { settings, job } = snap.evolution
    const { facts, runtime, evidence, rebuildRevision } = snap.v2
    const reason = drafts ? t('请先保存或放弃知识草稿。','Save or discard knowledge drafts first.') :
      job?.running ? t('请等待当前复盘结束。','Wait for the running review to finish.') :
      !settings.model ? t('请先保存复盘模型。','Save a review model first.') :
      runtime.calls >= settings.limit ? t('已达每日额度，额度恢复后才能清空重建。','Daily limit reached. Rebuild when the budget resets.') :
      !rebuildRevision ? t('请刷新工作台。','Refresh the workbench.') : ''
    if (reason) return { reason }
    const manual = facts.filter(f => f.userEdited).length
    const scope = t(`备份后清空 ${facts.length} 条知识（含 ${manual} 条人工编辑）、历史版本、来源索引、${runtime.runs.length} 条复盘记录、进度和召回统计。保留原始会话、归档、代码、配置和当日已用额度。`,
      `Back up and clear ${facts.length} entries (including ${manual} manually edited), versions, sources, ${runtime.runs.length} reviews, progress and recall counts. Keep chats, archives, code, settings and today's usage.`)
    const cost = `${settings.provider} / ${settings.model} · ${t('今日已用','Used today')} ${runtime.calls}/${settings.limit}`
    return { scope, cost, evidence: evidence ? evidenceNotice(t) : t('证据验证未开启。','Evidence verification is off.'),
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
  return { call, repoArgs, latest, related, candidates, filterLibrary, filterFacts, factArgs, currentFact, knowledgeMode, migrationPlan,
    evidenceNotice, evidenceConsent, verificationInfo, reviewFactArgs, draftEntries, settingsArgs, reviewArgs, rebuildPlan, watchReview, syncSummary }
}

if (typeof window !== 'undefined') window.__ModuleLoader__.load({
  id: '@opc/dsh-workbench',
  factory(require) {
    const React = require('react')
    const { createElement: h, useState, useEffect, useRef, useSyncExternalStore } = React
    const { call, repoArgs, latest, related, candidates, filterLibrary, filterFacts, factArgs, currentFact, knowledgeMode, migrationPlan,
      evidenceNotice, evidenceConsent, verificationInfo, reviewFactArgs, draftEntries, settingsArgs, reviewArgs, rebuildPlan, watchReview, syncSummary } = opcClient((path, init) => window.fetch(path, init))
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
.opc-dsh .metric.pending {color:var(--brand)}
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
.opc-dsh .chip.mint {color:var(--good);background:color-mix(in srgb,var(--good) 12%,var(--bg))}
.opc-dsh .chip.orange {color:var(--warn);background:color-mix(in srgb,var(--warn) 13%,var(--bg))}
.opc-dsh .record h3 {display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.opc-dsh .record p {line-height:1.8;overflow-wrap:anywhere}
.opc-dsh .review-record>p {color:var(--fg)}
.opc-dsh .library-record {align-items:stretch}
.opc-dsh .library-record .split:first-child {align-items:flex-start}
.opc-dsh .library-record .stack {gap:8px}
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
.opc-dsh .go {font-size:13px;color:var(--brand);border:1px solid transparent;background:var(--tint);padding:0 12px;height:32px;border-radius:8px;font-weight:600;gap:5px}
.opc-dsh .go:hover {background:color-mix(in srgb,var(--brand) 16%,var(--bg));color:var(--brand)}
.opc-dsh .go .ico {width:15px;height:15px}
.opc-dsh .record .inset {margin-top:2px;padding:14px;background:var(--soft);border:1px solid var(--line);border-radius:11px;display:grid;gap:10px}
.opc-dsh .record .inset .split {gap:8px}
.opc-dsh .record .inset code {font-size:12px}
.opc-dsh .review-foot {display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:auto}
.opc-dsh .review-foot .muted {font-size:12px}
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
.opc-dsh .setting-row {display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-top:13px;border-top:1px solid var(--line)}
.opc-dsh .setting-row strong {overflow-wrap:anywhere}
.opc-dsh .setting-row small {display:block;margin-top:2px}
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
.opc-dsh .inline {white-space:pre-wrap;max-height:360px;overflow:auto}
.opc-dsh .stats {display:grid;grid-template-columns:repeat(4,1fr);gap:8px;padding:14px;border-radius:10px;background:var(--soft)}
.opc-dsh .stats b {display:block;font-size:20px;font-weight:550;font-variant-numeric:tabular-nums}
.opc-dsh .stats div {padding-left:12px;border-left:1px solid var(--line)}
.opc-dsh .stats div:first-child {border:0;padding-left:0}
.opc-dsh .migration {border-color:color-mix(in srgb,var(--brand) 32%,var(--line));background:var(--tint)}
.opc-dsh .fact-preview {white-space:pre-wrap;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}
.opc-dsh .fact-warning {border-left:3px solid var(--warn);padding:5px 12px;white-space:pre-wrap}
.opc-dsh .fact-pages {display:flex;align-items:center;justify-content:center;gap:14px;flex-wrap:wrap}
.opc-dsh .filters {display:grid;grid-template-columns:1fr minmax(120px,20%) minmax(120px,20%);gap:10px;align-items:end}
.opc-dsh .review-actions {display:flex;align-items:center;justify-content:flex-end;gap:10px;flex-wrap:wrap}
.opc-dsh .review-record .record-top {align-items:center}
.opc-dsh .about {margin-top:16px}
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
.opc-dsh .summary {display:none}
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
  .opc-dsh .setting-row {font-size:13px}
  .opc-dsh .fields label.long,.opc-dsh .fields label.space {flex-basis:100%}
  .opc-dsh .stats,.opc-dsh .filters {grid-template-columns:repeat(2,minmax(0,1fr))}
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
  .opc-dsh .go {padding:0 9px}
  .opc-dsh .continue-new,.opc-dsh .task-meta {font-size:12px}
  .opc-dsh .task-meta {gap:8px}
  .opc-dsh .go .ico {display:none}
  .opc-dsh h2 {font-size:17px}
  .opc-dsh .composer textarea {font-size:14px;min-height:100px}
  .opc-dsh .review-foot {flex-wrap:wrap}
  .opc-dsh .connector-fields,.opc-dsh .filters {grid-template-columns:1fr}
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
    const section = (...nodes) => h('section', null, ...nodes)
    const strong = text => h('strong', null, text)
    const pill = text => h('span', { className: 'pill' }, text)
    const inset = (...nodes) => h('div', { className: 'inset' }, ...nodes)
    const content = text => h('div', { className: 'inline', tabIndex: 0 }, text)
    const select = (label, value, options, update, disabled = false) => h('label', { className: 'field' }, label,
      h('select', { value, disabled, onChange: e => update(e.target.value) },
        ...options.map(([key, label]) => h('option', { key, value: key }, label))))
    const date = at => at ? new Date(at).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) : '—'
    const labels = (t, key) => ({
      knowledge: t('业务知识','Knowledge'),
      business: t('业务规则','Business'), architecture: t('系统架构','Architecture'), api: t('接口资料','API'),
      data: t('数据资料','Data'), troubleshooting: t('排障经验','Troubleshooting'),
      candidate: t('待补证','Needs evidence'), conflict: t('存在冲突','Conflict'), invalid: t('已失效','Invalid'),
      case: t('案例','Case'), playbook: t('手册','Playbook'), skill: t('领域技能','Skill'), project: t('项目经验','Project'),
      preference: t('用户偏好','Preference'), analysis: t('分析','Analysis'), iteration: t('迭代','Iteration'), delivery: t('交付','Delivery'),
      verified: t('已核实','Verified'), likely: t('可能','Likely'), unverified: t('待核实','Unverified'), stale: t('已失效','Stale'),
      archived: t('已归档','Archived'), superseded: t('已替代','Superseded'), active: t('生效中','Active'), inactive: t('未生效','Inactive'),
      pending: t('待确认','Pending'), applied: t('已应用','Applied'), ignored: t('已忽略','Ignored'), rolledback: t('已回滚','Rolled back'),
    })[key] || key
    const evidence = (t, items) => items?.length ? h('details', null,
      h('summary', null, t('查看证据','View evidence')), content(Array.isArray(items) ? items.join('\n') : items)) : null

    function TaskCard({ task, ctx, ui, tasks, history, open, created, viewReview }) {
      const { t, btn, field, blocked, busy, run, root } = ui
      const [mode, setMode] = useState('')
      const [input, setInput] = useState('')
      const [link, setLink] = useState('')
      const { id, sessionIds } = task
      const toggle = value => () => setMode(mode === value ? '' : value)
      const reviews = mode === 'details' ? related(history, id) : []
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
          muted(ui.mode !== 'legacy' ? t('仅用于任务管理。启用 V2 后工作区会话无需关联即可参与复盘，关联后无法在此解绑。','Linking is for task management only. V2 does not require task links. You cannot unlink here.') :
            t('关联后，该会话会参与本任务的后续复盘。请核对会话，关联后无法在此解绑。', 'Linked sessions are included in future reviews and cannot be unlinked here. Check before linking.')),
          choices.length > 0 && select(t('本项目未关联的会话', 'Unlinked sessions in this project'),
            choices.some(s => s.sessionId === link) ? link : '', [['', t('从列表选择或在下方输入 ID', 'Select or enter ID below')],
              ...choices.map(s => [s.sessionId, `${sessionInfo(s.sessionId)} · ${s.sessionId}`])], setLink, blocked || !!busy),
          h('div', { className: 'line end' }, field(t('同项目会话 ID', 'Session ID in this project'), link, setLink, 'session-…', 'space', blocked),
            btn(linkLabel, () => run(linkLabel, 'linkSession', { id, sessionId: link.trim() }, out => {
              setLink(''); ui.notify(out.message || t('已关联', 'Linked'))
            }), blocked || !link.trim() || sessionIds.includes(link.trim()))),
          ui.mode === 'legacy' && strong(t('关联复盘','Related reviews')),
          ui.mode === 'legacy' && !reviews.length && muted(t('这项任务尚无复盘记录。', 'No reviews for this task yet.')),
          ...reviews.map(review => h('div', { className: 'split', key: review.id },
            h('div', { className: 'space' }, muted(date(review.at)), review.summary),
            btn(t('查看复盘','View review'), () => viewReview(review.id))))))
    }

    function LibraryCard({ item, ui, invalidate }) {
      const { btn, t, blocked, busy, run } = ui
      const { id, body, editable, feedback } = item
      const edit = ui.edits.get(id) ?? null
      const setEdit = value => ui.setEdits(previous => {
        const next = new Map(previous)
        if (value === null) next.delete(id)
        else next.set(id, value)
        return next
      })
      const [show, setShow] = useState(edit !== null)
      if (item.missing && edit) return h('article', { className: 'card record library-record' },
        strong(item.title || id),
        muted(t('当前列表中找不到原条目，无法保存。请先复制草稿。','Original entry unavailable. Copy your draft before discarding it.')),
        h('textarea', { readOnly: true, rows: 7, value: edit.text, 'aria-label': t('草稿正文','Draft content') }),
        row(btn(t('丢弃草稿','Discard draft'), () => {
          if (window.confirm(t('丢弃后无法恢复，继续吗？','Discard this draft permanently?'))) setEdit(null)
        })))
      const action = (type, label) => btn(label, () => {
        if (type !== 'edit' && !window.confirm(`${label} · ${item.title}？\n${t('相关自动手册与技能将停用。','Derived playbooks and skills will be deactivated.')}`)) return
        run(label, 'knowledgeAction', { id, action: type, ...(type === 'edit' ? { body: edit.text, expectedBody: edit.original } : {}) }, () => {
          invalidate(); setEdit(null); ui.notify(t('知识已更新', 'Knowledge updated'))
        })
      }, blocked || (type === 'edit' && (!edit?.text.trim() || edit.text === edit.original || edit.original !== body)), type === 'edit')
      return h('article', { className: 'card record library-record' },
        split(row(pill(labels(t, item.type)), strong(item.title)), btn(show ? t('收起','Hide') : t('详情','Details'), () => setShow(!show), false, 'light')),
        muted(`${labels(t, item.status)} · ${t('命中','Hits')} ${item.hits || 0}`),
        show && h('div', { className: 'stack' }, h('code', null, id),
          item.type === 'case' && inset(
            muted([item.domain, item.repos?.join(', '), item.updatedAt].filter(Boolean).join(' · ')),
            item.entry && h('p', null, strong(t('入口：','Entry: ')), item.entry),
            item.rootCause && h('p', null, strong(t('根因：','Root cause: ')), item.rootCause)),
          edit === null ? content(body) : h('textarea', { 'aria-label': t('编辑正文','Edit content'), disabled: !!busy || blocked,
            rows: 7, value: edit.text, onChange: e => setEdit({ ...edit, text: e.target.value }) }),
          edit !== null && muted(body !== edit.original ? t('原文已变化，请复制修改后取消编辑并重新核对。','The original changed. Copy your draft, cancel editing, and check again.') :
            t('修改后需重新核实，相关自动手册与技能将停用。','Editing requires re-verification and disables derived playbooks and skills.')),
          evidence(t, item.evidence),
          edit !== null ? row(editable && action('edit', t('保存修改','Save changes')), btn(t('取消','Cancel'), () => setEdit(null))) : editable &&
            row(btn(t('编辑','Edit'), () => setEdit({ title: item.title, text: body, original: body }), blocked), item.status !== 'stale' && action('stale', t('标记失效','Mark stale')),
              item.status !== 'archived' && action('archive', t('归档','Archive'))),
          row(muted(t('使用反馈','Feedback')), ...[['used', t('已使用','Used')], ['valid', t('有效','Helpful')], ['wrong', t('有误','Incorrect')]].map(([action, label]) =>
            btn(`${label} ${feedback?.[action] || 0}`, () => run(label, 'feedback', { id, action }), blocked))),
          muted(t('每次点击累计一次，供后续深度复盘参考，不改变核实状态。','Each click counts once for future deep reviews. It does not change verification status.'))))
    }

    function Library({ ui, snap }) {
      const { t, btn, run, blocked, field } = ui
      const [filters, setFilters] = useState({ query: '', type: '', status: '' })
      const [draftsOnly, setDraftsOnly] = useState(false)
      const [count, setCount] = useState(12)
      const [index, setIndex] = useState(null)
      const entries = snap.library || []
      useEffect(() => { setIndex(null) }, [snap.library])
      useEffect(() => { if (!ui.edits.size) setDraftsOnly(false) }, [ui.edits.size])
      const viewingDrafts = draftsOnly && ui.edits.size > 0
      const results = viewingDrafts ? draftEntries(entries, ui.edits) : filterLibrary(entries, filters)
      const change = key => value => { setDraftsOnly(false); setFilters({ ...filters, [key]: value }); setCount(12) }
      const dropdown = (key, label, all) => select(label, filters[key], [['', all],
        ...Array.from(new Set([...entries.map(item => item[key]), filters[key]].filter(Boolean)), val => [val, labels(t, val)])], change(key))
      return h(React.Fragment, null,
        h('section', { className: 'card panel' }, split(title(t('知识库','Knowledge')), row(
          btn(t('立即整理', 'Consolidate'), () => run(t('整理知识', 'Consolidate'), 'consolidateNow', undefined, out => {
            setIndex(null); ui.notify(out?.message || t('已整理', 'Consolidated'))
          }), blocked || snap.sync?.running),
          btn(index === null ? t('查看索引', 'View index') : t('收起索引', 'Hide index'), () => index !== null ? setIndex(null) :
            run(t('读取索引', 'Read index'), 'getIndex', undefined, out => setIndex(out.text || t('暂无内容','Empty index'))), blocked))),
          h('div', { className: 'stats' }, ...[['cases',t('案例','Cases')],['playbooks',t('手册','Playbooks')],['skills',t('领域技能','Domain skills')],['stale',t('过期','Stale')]].map(([key,label]) =>
            h('div', { key }, h('small', null, label), h('b', null, snap.knowledge?.[key] ?? 0)))),
          muted(t('立即整理只维护本地知识与索引，不调用模型。','Local consolidation updates knowledge and the index without model calls.')),
          snap.lastEvolution && muted(date(snap.lastEvolution.at) + ' · ' + snap.lastEvolution.message),
          index !== null && h('pre', { tabIndex: 0 }, index)),
        h('section', { className: 'card panel' },
          ui.edits.size > 0 && split(muted(t('编辑内容仅在当前工作台内暂存，关闭前请保存。','Edits are temporary. Save before closing the workbench.')),
            btn(viewingDrafts ? t('返回列表','Back to list') : t(`查看草稿 (${ui.edits.size})`, `Drafts (${ui.edits.size})`), () => setDraftsOnly(!viewingDrafts))),
          !viewingDrafts && h('div', { className: 'filters' }, field(t('搜索','Search'), filters.query, change('query'), t('标题、正文、证据或编号','Title, content, evidence or ID')),
          dropdown('type', t('类型','Type'), t('所有类型','All types')), dropdown('status', t('状态','Status'), t('所有状态','All states'))),
          muted(results.length ? t(`共 ${results.length} 条`, `${results.length} entries`) : entries.length ? t('没有匹配内容，请更换筛选条件。','No matches. Try another filter.') : t('暂无项目知识。完成任务后，可在「复盘进化」提取经验。','No knowledge yet. Open Reviews after completing a task.')),
          ...results.slice(0, count).map(item => h(LibraryCard, { key: item.id, item, ui, invalidate: () => setIndex(null) })),
          results.length > count && btn(t('加载更多','Load more'), () => setCount(count + 12))))
    }

    const modelNotice = t => t('运行模型复盘时，本项目所有会话（含 DSH 直接新建及历史会话）的内容和归档、相关知识将脱敏后分批发送给配置的模型提供商，按模型计费。过滤无法保证移除所有敏感信息。',
      'Model reviews send redacted content from all project sessions (including direct DSH chats and history), archives and related knowledge in batches to the configured provider. Model charges apply. Sensitive content may remain.')
    const stats = pairs => h('div', { className: 'stats' }, ...pairs.map(([label, value]) =>
      h('div', { key: label }, h('small', null, label), h('b', null, value ?? '—'))))

    function Migration({ ui, snap, modelSettings }) {
      const { t, btn, blocked, root, run } = ui
      const migration = snap.v2?.migration
      if (!migration || !snap.configured) return null
      const { ready, version, counts = {}, canRestore, warning } = migration
      const { settings, job = {} } = snap.evolution
      const disabled = blocked || job.running || snap.sync?.running
      const restore = t('恢复迁移前备份','Restore pre-migration backup')
      const revert = canRestore && btn(restore, () => {
        if (!window.confirm(`${root}\n${t('将恢复迁移前的资料及旧版任务复盘范围。V2 的后续修改与未保存草稿将不再可用，已发生的模型费用无法撤销。确认恢复？',
          'Restore pre-migration data and task-only reviews? Later V2 changes and unsaved drafts will no longer be available. Charges cannot be reversed.')}`)) return
        run(restore, 'restoreKnowledge', { confirm: true }, out => { ui.setEdits(new Map()); ui.notify(out?.message || t('备份已恢复','Backup restored')) })
      }, disabled)
      const issue = warning && h('p', { className: 'bad', role: 'alert' }, warning)
      if (knowledgeMode(migration) === 'blocked') return h('section', { className: 'card panel' },
        split(title(t('知识库暂不可用','Knowledge unavailable')), revert), issue || muted(t('请核对知识格式与迁移状态。','Check the knowledge format and migration status.')))
      if (ready) return (issue || revert) && h('section', { className: 'card panel' }, split(title(t('知识库版本 · V2','Knowledge version · V2')), revert), issue)
      const consent = knowledgeMode(migration) === 'consent'
      const scope = consent ? t('项目已有 V2 知识库。当前 DSH 配置尚未授权处理这个项目的会话。','This project already uses V2. This DSH profile has not yet been authorized to process its sessions.') :
        t('当前仅复盘工作台任务。启用 V2 后，知识按项目整理，普通 DSH 会话无需关联任务。',
        'Currently only workbench tasks are reviewed. V2 reviews the project, including direct DSH chats without linked tasks.')
      const plan = migrationPlan(settings, snap.daily, t)
      const recall = t('启用后，相关项目知识（含待补证线索）可能自动提供给同项目普通 DSH 会话使用的模型，即使未配置或已停用复盘模型。',
        'After enabling V2, project knowledge (including unverified leads) may automatically be sent to the models used by direct DSH chats in this project, even with no review model enabled.')
      const migrate = consent ? t('在当前配置中启用 V2','Enable V2 for this profile') : t('备份并启用 V2','Back up and enable V2')
      const backup = consent ? scope : t('先备份旧版资料，再停用旧版自动生成内容。原始会话和迭代档案保留。请先保存知识草稿。',
        'Legacy data will be backed up and generated content retired. Original sessions and iteration archives are retained. Save any knowledge drafts first.')
      return h('section', { className: 'card panel migration' }, split(title(consent ? migrate : t('将知识库升级到 V2','Upgrade project knowledge to V2')), pill(consent ? 'V2' : `V${version} → V2`)),
        issue, !consent && muted(scope), !consent && row(...[['cases', t('案例','Cases')], ['reviews', t('复盘','Reviews')], ['preferences', t('偏好','Preferences')],
          ['workflows', t('流程','Workflows')], ['skills', t('技能','Skills')], ['playbooks', t('手册','Playbooks')]].map(([key, label]) =>
          h('span', { className: 'pill', key }, `${label} ${counts[key] ?? '—'}`))),
        muted(backup), h('strong', { style: { whiteSpace: 'pre-line' } }, plan), muted(modelNotice(t)), muted(recall),
        row(btn(migrate, () => {
          if (!window.confirm([root, backup, plan, modelNotice(t), recall, `${migrate}?`].join('\n\n'))) return
          run(migrate, 'migrateKnowledge', reviewArgs(snap, 'migrateKnowledge', { confirm: true }))
        }, disabled || ui.edits.size > 0, true), btn(t('模型设置','Model settings'), modelSettings), revert))
    }

    function verificationDetails(item, t) {
      const info = verificationInfo(item, t)
      if (!info) return null
      return inset(row(strong(item.status === 'active' && !item.stale ? t('验证依据','Verification basis') : t('上次依据（不代表当前有效）','Previous evidence (not current)')),
        pill(info.basis), muted(`${t('验证时间','Verified at')} ${date(info.at)}`)), h('p', null, info.summary),
        ...info.proofs.map((p, i) => h('div', { key: i }, h('div', null, p.label),
          h('small', null, `${t('历史观测时间','Observed at')} ${date(p.at)} · ${p.freshness}`))))
    }

    function FactCard({ ui, item, snap, onStarted }) {
      const { btn, t, blocked, busy, run, field, edits, setEdits } = ui
      const { id, text, status, title, scope, version, category } = item
      const edit = edits.get(id)
      const [show, setShow] = useState(!!edit)
      const [merge, setMerge] = useState(false)
      const [query, setQuery] = useState('')
      const [selected, setSelected] = useState('')
      const [history, setHistory] = useState(null)
      useEffect(() => setHistory(null), [version])
      const setEdit = draft => setEdits(prev => {
        const next = new Map(prev)
        if (draft) next.set(id, draft)
        else next.delete(id)
        return next
      })
      if (item.missing) return edit ? h('article', { className: 'card record library-record' }, strong(title),
        muted(t('原条目已不存在。请先复制草稿。','Original unavailable. Copy the draft first.')),
        h('textarea', { readOnly: true, rows: 6, value: edit.text, 'aria-label': t('草稿正文','Draft') }),
        row(btn(t('丢弃草稿','Discard draft'), () => { if (window.confirm(t('确定丢弃？','Discard this draft?'))) setEdit(null) }))) : null
      const choices = merge ? filterFacts(snap.v2.facts, { category, query }).filter(f => !edits.has(f.id) && factArgs(item, 'merge', null, f)).slice(0, 50) : []
      const target = choices.find(f => f.id === selected)
      const verified = status === 'active' && verificationInfo(item, t)
      const recheck = reviewFactArgs(snap, item)
      const reanalyze = t('重新分析','Reanalyze')
      const action = (key, label, message) => {
        const args = factArgs(item, key, edit, target)
        return btn(label, () => {
          if (!args || (message && !window.confirm(`${title} · v${version}\n${message}`))) return
          run(label, 'factAction', args, () => {
            setEdit(null); setMerge(false); ui.notify(t('知识已更新','Knowledge updated'))
          })
        }, blocked || !args, key === 'edit' || key === 'merge')
      }
      const cancel = t('取消','Cancel')
      return h('article', { className: 'card record library-record' },
        split(row(pill(labels(t, category)), strong(title)), btn(show ? t('收起','Hide') : t('详情','Details'), () => setShow(!show), false, 'light')),
        row(h('span', { className: `status ${status === 'active' ? 'active' : currentFact(item) ? 'planned' : ''}` }, labels(t, status)),
          scope && pill(scope), item.userEdited ? pill(t('人工维护','Manually maintained')) : item.stale ?
            pill(snap.v2.evidence ? t('原证据已失效','Evidence no longer valid') : t('证据验证已关闭','Evidence verification off')) :
            verified && pill(verified.basis), muted(`v${version} · ${date(item.updatedAt)}`)),
        show ? content(text) : h('div', { className: 'fact-preview' }, text),
        show && h('div', { className: 'stack' },
          item.alternative && h('div', { className: 'fact-warning' }, strong(t('冲突提议：','Conflicting proposal: ')), item.alternative),
          verificationDetails(item, t),
          item.userEdited && currentFact(item) && muted(t('人工维护的条目不参与自动改写。','Manually maintained entries are protected from automatic rewriting.')),
          split(h('code', null, item.key), version > 1 && btn(history ? t('收起版本记录','Hide history') : t('版本记录','Version history'), () => {
            if (history) setHistory(null)
            else run(t('读取版本记录','Loading version history'), 'factHistory', { id }, setHistory)
          }, blocked, 'light')),
          history && inset(...history.map(f => h('div', { key: f.version },
            muted(`v${f.version} · ${labels(t, f.status)} · ${date(f.updatedAt)}`), f.userEdited && pill(t('人工维护','Manually maintained')),
            content(f.text), verificationDetails(f, t))), !history.length && muted(t('没有旧版本。','No previous versions.'))),
          item.aliases?.length > 0 && muted(item.aliases.join(' · ')),
          edit ? inset(h('textarea', { 'aria-label': t('编辑正文','Edit content'), rows: 6, value: edit.text, maxLength: 2000,
            disabled: !!busy || blocked, onChange: e => setEdit({ ...edit, text: e.target.value }) }),
          muted(edit.version !== version || edit.original !== text ? t('原文已更新，无法直接保存。请复制草稿后重新核对。','Original changed. Copy your draft and check again before saving.') :
            `${edit.text.length} / 2000 · ${t('保存后按人工纠正生效，清除冲突提议，换行会合为空格。旧依据保留在版本记录中。','Saving activates a manual correction, clears conflicts and flattens line breaks. Prior evidence remains in version history.')}`),
          row(action('edit', t('保存纠正','Save correction')), btn(cancel, () => setEdit(null)))) : merge ? inset(
            muted(t('合并后目标正文转为人工维护，当前条目标记为已替代。仅显示同类别、同范围且无草稿的前 50 条。', 'Keep the target as manually maintained and supersede this entry. Showing up to 50 entries of the same category and scope without drafts.')),
            field(t('筛选目标','Find target'), query, value => { setQuery(value); setSelected('') }),
            select(t('合并至','Merge into'), target?.id || '', [['', t('选择保留的条目','Select entry to keep')], ...choices.map(f => [f.id, `${f.title} · ${f.key}`])], setSelected, !!busy || blocked),
            target && content(target.text), row(action('merge', t('确认合并','Confirm merge'), t(`保留「${target?.title}」的正文，继续吗？`, `Keep the text of “${target?.title}”?`)), btn(cancel, () => setMerge(false)))) :
            currentFact(item) && row(recheck && btn(reanalyze, () => {
              const { provider, model } = recheck.expectedSettings
              if (!window.confirm(`${ui.root}\n${title} · v${version}\n${provider} / ${model}\n${t('仅重新分析此条，使用已保存的模型并占用复盘额度。证据不足时不会自动生效。继续吗？','Reanalyze this entry using the saved model and review budget? It will not be activated without sufficient evidence.')}`)) return
              run(reanalyze, 'reviewNow', recheck, onStarted)
            }, blocked || snap.sync?.running), btn(t('纠正','Correct'), () => setEdit({ title, original: text, text, version }), blocked),
              btn(t('合并','Merge'), () => { setSelected(''); setQuery(''); setMerge(true) }, blocked),
              action('invalidate', t('标记失效','Invalidate'), t('失效后将停止正常召回。确认继续？','Stop recalling this entry?')))))
    }

    function FactLibrary({ snap, ui, viewReviews, progress }) {
      const { t, btn, field, edits } = ui
      const { facts = [], usage = {}, migration, evidence } = snap.v2
      const progressStart = useRef(null)
      const onStarted = out => {
        ui.notify(out?.stage || out?.message || t('已提交重新分析','Reanalysis submitted'))
        progressStart.current?.scrollIntoView({ block: 'start' })
      }
      const [filters, setFilters] = useState({ query: '', category: '', status: 'current' })
      const [drafts, setDrafts] = useState(false)
      const [page, setPage] = useState(0)
      const pageStart = useRef(null)
      const turnPage = value => {
        setPage(value)
        pageStart.current?.focus({ preventScroll: true })
        pageStart.current?.scrollIntoView({ block: 'start' })
      }
      const viewingDrafts = drafts && edits.size > 0
      const results = viewingDrafts ? draftEntries(facts, edits) : filterFacts(facts, filters)
      const pages = Math.max(1, Math.ceil(results.length / 12)), current = Math.min(page, pages - 1)
      const change = key => value => { setPage(0); setFilters({ ...filters, [key]: value }) }
      const options = values => values.map(key => [key, labels(t, key)])
      return h(React.Fragment, null,
        h('section', { className: 'card panel', ref: progressStart }, split(title(t('项目知识库','Project knowledge')),
          btn(evidence && snap.evolution.settings.model ? t('查看复盘','View reviews') : t('配置复盘与验证','Configure reviews & verification'), viewReviews)),
          migration.warning && h('p', { className: 'bad', role: 'alert' }, migration.warning),
          muted(!evidence ? t('证据验证未开启。待补证是线索，不是审批任务。可在「复盘进化」开启证据验证。','Evidence verification is off. Entries needing evidence are leads, not approval requests. Enable verification in Reviews.') :
            !snap.evolution.settings.model ? t('证据验证已开启，保存复盘模型后才能分析。','Evidence verification is on. Save a review model to start analysis.') :
            t('证据充分的结论自动生效。深度复盘会尝试补证、核对冲突，人工维护的条目除外。无需逐条审批。','Supported conclusions become active automatically. Deep reviews revisit leads and conflicts unless manually maintained. No individual approval is required.')),
          row(strong(t('知识利用统计','Knowledge usage')), pill(usage.scope === 'memory' ? t('仅本次运行','This runtime only') : t('项目累计','Project totals'))),
          stats([[t('自动召回','Automatic recall'), usage.automatic], [t('主动检索','Searches'), usage.searches], [t('详情读取','Reads'), usage.reads], [t('反馈','Feedback'), usage.feedback]]),
          usage.feedback > 0 && row(pill(`${t('有帮助','Helpful')} ${usage.useful ?? '—'}`), pill(`${t('已过时','Outdated')} ${usage.outdated ?? '—'}`), pill(`${t('有误','Incorrect')} ${usage.incorrect ?? '—'}`)),
          muted(t('同项目的普通 DSH 会话也可自动召回相关知识。停用复盘模型不会关闭召回。召回只表示提供过参考，不代表模型已引用或验证。',
            'Direct DSH chats in this project can also recall relevant knowledge. Disabling model reviews does not turn off recall. Recall means information was offered, not necessarily cited or verified.')), progress),
        h('section', { className: 'card panel' },
          edits.size > 0 && split(muted(t('关闭工作台前请保存草稿。','Save drafts before closing.')), btn(viewingDrafts ? t('返回列表','Back to list') : t(`查看草稿 (${edits.size})`,`Drafts (${edits.size})`), () => { setDrafts(!viewingDrafts); setPage(0) })),
          !viewingDrafts && h('div', { className: 'filters' }, field(t('搜索','Search'), filters.query, change('query'), t('标题、正文、别名、范围、依据','Title, text, aliases, scope, evidence')),
            select(t('分类','Category'), filters.category, [['', t('全部分类','All categories')], ...options(['business','architecture','api','data','troubleshooting','delivery','preference'])], change('category')),
            select(t('状态','Status'), filters.status, [['current', t('未失效或替代','Current entries')], ['', t('全部状态','All states')], ...options(['active','candidate','conflict','invalid','superseded'])], change('status'))),
          h('div', { ref: pageStart, tabIndex: -1, className: 'muted', 'aria-live': 'polite' }, results.length ? t(`共 ${results.length} 条 · 第 ${current + 1} 页`, `${results.length} entries · Page ${current + 1}`) : facts.length ? t('无匹配，请调整筛选条件。','No matches. Try a different filter.') : t('暂无知识，前往「复盘进化」分析工作区会话。','Open Reviews to analyze workspace sessions.')),
          ...results.slice(current * 12, (current + 1) * 12).map(item => h(FactCard, { key: item.id, item, ui, snap, onStarted })),
          pages > 1 && h('div', { className: 'fact-pages' }, btn(t('上一页','Previous'), () => turnPage(current - 1), !current),
            muted(`${current + 1} / ${pages}`), btn(t('下一页','Next'), () => turnPage(current + 1), current + 1 >= pages))))
    }

    function RunList({ t, runs = [] }) {
      return runs.length ? h('div', { className: 'grid' }, ...runs.map((r, i) =>
        h('article', { key: `${r.at}-${i}`, className: 'card record review-record' },
          split(h('span', { className: `chip ${r.deep ? 'orange' : 'mint'}` }, icon(r.deep ? 'layers' : 'reviews', 14),
            r.single ? t('单条重新分析','Single-entry reanalysis') : r.local ? t('本地扫描','Local scan') : r.full ? t('全部历史','Full history') : r.deep ? t('深度复盘','Deep review') :
              r.deep === false ? t('增量复盘','Incremental review') : t('迁移导入','Migration import')), h('time', null, date(r.at))),
          h('p', null, r.message),
          row(...[[t('自动验证通过','Auto-verified'),r.verified], [t('过期转待补证','Evidence expired'),r.expired],
            [t('新增','Added'),r.added], [t('更新','Updated'),r.updated], [t('合并','Merged'),r.merged],
            [t('未采纳','Rejected'),r.rejected], [t('冲突','Conflicts'),r.conflicts], [t('失效','Invalidated'),r.invalidated], [t('模型调用','Model calls'),r.calls]].map(([label, value]) =>
            h('small', { key: label }, `${label} ${value ?? '—'}`)))))) :
        h('div', { className: 'card empty' }, t('暂无复盘记录。','No reviews yet.'))
    }

    const switchRow = (label, checked, onChange, disabled) => h('label', { className: 'switch-row' },
      h('span', { className: 'switch-copy' }, label),
      h('input', { type: 'checkbox', role: 'switch', className: 'toggle-input', 'aria-checked': !!checked, checked: !!checked, disabled: !!disabled, onChange: e => onChange(e.target.checked) }))

    function EvidenceSwitch({ ui, snap }) {
      const { t, run, blocked, busy } = ui
      const enabled = snap.v2.evidence === true
      const label = t('证据验证','Evidence verification')
      return h('div', { className: 'stack' },
        switchRow(label, enabled, checked => {
          if (checked && !window.confirm(evidenceConsent(snap, t))) return
          run(label, 'setEvidence', reviewArgs(snap, 'setEvidence', { enabled: checked }), () => ui.notify(checked ?
            t('已开启证据验证，历史将在复盘时分批处理。','Evidence verification enabled. Reviews will reprocess history in batches.') :
            t('证据验证已关闭，历史已保留。','Evidence verification is off. History has been retained.')))
        }, blocked || busy || snap.evolution.job?.running),
        muted(enabled ? t('证据充分时自动生效；证据过期则转为待补证，由深度复盘尝试补证。关闭后恢复原有范围，保留历史和处理进度，依赖代码或工具证据的结论转为待补证。再次开启会重新处理历史并可能计费。',
          'Supported conclusions become active automatically. Deep reviews revisit entries with expired evidence. Turning this off restores the original scope and keeps history and progress, but entries relying on code or tools will need evidence again. Re-enabling reprocesses history and may incur charges.') :
          t('默认关闭，沿用原有复盘范围。开启后可用项目代码和历史只读结果验证结论。此开关单独保存，使用已保存的模型和定时设置。',
            'Off by default. Enable to use project code and prior read-only results to verify conclusions. This switch saves independently and uses the saved model and schedule.')))
    }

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

    function WorkspaceReviews({ ui, snap, modelSettings, progress, draft }) {
      const { t, btn, blocked, run } = ui
      const { job = {}, settings } = snap.evolution
      const { runtime: r = {} } = snap.v2
      const scan = r.lastScanAt ? r : {}
      const locked = blocked || job.running || snap.sync?.running
      const plan = rebuildPlan(snap, ui.edits.size, t)
      const rebuild = t('清空并重建知识库','Clear and rebuild knowledge')
      function confirmRebuild() {
        if (!plan.args || !window.confirm([ui.root, plan.scope, plan.cost, modelNotice(t), plan.evidence,
          t('将立即从历史分批重建，可能重复计费。继续？','Rebuild from history now in batches? This may incur repeat charges.')].join('\n\n'))) return
        if (!window.confirm(`${ui.root}\n${t('确认清空并重建？人工编辑不会自动恢复，取消复盘也不会还原备份。','Confirm clearing and rebuilding? Manual edits will not return automatically. Cancelling the review will not restore the backup.')}`)) return
        run(rebuild, 'rebuildKnowledge', plan.args)
      }
      const review = (label, deep, full = false) => btn(label, () => {
        if (full && !window.confirm(`${ui.root}\n${settings.provider} / ${settings.model}\n${modelNotice(t)}\n${snap.v2.evidence ? evidenceNotice(t) : ''}\n${t('将重置处理进度，已处理的分片也会重新计费，仍受每日调用上限约束。确认重新分析全部历史？','Reset progress and reprocess all history? Previously processed chunks can be billed again. The daily limit still applies.')}`)) return
        const args = reviewArgs(snap, 'reviewNow', deep)
        if (full) args.full = true
        run(label, 'reviewNow', args, () => {})
      }, locked || !settings.model, full ? 'light' : !deep)
      return h(React.Fragment, null,
        h('section', { className: 'card panel' }, split(title(t('工作区复盘','Workspace reviews')), btn(t('模型设置','Model settings'), modelSettings, false, 'light')),
          row(settings.model ? strong(`${settings.provider} / ${settings.model}`) : muted(t('请先在项目设置中保存模型。','Choose and save a model in Project settings.')),
            settings.model && pill(settings.incremental ? t('自动增量已开启','Auto incremental on') : t('自动增量已关闭','Auto incremental off')),
            settings.model && pill(snap.daily ? t('每日深度已开启','Daily deep review on') : t('每日深度已关闭','Daily deep review off'))),
          draft && muted(t('本次使用已保存的配置，不含未保存的更改。','Reviews use saved settings, not draft changes.')),
          h(EvidenceSwitch, { ui, snap }),
          muted(t('增量处理新增或变更的内容，深度复盘进一步对照项目知识。分片包括会话与归档，不等于会话数。','Incremental reviews process new or changed content. Deep reviews also compare project knowledge. Chunks include chats and archives; they are not session counts.')),
          strong(t('最近一次扫描与处理','Latest scan and processing')),
          muted(t('仅统计同目录的非空主会话，运行中的会话本轮暂缓。','Counts non-empty main sessions in this directory only. Running sessions are deferred.')),
          !r.lastScanAt && !job.running && muted(t('尚未扫描。可先点击「扫描待办」查看本地统计。','Not scanned yet. Use Scan backlog to view local counts.')),
          stats([[t('工作区会话','Sessions'),scan.total], [t('运行中暂缓','Deferred (running)'),scan.running], [t('未变化会话','Unchanged chats'),scan.unchanged], [t('今日调用 / 上限','Calls today / limit'),`${r.calls ?? '—'} / ${r.limit ?? settings.limit}`]]),
          stats([[t('已处理分片','Processed chunks'),scan.processed], [t('待处理分片','Pending chunks'),scan.pending], [t('跳过来源','Skipped sources'),scan.skipped], [t('失败来源','Failed sources'),scan.failed]]),
          row(muted(`${t('最近扫描','Last scan')} ${date(r.lastScanAt)}`), muted(`${t('最近调用模型','Last model call')} ${date(r.lastModelAt)}`), muted(`${t('最近知识变更','Last change')} ${date(r.lastChangeAt)}`)),
          muted(modelNotice(t)),
          snap.v2.evidence && muted(evidenceNotice(t)),
          row(review(t('增量复盘','Incremental review'), false), review(t('深度复盘','Deep review'), true),
            btn(t('扫描待办（不调用模型）','Scan backlog (local only)'), () => run(t('扫描待办','Scan backlog'), 'consolidateNow'), locked),
            review(t('重新分析全部历史','Reprocess all history'), true, true)), progress),
        h('section', { className: 'card panel' },
          split(title(t('重建知识库','Rebuild knowledge')), btn(rebuild, confirmRebuild, locked || !!plan.reason, 'bad')),
          muted(t('「重新分析全部历史」保留现有知识。清空重建会先在本地备份，再移除全部知识（含人工编辑）、复盘记录和统计，按已保存的设置从原始会话和归档重新生成。',
            'Reprocessing keeps existing knowledge. Rebuilding saves a local backup, clears all entries including manual edits, reviews and counters, then starts over from chats and archives using saved settings.')),
          muted(t('中断或额度用尽后，用「增量复盘」继续，无需再次清空。','After interruption or quota exhaustion, resume with Incremental review. Do not clear again.')),
          plan.reason && muted(plan.reason),
          r.lastBackup && muted(`${t('最近重建备份（项目内）','Latest backup in project')}: ${r.lastBackup}`)),
        h(Migration, { ui, snap, modelSettings }),
        h('section', { className: 'section' }, h('div', { className: 'section-head' }, title(t('复盘历史','Review history'))), h(RunList, { t, runs: r.runs })))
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
      const settings = draft || current
      const change = values => setDraft({ ...settings, ...values })
      const args = settingsArgs(settings)
      const routes = models || []
      const selected = routes.findIndex(m => m.provider === settings.provider && m.model === settings.model)
      const options = [['', t('停用模型复盘','Disable model reviews')], ...routes.map((m, i) => [String(i), `${m.provider} / ${m.model}`])]
      if (settings.model && selected < 0) options.push(['-1', `${settings.provider} / ${settings.model}`])
      const disabled = blocked || !!busy || snap.evolution.job?.running
      const save = t('保存复盘设置','Save review settings')
      const warning = ui.mode !== 'legacy' ? modelNotice(t) + (snap.v2?.evidence ? ` ${evidenceNotice(t)}` : '') : t('复盘会将过滤后的会话、归档摘要及相关知识和反馈发给所选模型提供商，按模型计费。过滤不能保证移除所有敏感信息；失败或取消也可能占用额度。',
        'Filtered session and archive summaries, related knowledge and feedback go to the selected provider and may incur charges. Sensitive content may remain. Failed or cancelled calls can count toward the limit.')
      return h('section', { className: 'card panel', id: 'opc-setting-model' },
        h('div', { className: 'split' },
          h('h2', null, icon('clock', 20), t('复盘模型和定时', 'Review model & schedule')),
          btn(t('刷新模型','Reload models'), () => setAttempt(attempt + 1), !models && !error, 'light')),
        h('p', null, warning),
        h('div', { className: 'fields' },
          h('label', { className: 'field long' }, t('DSH 模型', 'DSH model'),
            h('select', { value: settings.model ? String(selected) : '', disabled, onChange: e => {
              const value = e.target.value
              if (value === '') change({ provider: '', model: '', auto: false, incremental: false })
              else if (routes[value]) change({ provider: routes[value].provider, model: routes[value].model })
            } }, ...options.map(([key, label]) => h('option', { key, value: key }, label)))),
          h('label', { className: 'field' }, t('每日调用上限（1–100）', 'Daily call limit (1–100)'),
            h('input', { type: 'number', min: 1, max: 100, step: 1, disabled, value: settings.limit, onChange: e => change({ limit: e.target.value }) }))),
        error ? h('p', { className: 'bad', role: 'alert' }, error) : !models ? h('p', { className: 'muted' }, t('正在读取 DSH 模型…','Loading DSH models…')) :
          !models.length ? h('p', { className: 'muted' }, t('没有可用模型，请先在 DSH 配置模型。','No models found. Configure a model in DSH first.')) :
            settings.model && selected < 0 && h('p', { className: 'muted' }, t('当前模型不在列表中，请重新选择。','The selected model is unavailable. Select another.')),
        !args && h('p', { className: 'bad' }, t('请输入 1 到 100 的整数。','Enter an integer between 1 and 100.')),
        switchRow(t('自动增量复盘', 'Automatic incremental reviews'), settings.incremental, incremental => change({ incremental }), disabled || !settings.model),
        muted(ui.v2 ? t('工作区会话无需绑定任务。可在知识库查看验证依据、纠正、合并或标记失效。','No task links are needed. Inspect evidence, correct, merge or invalidate entries in Knowledge.') :
          ui.mode !== 'legacy' ? t('工作区复盘尚未启用，请前往知识库检查。','Workspace reviews are not enabled. Check Knowledge.') :
          t('当前仅复盘工作台任务。可在知识库中启用覆盖全部项目会话的 V2。','Only workbench tasks are reviewed. Enable V2 in Knowledge to include all project sessions.')),
        h('div', { className: 'end' },
          draft && btn(t('放弃更改', 'Discard'), () => setDraft(null)),
          btn(save, () => {
            const plan = ui.v2 ? migrationPlan(args, snap.daily, t) : `${args.provider} / ${args.model}\n${snap.daily ? t('每日深度复盘已启用。','Daily deep reviews are on.') : ''}`
            if (args.model && !window.confirm(`${plan}\n${warning}\n${save}？`)) return
            run(save, 'saveReviewSettings', reviewArgs(snap, 'saveReviewSettings', args), () => { ui.notify(t('复盘设置已保存','Review settings saved')); setDraft(null) })
          }, disabled || !draft || !args || (!!settings.model && selected < 0), true)),
        ui.v2 && h(EvidenceSwitch, { ui, snap }),
        h('div', { className: 'daily-row' },
          switchRow(t('每日整理 · 北京时间 02:00', 'Daily consolidation · 02:00 Asia/Shanghai'), snap.daily, checked => {
            if (checked && current.model && !window.confirm(`${current.provider} / ${current.model}\n${warning}\n${t('每日整理会同时调用已保存的模型进行深度复盘，是否启用？','Also run deep reviews with the saved model every day?')}`)) return
            run(t('设置每日整理','Schedule daily consolidation'), 'setDaily', reviewArgs(snap, 'setDaily', checked))
          }, disabled),
          h('p', { className: 'muted' }, ui.v2 ? t('立即保存。模型复盘受每日调用上限约束，失败或取消也可能占用额度。','Saved immediately. Reviews respect the daily limit. Failed or cancelled calls may count toward it.') :
            t('立即保存。未选模型时仅本地整理；选定模型后每日深度复盘失败会在当天约 30 分钟后补跑一次，仍受调用上限约束。主动取消不补跑。', 'Saved immediately. Local only without a model. A failed daily deep review may retry once after 30 minutes on the same day, within the call limit. No retry after cancellation.'))))
    }

    function About({ snap, t }) {
      const { plugin, schema } = snap
      if (!plugin || !schema) return h('section', { className: 'card panel' }, title(t('关于插件','About')), muted(t('请重启 DSH 加载版本信息。','Restart DSH to load version information.')))
      const format = n => n === null ? '—' : n === 0 ? t('旧版（兼容）','Legacy (compatible)') : `v${n}`
      return h('section', { className: 'card panel' }, split(title(t('关于插件','About')), pill(`v${plugin.version}`)),
        muted(`${plugin.name} · ${t('兼容 DSH','Requires DSH')} ${plugin.dshRange}`),
        row(muted(`${t('配置格式','Config format')} ${format(schema.config)}`),
          muted(`${t('工作空间格式','Workspace format')} ${format(schema.workspace)}`),
          muted(`${t('支持的复盘记录格式','Supported review format')} v${schema.supported.reviews}`)),
        (schema.config === 0 || schema.workspace === 0) && muted(t('旧数据可继续读取。首次保存旧配置前会保留备份；首次初始化工作空间时只补充格式标记，不重写原有案例。','Legacy data remains readable. Old settings are backed up before saving. Workspace registration preserves existing cases.')),
        h('details', null, h('summary', { style: { cursor: 'pointer' } }, t('更新日志','Release notes')),
          ...plugin.releases.map(r => h('article', { key: r.version, className: 'stack' },
            split(strong(`v${r.version}`), r.date && muted(r.date)),
            h('ul', null, ...r.items.map((item, i) => h('li', { key: i }, item)))))))
    }

    function ReviewCard({ review, ui, tasks, show, toggle, running }) {
      const { btn, t, run, blocked } = ui
      const { id: reviewId, changes, taskIds = [], usage = {} } = review
      const action = (label, action, change) => btn(label, () => {
        const id = change?.id
        const target = change ? change.title || id : t(`共 ${appliedCount} 条已应用建议`, `${appliedCount} applied suggestions`)
        const subject = `${label} · ${target}\n${t('复盘编号','Review ID')}: ${reviewId}\n`
        if (action === 'ignore' && !window.confirm(subject + t('忽略后无法撤销，相同建议后续将去重。继续吗？','Ignoring is permanent. Identical suggestions will be skipped. Continue?'))) return
        if (action === 'rollback' && !window.confirm(subject + t('仅撤销已应用的托管变更，不撤销代码或模型费用。继续吗？','Only managed changes will be reverted, not code or model charges. Continue?'))) return
        run(label, 'reviewAction', { reviewId, action, ...(id ? { id } : {}) })
      }, blocked || running, action === 'apply')
      const taskName = id => tasks.find(task => task.id === id)?.title || id
      const pendingCount = changes.filter(c => c.status === 'pending').length
      const appliedCount = changes.filter(c => c.status === 'applied').length
      const deep = !!review.deep
      return h('article', { className: 'card record review-record' },
        h('div', { className: 'record-top' }, h('span', { className: `chip ${deep ? 'orange' : 'mint'}` },
          icon(deep ? 'layers' : 'reviews', 14), deep ? t('深度复盘', 'Deep review') : t('增量复盘', 'Incremental review')), h('time', null, date(review.at))),
        h('p', null, review.summary),
        h('div', { className: 'review-foot' },
          h('span', { className: 'muted' }, `${taskIds.length} ${t('个任务', 'tasks')} · ${pendingCount ? t(`${pendingCount} 条历史待确认`, `${pendingCount} legacy pending`) : t(`已应用 ${appliedCount} 条`, `${appliedCount} applied`)}`),
          toggle && h('button', { type: 'button', className: 'link-button', onClick: toggle, 'aria-expanded': !!show },
            show ? t('收起详情', 'Hide details') : t(`查看复盘 · ${changes.length} 条建议`, `View review · ${changes.length} suggestions`), icon(show ? 'right' : 'arrow', 15))),
        show && h('div', { className: 'inset' },
          muted(`${t('复盘编号','Review ID')} ${reviewId} · ${t('生成版本','Created with')} ${review.pluginVersion ? `v${review.pluginVersion}` : t('未记录','Not recorded')}`),
          muted(`${taskIds.length} ${t('个任务','tasks')} · ${review.sessionCount || 0} ${t('个会话','sessions')} · ${t('输入','Input')} ${usage.inputTokens ?? '—'} / ${t('输出','Output')} ${usage.outputTokens ?? '—'} Token`),
          taskIds.length > 0 && muted(taskIds.map(taskName).join(' · ')),
          !changes.length && muted(t('本次没有新建议。','No new suggestions.')),
          ...changes.map(c => h('div', { key: c.id, className: 'inset' },
            split(strong(`${labels(t, c.type)} · ${c.title}`), muted(labels(t, c.status))),
            h('p', null, c.text), c.appliedText && muted(`${t('实际写入','Written')}: ${c.appliedText}`),
            c.status === 'applied' && c.type !== 'knowledge' && !c.approved && !c.sourceVerified && muted(t('旧版自动规则缺少来源核验，已暂停注入新会话，可回滚。','Legacy automatic rule without verified sources. Not used in new sessions; rollback remains available.')),
            c.taskId && muted(`${t('来源任务','Source task')}: ${taskName(c.taskId)}`), evidence(t, c.evidence),
            c.type === 'project' && c.status === 'pending' && muted(t('应用后将写入项目 AGENTS.md 的托管区。','Applies to the managed section of AGENTS.md.')),
            c.status === 'pending' && row(action(t('应用','Apply'), 'apply', c), action(t('忽略','Ignore'), 'ignore', c)),
            c.status === 'applied' && row(action(t('回滚此项','Roll back item'), 'rollback', c)))),
          changes.some(c => c.status === 'applied') && row(action(t('回滚整次复盘','Roll back entire review'), 'rollback'))))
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
        const [reviewId, setReviewId] = useState('')
        const [pinned, setPinned] = useState('')
        const [pendingOnly, setPendingOnly] = useState(false)
        const [draft, setDraft] = useState(null)
        const [edits, setEdits] = useState(() => new Map())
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
        const mode = knowledgeMode(snap?.v2?.migration)
        const v2 = mode === 'workspace'
        const history = mode === 'legacy' ? snap?.evolution?.history || [] : []
        const runs = v2 ? snap.v2.runtime?.runs || [] : []
        const tasks = snap?.tasks || []
        const tabs = [['home', t('工作台','Workbench')], ['library', t('知识库','Knowledge')], ['reviews', t('复盘进化','Reviews')], ['settings', t('项目设置','Project settings')]]
        const go = key => {
          setTab(key); setNotice(null)
          if (key === 'settings') setActiveSetting('workspace')
          if (viewport.current) viewport.current.scrollTop = 0
        }
        const viewReview = id => { setReviewId(id); setPinned(id); setPendingOnly(false); go('reviews') }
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
        const ui = { t, btn, field, toggle, blocked, busy, notify, run, root, edits, setEdits, mode, v2 }
        async function refresh(signal, reset = false) {
          const next = await call('snapshot', undefined, root, signal)
          if (!alive.current || signal?.aborted) return
          if (reset || next.workspace !== root) {
            setEdits(new Map()); pendingSetting.current = ''
            setPath(next.workspace || '')
            setUrl(''); setInput(''); setSession(''); setTest('test'); setProd('prod')
            setReviewId(''); setPinned(''); setPendingOnly(false); setDraft(null); setCount(6); setTab('home')
            if (viewport.current) viewport.current.scrollTop = 0
          } else if (mode !== 'blocked' && knowledgeMode(next.v2?.migration) !== 'blocked' && mode !== knowledgeMode(next.v2?.migration)) {
            setEdits(new Map()); setReviewId(''); setPinned(''); setPendingOnly(false)
          }
          setAgents(null)
          if (next.evolution?.job?.running || next.sync?.running) setPollTick(tick => tick + 1)
          setSnap(next)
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
                  t('已清空，但未能启动重建。请刷新后运行增量复盘。','Cleared but could not start rebuilding. Refresh and run an incremental review.')
                rebuildResult = `${status} ${t('备份','Backup')}: ${out.backup}`
                notify(rebuildResult, !out.running)
                // Drop stale knowledge immediately, even if the subsequent snapshot fails.
                setSnap(prev => prev.workspace !== root ? prev : { ...prev,
                  evolution: { ...prev.evolution, job: out },
                  v2: { ...prev.v2, facts: [], usage: {}, rebuildRevision: null,
                    runtime: { calls: out.calls, runs: [], lastBackup: out.backup } } })
                if (out.running) return
              } else if (after) after(out)
              else notify(out?.message || `${label} · ${t('完成', 'Done')}`)
              if (method === 'getAgentsMd' || method === 'getIndex' || method === 'factHistory') return
              if ((method === 'reviewNow' || method === 'cancelReview') && out.running) {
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
        const pending = history.reduce((sum, r) => sum + r.changes.filter(c => c.status === 'pending').length, 0)
        const status = busy || notice ? h('div', { className: 'notice ' + (!busy && notice?.error ? 'bad' : ''), role: !busy && notice?.error ? 'alert' : 'status' },
          h('span', null, busy ? `${busy}…` : notice.text),
          snap && !busy && btn(t('关闭', 'Dismiss'), () => setNotice(null), false, 'light'),
          busy && h('progress', { 'aria-label': busy })) : null
        const summary = snap && h('div', { className: 'metrics', 'aria-label': t('项目概览', 'Project overview') },
          h('button', { type: 'button', className: 'metric', onClick: () => { go('settings'); scrollToSection('repos') }, title: t('查看代码仓库', 'View repositories') },
            icon('repo', 17), t('代码仓库', 'Repositories'), h('strong', null, snap.repos.length)),
          h('button', { type: 'button', className: 'metric', onClick: () => { go('settings'); scrollToSection('connectors') }, title: t('查看连接器规则', 'View connector guidance') },
            icon('plug', 17), t('连接器', 'Connectors'), h('strong', null, new Set(Object.values(snap.connectors || {}).filter(Boolean)).size)),
          h('button', { type: 'button', className: `metric ${job.error || pollError ? 'bad' : pending ? 'pending' : ''}`, onClick: () => viewReview(''), title: pollError?.message || job.error || job.stage || t('查看复盘进化', 'View reviews') },
            icon('clock', 17), pollError ? t('复盘状态未知', 'Status unknown') : job.running ? t('复盘中', 'Reviewing') : job.error ? t('复盘失败', 'Review failed') : pending ? t(`${pending} 条历史待确认`, `${pending} legacy pending`) :
              mode === 'consent' ? t('V2 待授权','V2 needs consent') : mode === 'blocked' ? t('知识库暂不可用','Knowledge unavailable') :
                !settings.model ? t('模型复盘未启用', 'Model off') : t('复盘空闲', 'Review idle')))
        const tabIcon = { home: 'home', library: 'library', reviews: 'reviews', settings: 'settings' }
        const settingsNav = (active, goSection) => h('nav', { className: 'side card', 'aria-label': t('项目设置目录', 'Project settings sections') },
          ...[['workspace', 'folder', t('工作空间', 'Workspace')], ['repos', 'repo', t('代码仓库', 'Repositories')],
            ['connectors', 'plug', t('连接器使用规则', 'Connector guidance')], ['model', 'clock', t('复盘模型和定时', 'Review model & schedule')],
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
            split(h('span', null, job.stage || t('正在复盘', 'Reviewing')), h('progress', { 'aria-label': job.stage || t('正在复盘', 'Reviewing') })),
          row(h('button', { type: 'button', disabled: cancelling, onClick: cancelReview }, t('取消复盘', 'Cancel review')))) :
          job.error ? h('p', { className: 'bad', role: 'alert' }, job.error) : job.stage && h('p', { className: 'muted' }, job.stage)
        const setting = (id, content) => h('div', { tabIndex: -1, ref: node => { settingRefs.current[id] = node } }, content)
        const nav = settingsNav(activeSetting, scrollToSection)
        const modelSettings = () => { go('settings'); scrollToSection(snap.configured ? 'model' : 'workspace') }
        const migration = snap.configured && !v2 && snap.v2?.migration && h(Migration, { snap, ui, modelSettings })
        if (!v2 && mode !== 'legacy' && (tab === 'reviews' || tab === 'library')) return wrap(migration, progress)
        if (tab === 'home') return wrap(
          mode !== 'legacy' ? migration : migration && h('div', { className: 'card blocked-banner migration' }, muted(t('当前仅复盘工作台任务。启用 V2 后可覆盖此项目的全部 DSH 会话。','Reviews are task-only. Enable V2 to include all DSH sessions in this project.')),
            btn(t('查看升级方案','Review upgrade'), () => go('library'), blocked, 'secondary')),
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
              tasks.length ? h('div', { className: 'grid' }, ...tasks.slice(0, count).map(task => h(TaskCard, { key: task.id, task, ctx, ui, tasks, history, open, created, viewReview }))) :
                h('div', { className: 'card empty' }, t('从上方发起分析或迭代，之后可以在这里继续。', 'Start an analysis or iteration above to continue it here later.')),
              tasks.length > count && h('div', { className: 'end', style: { marginTop: '14px' } }, btn(t('更多任务', 'More tasks'), () => setCount(count + 6)))),
            h('section', { className: 'section' },
              h('div', { className: 'section-head' }, h('h2', null, icon('reviews', 20), t('最近复盘', 'Recent reviews'), h('span', { className: 'count' }, v2 ? runs.length : history.length)),
                h('button', { type: 'button', className: 'link-button', onClick: () => viewReview('') }, t('全部复盘', 'All reviews'), icon('arrow', 15))),
              progress && h('div', { style: { marginBottom: '14px' } }, progress),
              v2 ? h(RunList, { t, runs: runs.slice(0, 4) }) :
              history.length ? h('div', { className: 'grid' }, ...history.slice(0, 4).map(r => h('div', { key: r.id, style: { display: 'contents' } }, h(ReviewCard, { ui, review: r, tasks, running: job.running, show: false, toggle: () => viewReview(r.id) })))) :
                h('div', { className: 'card empty' }, t('暂无记录。可在「复盘进化」查看如何开始。', 'No reviews yet. Open Reviews to get started.')))))
        if (tab === 'library') return wrap(migration, v2 ? h(FactLibrary, { snap, ui, progress, viewReviews: () => viewReview('') }) : h(Library, { snap, ui }))
        if (tab === 'reviews') {
          if (v2) return wrap(h(WorkspaceReviews, { snap, ui, modelSettings, progress, draft }))
          const review = (deep, label) => btn(label, () => run(label, 'reviewNow', reviewArgs(snap, 'reviewNow', deep), () => {
            setPinned(''); setReviewId(''); setPendingOnly(false)
          }), blocked || job.running || snap.sync?.running || !settings.model, !deep)
          const selected = history.find(r => r.id === pinned)
          const records = pendingOnly ? history.filter(r => r.changes.some(c => c.status === 'pending')) :
            selected ? [selected, ...history.filter(r => r !== selected)] : history
          return wrap(migration,
            h('section', { className: 'card panel' },
              h('div', { className: 'split' }, h('h2', null, icon('reviews', 20), t('复盘进化', 'Reviews')),
                btn(snap.configured ? t('模型设置', 'Model settings') : t('设置工作空间', 'Set workspace'),
                  modelSettings, false, 'light')),
              h('p', null, settings.model ? `${settings.provider} / ${settings.model} · ${t('每日调用上限', 'Daily limit')} ${settings.limit} · ${t('确定性建议核对来源后自动应用，可在历史中回滚', 'Evidence-backed suggestions are applied automatically. Roll back from history.')}` :
                t('请先在项目设置中选择并保存 DSH 复盘模型。', 'Choose and save a DSH model in Project settings first.')),
              draft && h('p', { className: 'muted' }, t('存在未保存的复盘设置，本次使用已保存的配置。', 'Unsaved changes are not used. Reviews use the saved settings.')),
              h('p', null, t('增量复盘只看有变化的任务，深度复盘还会跨任务对照经验。将向模型提供商发送过滤后的会话和归档摘要、知识与反馈，按模型计费。', 'Incremental reviews check changed tasks; deep reviews compare across tasks. Filtered session and archive summaries, knowledge and feedback go to the model provider and may incur charges.')),
              h('div', { className: 'row end' }, review(false, t('增量复盘', 'Incremental review')), review(true, t('深度复盘', 'Deep review'))),
              progress),
            h('section', { className: 'section' },
              h('div', { className: 'section-head' }, h('h2', null, t('复盘历史', 'Review history'), pending > 0 && pill(t(`${pending} 条历史待确认`, `${pending} legacy pending`))),
                (pending > 0 || pendingOnly) && btn(pendingOnly ? t('查看全部', 'View all') : t('只看待确认', 'Show pending'), () => { setPinned(''); setReviewId(''); setPendingOnly(!pendingOnly) }, !pending && !pendingOnly, 'light')),
              !history.length && h('div', { className: 'card empty' }, t('暂无记录。完成任务后，可先尝试增量复盘。', 'No history. Try an incremental review after completing a task.')),
              pendingOnly && !pending && h('div', { className: 'card empty' }, t('已处理全部待确认建议。', 'No pending suggestions left.')),
              records.length > 0 && h('div', { className: 'grid' }, ...records.map(r => h('div', { key: r.id, style: { display: 'contents' } }, h(ReviewCard, { ui, review: pendingOnly ? { ...r, changes: r.changes.filter(c => c.status === 'pending') } : r, tasks,
                running: job.running, show: pendingOnly || r.id === reviewId, toggle: pendingOnly ? null : () => setReviewId(r.id === reviewId ? '' : r.id) }))))))
        }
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
                if ([...edits.values()].some(edit => edit.text !== edit.original) && !window.confirm(t('切换项目将丢弃未保存的知识草稿，继续吗？', 'Switch projects and discard unsaved knowledge edits?'))) return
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
            v2 && muted(t('用于验证的连接器必须唯一绑定到一个环境和用途。重复绑定无法用作证据；更换或移除连接器会使其旧证据失效。开启验证时，更改绑定会重新处理历史并可能计费。',
              'Verification requires a connector uniquely bound to one environment and purpose. Duplicate bindings cannot supply evidence. Changing or removing a connector invalidates its prior evidence. With verification on, binding changes trigger reprocessing and may incur charges.')),
            snap.v2?.evidence && job.running && muted(t('证据复盘进行中，结束后可更改连接器。','Connectors can be changed once the evidence review ends.')),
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
