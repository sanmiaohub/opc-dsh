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
  function settingsArgs({ provider, model, limit, auto, incremental }) {
    limit = Number(limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return null
    return { provider, model, limit, auto: !!model && !!auto, incremental: !!model && !!incremental }
  }
  function reviewArgs(snap, method, value) {
    const expectedSettings = snap.evolution.settings
    if (method === 'reviewNow') return { deep: value, expectedSettings }
    if (method === 'setDaily') return { enabled: value, expectedSettings }
    return { ...value, expectedSettings, expectedDaily: snap.daily }
  }
  // Schedule the next read only after the previous one settled. Never retry a mutation.
  function watchReview(workspace, update, fail, clock) {
    const ctrl = new AbortController()
    const { signal } = ctrl
    let timer
    async function read() {
      try {
        const job = await call('reviewStatus', undefined, workspace, signal)
        if (signal.aborted) return
        update(job)
        if (job.running) timer = clock.setTimeout(read, 1800)
      } catch (error) { if (!signal.aborted) fail(error) }
    }
    timer = clock.setTimeout(read, 1200)
    return () => { ctrl.abort(); clock.clearTimeout(timer) }
  }
  return { call, repoArgs, latest, related, candidates, filterLibrary, settingsArgs, reviewArgs, watchReview }
}

if (typeof window !== 'undefined') window.__ModuleLoader__.load({
  id: '@opc/dsh-workbench',
  factory(require) {
    const React = require('react')
    const { createElement: h, useState, useEffect, useRef, useSyncExternalStore } = React
    const { call, repoArgs, latest, related, candidates, filterLibrary, settingsArgs, reviewArgs, watchReview } = opcClient((path, init) => window.fetch(path, init))
    const styles = `
      .opc-dsh {--fg:var(--dsw-alias-label-primary);--sub:var(--dsw-alias-label-secondary);--line:var(--dsw-alias-border-l1);--bg:var(--dsw-alias-bg-base);--soft:var(--dsw-alias-bg-layer-1);--brand:var(--dsw-alias-brand-primary);width:100%;height:100%;min-height:0;overflow:auto;color:var(--fg);background:var(--bg);font-size:14px;line-height:1.55;container-type:inline-size;overflow-wrap:anywhere;scroll-padding-top:146px}
      .opc-dsh * {box-sizing:border-box;min-width:0}
      .opc-dsh .inner,.opc-dsh main {max-width:960px;margin:auto;padding:0 30px}
      .opc-dsh main {padding-bottom:60px}
      .opc-dsh h1,.opc-dsh h2,.opc-dsh p {margin:0}
      .opc-dsh h1 {font-size:18px;font-weight:620;letter-spacing:-.3px}
      .opc-dsh h2 {font-size:16px;font-weight:600}
      .opc-dsh header {position:sticky;top:0;z-index:2;background:var(--bg);border-bottom:1px solid var(--line)}
      .opc-dsh .line,.opc-dsh .split,.opc-dsh .project {display:flex;gap:8px;align-items:center;flex-wrap:wrap}
      .opc-dsh .split {justify-content:space-between}
      .opc-dsh .project {flex-wrap:nowrap;padding:18px 0 12px;gap:12px}
      .opc-dsh .summary {display:flex;align-items:center;gap:6px 14px;flex-wrap:wrap;font-size:12px;color:var(--sub)}
      .opc-dsh .summary b {color:var(--fg);font-weight:600}
      .opc-dsh .identity {display:block;font-size:12px;line-height:18px;color:var(--sub)}
      .opc-dsh summary {cursor:pointer}
      .opc-dsh .mark {background:var(--soft);display:grid;place-items:center;border-radius:12px;flex:none;width:40px;height:40px}
      .opc-dsh .truncate {display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .opc-dsh [role=tablist] {display:flex;gap:24px;overflow-x:auto}
      .opc-dsh button[role=tab] {border:0;border-bottom:2px solid transparent;background:none;border-radius:0;padding:8px 2px 10px;flex:none;font-size:14px;color:var(--sub);outline-offset:-3px}
      .opc-dsh button[role=tab][aria-selected=true] {font-weight:600;color:var(--fg);border-color:var(--brand)}
      .opc-dsh .grow {flex:1 1 0}
      .opc-dsh .space {flex:1 1 220px}
      .opc-dsh section {padding:22px 0;border-bottom:1px solid var(--line);display:grid;gap:14px}
      .opc-dsh section:last-child {border:0}
      .opc-dsh .stack,.opc-dsh .inset,.opc-dsh article {display:grid;gap:10px}
      .opc-dsh .inset {padding:14px;background:var(--soft);border-radius:12px}
      .opc-dsh .pill {border-radius:6px;padding:2px 7px;color:var(--sub);background:var(--soft);font-size:12px}
      .opc-dsh article {border:1px solid var(--line);padding:14px 16px;border-radius:12px}
      .opc-dsh article strong {font-size:14px;font-weight:580}
      .opc-dsh .inline {white-space:pre-wrap;max-height:360px;overflow:auto}
      .opc-dsh .filters {display:grid;grid-template-columns:1fr minmax(120px,20%) minmax(120px,20%);gap:8px;align-items:end}
      .opc-dsh .end {align-items:end}
      .opc-dsh .muted,.opc-dsh small,.opc-dsh .field {font-size:13px;color:var(--sub)}
      .opc-dsh .field {display:grid;gap:5px}
      .opc-dsh code,.opc-dsh pre {font:12px/1.65 ui-monospace,monospace;overflow-wrap:anywhere;white-space:pre-wrap}
      .opc-dsh pre {max-height:320px;overflow:auto;padding:14px;background:var(--dsw-alias-bg-layer-1);border-radius:9px;margin:0}
      .opc-dsh input:not([type=checkbox]),.opc-dsh textarea,.opc-dsh select,.opc-dsh button {border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;padding:7px 11px;line-height:20px}
      .opc-dsh button {display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:6px 12px;font-size:13px;font-weight:500;max-width:100%;overflow-wrap:anywhere}
      .opc-dsh button.light {color:var(--sub);background:none;border-color:transparent;padding:5px 7px}
      .opc-dsh button.main {background:var(--fg);color:var(--bg);border-color:var(--fg)}
      .opc-dsh button:not(:disabled):hover {background:var(--dsw-alias-bg-layer-2);color:var(--fg)}
      .opc-dsh button:disabled {cursor:not-allowed;opacity:.48}
      .opc-dsh :focus-visible {outline:2px solid var(--brand);outline-offset:2px}
      .opc-dsh input,.opc-dsh textarea,.opc-dsh progress {width:100%;accent-color:var(--brand)}
      .opc-dsh textarea {resize:vertical;min-height:82px}
      .opc-dsh input[type=checkbox] {width:16px;height:16px;margin:0;flex:none}
      .opc-dsh .chip {display:inline-flex;align-items:center;gap:7px;cursor:pointer;font-size:13px}
      .opc-dsh .group {display:grid;gap:10px;grid-template-columns:95px 1fr;align-items:center}
      .opc-dsh .slot {display:grid;gap:8px;align-items:center}
      .opc-dsh .slot label.slot {grid-template-columns:110px minmax(160px,280px) minmax(0,1fr)}
      .opc-dsh .slot label.slot .field {font-size:13px;color:var(--sub)}
      .opc-dsh .slot select {width:100%;min-width:0}
      .opc-dsh .picked {font:12px/1.4 ui-monospace,monospace;color:var(--fg);overflow-wrap:anywhere}
      .opc-dsh .repo {display:grid;grid-template-columns:minmax(0,1fr) 110px 110px auto;gap:10px;align-items:end}
      .opc-dsh .item {border-top:1px solid var(--line);padding-top:11px}
      .opc-dsh .notice {padding:6px 10px;background:var(--soft);border-radius:8px;margin-bottom:8px;font-size:13px;max-height:20vh;overflow:auto}
      .opc-dsh .bad {color:var(--dsw-alias-state-error-primary)}
      .opc-dsh .good {color:var(--dsw-alias-state-success-primary)}
      .opc-dsh progress {display:block;height:5px;margin:6px 0 0}
      .opc-dsh .stats {display:grid;grid-template-columns:repeat(4,1fr);gap:8px;padding:14px;border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
      .opc-dsh .stats b {display:block;font-size:20px;font-weight:550;font-variant-numeric:tabular-nums}
      .opc-dsh .stats div {padding-left:12px;border-left:1px solid var(--line)}
      .opc-dsh .stats div:first-child {border:0;padding-left:0}
      @container (max-width:680px) {
        .opc-dsh main,.opc-dsh .inner {padding-inline:16px}
        .opc-dsh .repo {grid-template-columns:1fr 1fr auto}
        .opc-dsh .repo>label:first-child,.opc-dsh .filters>label:first-child {grid-column:1/-1}
        .opc-dsh .group,.opc-dsh .slot label.slot {grid-template-columns:1fr}
        .opc-dsh .stats,.opc-dsh .filters {grid-template-columns:repeat(2,minmax(0,1fr))}
        .opc-dsh .stats div:nth-child(3) {border:0;padding-left:0}
        .opc-dsh [role=tablist] {gap:12px;justify-content:space-between}
        .opc-dsh .project {gap:6px;padding:12px 0 6px;flex-wrap:wrap}
        .opc-dsh .summary {order:1;flex:1 1 100%}
        .opc-dsh section {padding:16px 0;gap:10px}
        .opc-dsh article,.opc-dsh .inset {padding:12px}
      }
      @container (max-width:420px) {
        .opc-dsh .mark {display:none}
        .opc-dsh h1 {font-size:16px}
        .opc-dsh [role=tablist] {gap:4px}
        .opc-dsh button[role=tab] {font-size:13px}
        .opc-dsh button {padding:7px 9px}
        .opc-dsh .project button {flex:none}
        .opc-dsh .line,.opc-dsh .split {gap:6px}
        .opc-dsh .repo {grid-template-columns:1fr 1fr}
        .opc-dsh .repo>button {grid-column:1/-1}
      }
    `
    function Icon({ size = 18 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round', strokeLinecap: 'round', 'aria-hidden': true },
        h('rect', { x: 3, y: 5, width: 18, height: 15, rx: 3 }),
        h('path', { d: 'M8 5V3h8v2M7 10l3 2.5L7 15m6 0h4' }))
    }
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
      return h('article', null,
        split(row(pill(labels(t, task.kind)), strong(task.title)), muted(date(task.updatedAt))),
        split(muted(`${task.status} · ${sessionIds.length} ${t('个会话', 'sessions')}`),
          row(btn(mode === 'details' ? t('收起', 'Hide') : t('会话与复盘', 'Sessions & reviews'), toggle('details'), false, 'light'),
            btn(resume, toggle('continue'), blocked), btn(t('继续', 'Continue'), () => open(latest(task)), blocked || !latest(task), true))),
        mode === 'continue' && inset(
          muted(t('将携带任务摘要开启新会话，原会话仍会保留。', 'Start a new session with a task summary. Previous sessions are kept.')),
          h('textarea', { value: input, maxLength: 30000, rows: 2, disabled: blocked || !!busy, onChange: e => setInput(e.target.value),
            'aria-label': resume, placeholder: t('补充下一步要求（可选）', 'Next steps (optional)') }),
          row(btn(t('创建并继续','Create and continue'), () => run(resume, 'continueTask', { id, input: input.trim() }, out => {
            created(out); setInput(''); setMode('')
          }), blocked, true), btn(t('取消', 'Cancel'), toggle('continue')))),
        mode === 'details' && inset(
          task.folder && h('code', null, task.folder),
          task.archives?.length ? muted(task.archives.join(' · ')) : null,
          strong(t('关联会话', 'Linked sessions')),
          !sessionIds.length && muted(t('无可打开的会话，可在新会话里继续。', 'No visible sessions. Continue in a new one.')),
          ...[...sessionIds].reverse().map(sid => h('div', { className: 'split', key: sid },
            h('div', { className: 'space' }, muted(sessionInfo(sid)), h('code', null, sid)),
            btn(sid === latest(task) ? t('打开最近会话','Open latest') : t('打开','Open'), () => open(sid), blocked))),
          muted(t('关联后，该会话会参与本任务的后续复盘。请核对会话，关联后无法在此解绑。', 'Linked sessions are included in future reviews and cannot be unlinked here. Check before linking.')),
          choices.length > 0 && select(t('本项目未关联的会话', 'Unlinked sessions in this project'),
            choices.some(s => s.sessionId === link) ? link : '', [['', t('从列表选择或在下方输入 ID', 'Select or enter ID below')],
              ...choices.map(s => [s.sessionId, `${sessionInfo(s.sessionId)} · ${s.sessionId}`])], setLink, blocked || !!busy),
          h('div', { className: 'line end' }, field(t('同项目会话 ID', 'Session ID in this project'), link, setLink, 'session-…', 'space', blocked),
            btn(linkLabel, () => run(linkLabel, 'linkSession', { id, sessionId: link.trim() }, out => {
              setLink(''); ui.notify(out.message || t('已关联', 'Linked'))
            }), blocked || !link.trim() || sessionIds.includes(link.trim()))),
          strong(t('关联复盘','Related reviews')),
          !reviews.length && muted(t('这项任务尚无复盘记录。', 'No reviews for this task yet.')),
          ...reviews.map(review => h('div', { className: 'split', key: review.id },
            h('div', { className: 'space' }, muted(date(review.at)), review.summary),
            btn(t('查看复盘','View review'), () => viewReview(review.id))))))
    }

    function LibraryCard({ item, ui, invalidate }) {
      const { btn, t, blocked, busy, run } = ui
      const [show, setShow] = useState(false)
      const [edit, setEdit] = useState(null)
      const { id, body, editable, feedback } = item
      const action = (type, label) => btn(label, () => {
        if (type !== 'edit' && !window.confirm(`${label} · ${item.title}？\n${t('相关自动手册与技能将停用。','Derived playbooks and skills will be deactivated.')}`)) return
        run(label, 'knowledgeAction', { id, action: type, ...(type === 'edit' ? { body: edit.text, expectedBody: edit.original } : {}) }, () => {
          invalidate(); setEdit(null); ui.notify(t('知识已更新', 'Knowledge updated'))
        })
      }, blocked || (type === 'edit' && (!edit?.text.trim() || edit.text === edit.original || edit.original !== body)), type === 'edit')
      return h('article', null,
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
          editable && (edit !== null ? row(action('edit', t('保存修改','Save changes')), btn(t('取消','Cancel'), () => setEdit(null))) :
            row(btn(t('编辑','Edit'), () => setEdit({ text: body, original: body }), blocked), item.status !== 'stale' && action('stale', t('标记失效','Mark stale')),
              item.status !== 'archived' && action('archive', t('归档','Archive')))),
          row(muted(t('使用反馈','Feedback')), ...[['used', t('已使用','Used')], ['valid', t('有效','Helpful')], ['wrong', t('有误','Incorrect')]].map(([action, label]) =>
            btn(`${label} ${feedback?.[action] || 0}`, () => run(label, 'feedback', { id, action }), blocked))),
          muted(t('每次点击累计一次，供后续深度复盘参考，不改变核实状态。','Each click counts once for future deep reviews. It does not change verification status.'))))
    }

    function Library({ ui, snap }) {
      const { t, btn, run, blocked, field } = ui
      const [filters, setFilters] = useState({ query: '', type: '', status: '' })
      const [count, setCount] = useState(12)
      const [index, setIndex] = useState(null)
      const entries = snap.library || []
      useEffect(() => { setIndex(null) }, [snap.library])
      const results = filterLibrary(entries, filters)
      const change = key => value => { setFilters({ ...filters, [key]: value }); setCount(12) }
      const dropdown = (key, label, all) => select(label, filters[key], [['', all],
        ...Array.from(new Set([...entries.map(item => item[key]), filters[key]].filter(Boolean)), val => [val, labels(t, val)])], change(key))
      return h(React.Fragment, null,
        section(split(title(t('知识库','Knowledge')), row(
          btn(t('立即整理', 'Consolidate'), () => run(t('整理知识', 'Consolidate'), 'consolidateNow', undefined, out => {
            setIndex(null); ui.notify(out?.message || t('已整理', 'Consolidated'))
          }), blocked),
          btn(index === null ? t('查看索引', 'View index') : t('收起索引', 'Hide index'), () => index !== null ? setIndex(null) :
            run(t('读取索引', 'Read index'), 'getIndex', undefined, out => setIndex(out.text || t('暂无内容','Empty index'))), blocked))),
          h('div', { className: 'stats' }, ...[['cases',t('案例','Cases')],['playbooks',t('手册','Playbooks')],['skills',t('领域技能','Domain skills')],['stale',t('过期','Stale')]].map(([key,label]) =>
            h('div', { key }, h('small', null, label), h('b', null, snap.knowledge?.[key] ?? 0)))),
          muted(t('立即整理只维护本地知识与索引，不调用模型。','Local consolidation updates knowledge and the index without model calls.')),
          snap.lastEvolution && muted(date(snap.lastEvolution.at) + ' · ' + snap.lastEvolution.message),
          index !== null && h('pre', { tabIndex: 0 }, index)),
        section(h('div', { className: 'filters' }, field(t('搜索','Search'), filters.query, change('query'), t('标题、正文、证据或编号','Title, content, evidence or ID')),
          dropdown('type', t('类型','Type'), t('所有类型','All types')), dropdown('status', t('状态','Status'), t('所有状态','All states'))),
          muted(results.length ? t(`共 ${results.length} 条`, `${results.length} entries`) : entries.length ? t('没有匹配内容，请更换筛选条件。','No matches. Try another filter.') : t('暂无项目知识。完成任务后，可在「复盘进化」提取经验。','No knowledge yet. Open Reviews after completing a task.')),
          ...results.slice(0, count).map(item => h(LibraryCard, { key: item.id, item, ui, invalidate: () => setIndex(null) })),
          results.length > count && btn(t('加载更多','Load more'), () => setCount(count + 12))))
    }

    function ModelSettings({ ui, snap, draft, setDraft }) {
      const { root, btn, t, toggle, run, blocked, busy } = ui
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
      const warning = t('复盘会将过滤后的会话、归档摘要及相关知识和反馈发给所选模型提供商，按模型计费。过滤不能保证移除所有敏感信息；失败或取消也可能占用额度。',
        'Filtered session and archive summaries, related knowledge and feedback go to the selected provider and may incur charges. Sensitive content may remain. Failed or cancelled calls can count toward the limit.')
      return section(split(title(t('复盘模型与定时整理','Review model & schedule')),
        btn(t('刷新模型','Reload models'), () => setAttempt(attempt + 1), !models && !error, 'light')),
        muted(warning),
        h('div', { className: 'line end' }, h('div', { className: 'space' },
          select(t('DSH 模型','DSH model'), settings.model ? String(selected) : '', options, value => {
            if (value === '') change({ provider: '', model: '', auto: false, incremental: false })
            else if (routes[value]) change({ provider: routes[value].provider, model: routes[value].model })
          }, disabled)),
          h('label', { className: 'field' }, t('每日调用上限（1–100）','Daily call limit (1–100)'),
            h('input', { type: 'number', min: 1, max: 100, step: 1, disabled, value: settings.limit, onChange: e => change({ limit: e.target.value }) }))),
        error ? h('p', { className: 'bad', role: 'alert' }, error) : !models ? muted(t('正在读取 DSH 模型…','Loading DSH models…')) :
          !models.length ? muted(t('没有可用模型，请先在 DSH 配置模型。','No models found. Configure a model in DSH first.')) :
            settings.model && selected < 0 && muted(t('当前模型不在列表中，请重新选择。','The selected model is unavailable. Select another.')),
        !args && h('p', { className: 'bad' }, t('请输入 1 到 100 的整数。','Enter an integer between 1 and 100.')),
        row(toggle(t('自动增量复盘','Automatic incremental reviews'), settings.incremental, incremental => change({ incremental }), '', disabled || !settings.model),
          toggle(t('自动应用低风险建议','Auto-apply low-risk suggestions'), settings.auto, auto => change({ auto }), '', disabled || !settings.model)),
        row(btn(save, () => {
          if (args.model && !window.confirm(`${args.provider} / ${args.model}\n${warning}\n${snap.daily ? t('每日深度复盘已启用。','Daily deep reviews are on.') : ''}\n${save}？`)) return
          run(save, 'saveReviewSettings', reviewArgs(snap, 'saveReviewSettings', args), () => { ui.notify(t('复盘设置已保存','Review settings saved')); setDraft(null) })
        }, disabled || !draft || !args || (!!settings.model && selected < 0), true),
        draft && btn(t('放弃更改','Discard'), () => setDraft(null))),
        inset(toggle(t('每日整理 · 北京时间 02:00','Daily consolidation · 02:00 Asia/Shanghai'), snap.daily, checked => {
          if (checked && current.model && !window.confirm(t('每日整理会同时调用已保存的模型进行深度复盘，是否启用？','Also run deep reviews with the saved model every day?'))) return
          run(t('设置每日整理','Schedule daily consolidation'), 'setDaily', reviewArgs(snap, 'setDaily', checked))
        }), muted(t('立即保存。未选模型时仅本地整理；选定模型后每日深度复盘失败会在当天约 30 分钟后补跑一次，仍受调用上限约束。主动取消不补跑。', 'Saved immediately. Local only without a model. A failed daily deep review may retry once after 30 minutes on the same day, within the call limit. No retry after cancellation.'))))
    }

    function About({ snap, t }) {
      const { plugin, schema } = snap
      if (!plugin || !schema) return section(title(t('关于插件','About')), muted(t('请重启 DSH 加载版本信息。','Restart DSH to load version information.')))
      const format = n => n === null ? '—' : n === 0 ? t('旧版（兼容）','Legacy (compatible)') : `v${n}`
      return section(split(title(t('关于插件','About')), pill(`v${plugin.version}`)),
        muted(`${plugin.name} · ${t('兼容 DSH','Requires DSH')} ${plugin.dshRange}`),
        row(muted(`${t('配置格式','Config format')} ${format(schema.config)}`),
          muted(`${t('工作空间格式','Workspace format')} ${format(schema.workspace)}`),
          muted(`${t('支持的复盘记录格式','Supported review format')} v${schema.supported.reviews}`)),
        (schema.config === 0 || schema.workspace === 0) && muted(t('旧数据可继续读取。首次保存旧配置前会保留备份；首次初始化工作空间时只补充格式标记，不重写原有案例。','Legacy data remains readable. Old settings are backed up before saving. Workspace registration preserves existing cases.')),
        h('details', null, h('summary', { style: { cursor: 'pointer' } }, t('更新日志','Release notes')),
          ...plugin.releases.map(r => h('article', { key: r.version },
            split(strong(`v${r.version}`), r.date && muted(r.date)),
            h('ul', null, ...r.items.map((item, i) => h('li', { key: i }, item)))))))
    }

    function ReviewCard({ review, ui, tasks, show, toggle, running }) {
      const { btn, t, run, blocked } = ui
      const { id: reviewId, changes, taskIds = [], usage = {} } = review
      const action = (label, action, id) => btn(label, () => {
        if (action === 'ignore' && !window.confirm(t('忽略后无法撤销，相同建议后续将去重。继续吗？','Ignoring is permanent. Identical suggestions will be skipped. Continue?'))) return
        if (action === 'rollback' && !window.confirm(`${label}？${t('仅撤销已应用的托管变更，不撤销代码或模型费用。','Only managed changes will be reverted, not code or model charges.')}`)) return
        run(label, 'reviewAction', { reviewId, action, ...(id ? { id } : {}) })
      }, blocked || running, action === 'apply')
      const taskName = id => tasks.find(task => task.id === id)?.title || id
      return h('article', null,
        split(row(pill(review.deep ? t('深度','Deep') : t('增量','Incremental')), muted(date(review.at))),
          toggle && btn(show ? t('收起','Hide') : t(`查看详情 · ${changes.length} 条建议`, `Details · ${changes.length} suggestions`), toggle, false, 'light')),
        h('p', null, review.summary),
        muted(`${taskIds.length} ${t('个任务','tasks')} · ${review.sessionCount || 0} ${t('个会话','sessions')} · ${t('输入','Input')} ${usage.inputTokens ?? '—'} / ${t('输出','Output')} ${usage.outputTokens ?? '—'} Token`),
        show && h('div', { className: 'stack' },
          muted(`${t('复盘编号','Review ID')} ${reviewId} · ${t('生成版本','Created with')} ${review.pluginVersion ? `v${review.pluginVersion}` : t('未记录','Not recorded')}`),
          taskIds.length > 0 && muted(taskIds.map(taskName).join(' · ')),
          !changes.length && muted(t('本次没有新建议。','No new suggestions.')),
          ...changes.map(c => h('div', { key: c.id, className: 'inset' },
            split(strong(`${labels(t, c.type)} · ${c.title}`), muted(labels(t, c.status))),
            h('p', null, c.text), c.appliedText && muted(`${t('实际写入','Written')}: ${c.appliedText}`),
            c.status === 'applied' && c.type !== 'knowledge' && !c.approved && !c.sourceVerified && muted(t('旧版自动规则缺少来源核验，已暂停注入新会话，可回滚。','Legacy automatic rule without verified sources. Not used in new sessions; rollback remains available.')),
            c.taskId && muted(`${t('来源任务','Source task')}: ${taskName(c.taskId)}`), evidence(t, c.evidence),
            c.type === 'project' && c.status === 'pending' && muted(t('应用后将写入项目 AGENTS.md 的托管区。','Applies to the managed section of AGENTS.md.')),
            c.status === 'pending' && row(action(t('应用','Apply'), 'apply', c.id), action(t('忽略','Ignore'), 'ignore', c.id)),
            c.status === 'applied' && row(action(t('回滚此项','Roll back item'), 'rollback', c.id)))),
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
        const [cancelling, setCancelling] = useState(false)
        const [count, setCount] = useState(6)
        const [session, setSession] = useState('')
        const viewport = useRef(null)
        const lock = useRef(false)
        const alive = useRef(true)
        const root = snap?.workspace || ''
        const changed = path.trim() !== root
        const blocked = !snap?.configured || changed
        const { job = {}, history = [], settings = {} } = snap?.evolution || {}
        const tasks = snap?.tasks || []
        const tabs = [['home', t('工作台','Workbench')], ['library', t('知识库','Knowledge')], ['reviews', t('复盘进化','Reviews')], ['settings', t('项目设置','Project settings')]]
        const go = key => {
          setTab(key); setNotice(null)
          if (viewport.current) viewport.current.scrollTop = 0
        }
        const viewReview = id => { setReviewId(id); setPinned(id); setPendingOnly(false); go('reviews') }
        const notify = (text, error = false) => setNotice({ text, error })
        const btn = (text, onClick, disabled = false, primary = false) => h('button', {
          type: 'button', disabled: !!busy || disabled, onClick, className: primary === true ? 'main' : primary || '',
        }, text)
        const field = (caption, value, update, placeholder, cls = '', disabled = false) => h('label', { className: `field ${cls}` }, caption,
          h('input', { value, placeholder, spellCheck: false, autoComplete: 'off', disabled: !!busy || disabled, onChange: e => update(e.target.value) }))
        const toggle = (label, checked, change, title, disabled = blocked) => h('label', { key: title || label, className: 'chip', title },
          h('input', { type: 'checkbox', checked: !!checked, disabled: !!busy || disabled, onChange: e => change(e.target.checked) }), label)
        const ui = { t, btn, field, toggle, blocked, busy, notify, run, root }
        async function refresh(signal, reset = false) {
          const next = await call('snapshot', undefined, root, signal)
          if (!alive.current || signal?.aborted) return
          if (reset || next.workspace !== root) {
            setPath(next.workspace || '')
            setUrl(''); setInput(''); setSession(''); setTest('test'); setProd('prod')
            setReviewId(''); setPinned(''); setPendingOnly(false); setDraft(null); setCount(6); setTab('home')
            if (viewport.current) viewport.current.scrollTop = 0
          }
          setAgents(null)
          setSnap(next)
        }
        useEffect(() => {
          alive.current = true
          const ctrl = new AbortController()
          refresh(ctrl.signal, true).catch(err => { if (!ctrl.signal.aborted) notify(err.message, true) })
          return () => { alive.current = false; ctrl.abort() }
        }, [])
        useEffect(() => {
          if (tab === 'reviews') run(t('刷新复盘记录','Refreshing reviews'), 'snapshot')
        }, [tab])
        useEffect(() => {
          if (!job.running) return
          return watchReview(root, next => {
            setSnap(prev => prev.workspace !== root ? prev : { ...prev, evolution: { ...prev.evolution, job: next } })
            if (!next.running && !lock.current) run(t('读取复盘结果','Loading review results'), 'snapshot')
          }, error => notify(`${error.message} · ${t('请刷新复盘状态','Refresh to check review status')}`, true), window)
        }, [root, job.running, lang])
        // Cancellation must stay available even if a repository operation is pending.
        async function cancelReview() {
          setCancelling(true)
          try {
            const next = await call('cancelReview', undefined, root)
            if (alive.current) setSnap(prev => prev.workspace !== root || !prev.evolution.job.running ? prev :
              { ...prev, evolution: { ...prev.evolution, job: next } })
          } catch (error) {
            if (alive.current) notify(error.message, true)
          } finally { if (alive.current) setCancelling(false) }
        }
        async function run(label, method, args, after) {
          if (lock.current) return
          lock.current = true; setBusy(label); setNotice(null)
          let completed = false
          try {
            if (method !== 'snapshot') {
              const out = await call(method, args, root)
              if (!alive.current) return
              completed = true
              if (after) after(out)
              else notify(out?.message || `${label} · ${t('完成', 'Done')}`)
              if (method === 'getAgentsMd' || method === 'getIndex') return
              if ((method === 'reviewNow' || method === 'cancelReview') && out.running) {
                setSnap(prev => ({ ...prev, evolution: { ...prev.evolution, job: out } }))
                return
              }
            }
            await refresh(undefined)
          } catch (err) {
            if (alive.current) notify(`${completed ? t('操作已提交，刷新失败，请刷新核对：', 'Submitted. Refresh to verify: ') : ''}${err.message}`, true)
          } finally { lock.current = false; if (alive.current) setBusy('') }
        }
        const refreshBtn = btn(t('刷新', 'Refresh'), () => run(t('刷新', 'Refresh'), 'snapshot'), false, 'light')
        const status = busy || notice ? h('div', { className: 'notice ' + (!busy && notice?.error ? 'bad' : ''), role: !busy && notice?.error ? 'alert' : 'status' },
          busy ? `${busy}…` : split(h('span', { className: 'grow' }, notice.text), snap && btn(t('关闭','Dismiss'), () => setNotice(null), false, 'light')),
          busy && h('progress', { 'aria-label': busy })) : null
        const project = root.split(/[\\/]/).filter(Boolean).at(-1) || root || t('产研工作台', 'OPC workbench')
        const pending = history.reduce((sum, r) => sum + r.changes.filter(c => c.status === 'pending').length, 0)
        const summary = snap && h('div', { className: 'summary' },
          h('span', null, t('仓库 ','Repos '), h('b', null, snap.repos.length)),
          h('span', null, t('连接器 ','Connectors '), h('b', null, new Set(Object.values(snap.connectors || {}).filter(Boolean)).size)),
          h('span', { className: job.error ? 'bad' : job.running ? 'good' : '', title: job.error || job.stage },
            job.running ? t('复盘中','Reviewing') : job.error ? t('复盘失败','Review failed') : pending ? t(`${pending} 条待确认`, `${pending} pending`) :
              !settings.model ? t('模型复盘未启用','Model off') : t('复盘空闲','Review idle')))
        const navigation = h('div', { role: 'tablist', 'aria-label': t('项目导航','Project navigation') },
          ...tabs.map(([key, label], i) => h('button', { type: 'button', role: 'tab', id: `opc-${key}`, key,
            'aria-selected': tab === key, 'aria-controls': 'opc-content', tabIndex: tab === key ? 0 : -1,
            onClick: () => go(key), onKeyDown: e => {
              const next = { ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[e.key]
              if (next === undefined) return
              e.preventDefault(); go(tabs[next][0]); e.currentTarget.parentElement.children[next].focus()
            } }, label)))
        const wrap = (...nodes) => h('div', { className: 'opc-dsh', ref: viewport }, h('style', null, styles),
          h('header', null, h('div', { className: 'inner' }, h('div', { className: 'project' },
            h('div', { className: 'mark' }, h(Icon, { size: 22 })),
            h('div', { className: 'grow' }, h('span', { className: 'identity' }, t('OPC 产研工作台','OPC workbench'), snap?.plugin?.version && ` v${snap.plugin.version}`),
              h('h1', { className: 'truncate', title: root }, root ? project : t('请选择项目目录','Select a project folder'))), summary,
            snap && btn(t('切换项目','Switch'), () => go('settings')), (snap || notice) && refreshBtn),
            status, snap && navigation)),
          h('main', { id: 'opc-content', role: 'tabpanel', tabIndex: 0, 'aria-labelledby': snap ? `opc-${tab}` : undefined, key: root },
            snap?.warning && h('p', { className: 'bad', role: 'alert' }, snap.warning),
            snap && blocked && tab !== 'settings' && section(split(muted(changed ? t('项目目录尚未应用。','Project switch pending.') : t('请先设置可用的项目目录。', 'Set a project folder first.')),
              btn(t('前往项目设置','Project settings'), () => go('settings'), false, true))), ...nodes))
        if (!snap) return wrap(!notice && section(muted(t('正在读取工作空间…', 'Loading workspace…')), h('progress', { 'aria-label': t('加载中','Loading') })))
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
        const start = (method, label) => btn(label, () => run(label, method, input.trim(), out => {
          created(out); setInput('')
        }), blocked || !input.trim(), method === 'newAnalysis')
        const progress = job.running ? inset(h('div', { role: 'status' }, job.stage, h('progress', { 'aria-label': job.stage || t('正在复盘','Reviewing') })),
          row(h('button', { type: 'button', disabled: cancelling, onClick: cancelReview }, t('取消复盘','Cancel review')))) :
          job.error ? h('p', { className: 'bad', role: 'alert' }, job.error) : job.stage && muted(job.stage)
        if (tab === 'home') return wrap(
          section(title(t('新任务', 'New task')),
            h('textarea', { value: input, maxLength: 30000, 'aria-label': t('问题或需求', 'Question or request'), rows: 3, disabled: blocked || !!busy, onChange: e => setInput(e.target.value),
              placeholder: blocked ? t('请先应用工作空间目录', 'Apply a workspace first') : t('描述要排查的问题，或输入本次迭代的需求…', 'Describe an issue or an iteration request…') }),
            row(start('newAnalysis', t('新建分析', 'New analysis')), start('newIteration', t('新建迭代', 'New iteration')),
              session && btn(t('打开刚创建的会话', 'Open last session'), () => open(session), blocked))),
          section(split(title(t('最近任务','Recent tasks')), pill(tasks.length)),
            !tasks.length && muted(t('从上方发起分析或迭代，之后可以在这里继续。','Start an analysis or iteration above to continue it here later.')),
            ...tasks.slice(0, count).map(task => h(TaskCard, { key: task.id, task, ctx, ui, tasks, history, open, created, viewReview })),
            tasks.length > count && btn(t('更多任务','More tasks'), () => setCount(count + 10))),
          section(split(title(t('最近复盘','Recent reviews')), btn(t('全部复盘','All reviews'), () => viewReview(''), false, 'light')),
            progress, !history.length && muted(t('暂无记录。可在「复盘进化」查看如何开始。','No reviews yet. Open Reviews to get started.')),
            ...history.slice(0, 3).map(r => h('div', { className: 'split', key: r.id },
              h('div', { className: 'space' }, muted(`${date(r.at)} · ${r.deep ? t('深度复盘','Deep review') : t('增量复盘','Incremental review')}`), r.summary),
              btn(t('查看复盘','View review'), () => viewReview(r.id))))))
        if (tab === 'library') return wrap(h(Library, { snap, ui }))
        if (tab === 'reviews') {
          const review = (deep, label) => btn(label, () => run(label, 'reviewNow', reviewArgs(snap, 'reviewNow', deep), () => {}), blocked || job.running || !settings.model, !deep)
          const selected = history.find(r => r.id === pinned)
          const records = pendingOnly ? history.filter(r => r.changes.some(c => c.status === 'pending')) :
            selected ? [selected, ...history.filter(r => r !== selected)] : history
          return wrap(section(split(title(t('复盘进化','Reviews')), btn(t('模型设置','Model settings'), () => go('settings'))),
            settings.model ? muted(`${settings.provider} / ${settings.model} · ${t('每日调用上限','Daily limit')} ${settings.limit} · ${settings.auto ? t('低风险自动应用','Auto-apply low-risk changes') : t('人工确认','Manual approval')}`) :
              muted(t('请先在项目设置中选择并保存 DSH 复盘模型。','Choose and save a DSH model in Project settings first.')),
            draft && muted(t('存在未保存的复盘设置，本次使用已保存的配置。','Unsaved changes are not used. Reviews use the saved settings.')),
            muted(t('增量复盘只看有变化的任务，深度复盘还会跨任务对照经验。将向模型提供商发送过滤后的会话和归档摘要、知识与反馈，按模型计费。', 'Incremental reviews check changed tasks; deep reviews compare across tasks. Filtered session and archive summaries, knowledge and feedback go to the model provider and may incur charges.')),
            row(review(false, t('增量复盘','Incremental review')), review(true, t('深度复盘','Deep review'))), progress),
          section(split(title(t('复盘历史','Review history')), row(pill(t(`${pending} 条待确认`, `${pending} pending`)),
            btn(pendingOnly ? t('查看全部','View all') : t('只看待确认','Show pending'), () => { setPinned(''); setReviewId(''); setPendingOnly(!pendingOnly) }, !pending && !pendingOnly))),
            !history.length && muted(t('暂无记录。完成任务后，可先尝试增量复盘。','No history. Try an incremental review after completing a task.')),
            pendingOnly && !pending && muted(t('已处理全部待确认建议。','No pending suggestions left.')),
            ...records.map(r => h(ReviewCard, { key: r.id, ui, review: pendingOnly ? { ...r, changes: r.changes.filter(c => c.status === 'pending') } : r, tasks,
              running: job.running, show: pendingOnly || r.id === reviewId, toggle: pendingOnly ? null : () => setReviewId(r.id === reviewId ? '' : r.id) }))))
        }
        const groups = { prod: t('生产', 'Production'), test: t('测试', 'Test') }
        return wrap(
          section(title(t('工作空间', 'Workspace')),
            h('div', { className: 'line', style: { alignItems: 'end' } },
              field(t('本机目录', 'Local directory'), path, setPath, '/Users/you/coding/project', 'space'),
              btn(t('选择目录', 'Browse'), async () => {
                let picked = null
                try {
                  picked = await ctx.get('uiWorkspace')?.pickDirectory?.()
                } catch { notify(t('无法选择目录，请输入本机绝对路径。','Enter a local absolute path instead.'), true) }
                if (typeof picked === 'string' && picked) setPath(picked)
              }),
              btn(t('应用', 'Apply'), () => run(t('设置工作空间', 'Set workspace'), 'setWorkspace', path.trim()), !path.trim() || !changed || job.running, true),
              changed && btn(t('取消', 'Cancel'), () => setPath(root))),
            muted(changed ? t('应用后读取新目录的配置，当前项目未提交的输入会清空。', 'Applying loads the new project and clears unsent drafts.') : t('应用时创建 .workbench/ 和 .dsh/skills/，保留已有文件。', 'Creates .workbench/ and .dsh/skills/ without replacing existing files.')),
            job.running && muted(t('请等待复盘结束或先取消，再切换项目或修改模型。','Wait for or cancel the review before switching projects or changing models.')), progress),
          snap.configured && h(ModelSettings, { ui, snap, draft, setDraft }),
          section(title(t('代码仓库', 'Repositories')),
            h('div', { className: 'repo' }, field(t('SSH 仓库地址', 'SSH repository URL'), url, setUrl, 'git@host:group/repo.git'),
              field(t('生产分支', 'Production'), prod, setProd, 'prod'), field(t('测试分支', 'Test'), test, setTest, 'test'),
              btn(t('拉取', 'Pull'), () => pull({ url, prodBranch: prod, testBranch: test }), blocked || !url.trim() || !prod.trim() || !test.trim(), true)),
            muted(t('先检查两个远程分支，仅拉取生产分支。移除只取消关联，不删除本地目录。', 'Checks both branches, then pulls production only. Removing a repository keeps the local checkout.')),
            ...snap.repos.map(repo => h('div', { key: repo.url, className: 'item' }, split(
              h('div', { className: 'space' }, h('strong', { title: repo.url }, repo.dir),
                muted(`${repo.prodBranch} / ${repo.testBranch} · ${repo.state?.branch || '?'} @ ${repo.state?.head || repo.lastCommit || '?'}`),
                repo.lastError && h('p', { className: 'bad' }, repo.lastError)),
              row(btn(t('重新拉取', 'Pull again'), () => pull(repo), blocked),
                btn(t('移除', 'Remove'), () => run(t('移除关联', 'Remove link'), 'removeRepo', repo.url), blocked)))))),
          section(title(t('连接器使用规则', 'Connector guidance')),
            muted(t('选择后自动保存，指导新会话使用哪个数据源，不更改工具权限。选项来自本机 DSH 已配置的 MCP 连接器。', 'Selections save automatically and guide new sessions. Options come from the MCP connectors configured in this DSH profile.')),
            ...snap.connectorGroups.map(group => {
              const rows = group.slots.map(slot => {
                const chosen = snap.connectors?.[slot.key] || ''
                const options = snap.availableConnectors || []
                const optionNodes = [h('option', { key: '__none__', value: '' }, t('未选择', 'Not selected'))]
                for (const opt of options) optionNodes.push(h('option', { key: opt.name, value: opt.name }, opt.name))
                if (chosen && !options.some(opt => opt.name === chosen)) {
                  optionNodes.push(h('option', { key: '__unlisted__', value: chosen }, `${chosen} (${t('未在当前配置中找到', 'not in current profile')})`))
                }
                return h('label', { key: slot.key, className: 'slot' },
                  h('span', { className: 'field' }, slot.label),
                  h('select', {
                    value: chosen,
                    disabled: !!busy || blocked,
                    'aria-label': slot.label,
                    onChange: e => {
                      const next = { ...(snap.connectors || {}) }
                      const value = e.target.value
                      if (value) next[slot.key] = value
                      else delete next[slot.key]
                      run(t('保存连接器', 'Save connectors'), 'setConnectors', next)
                    },
                  }, optionNodes),
                  chosen ? h('span', { className: 'picked' }, `${slot.label} → ${chosen}`) : null)
              })
              return h('div', { key: group.key, className: 'group' },
                muted(groups[group.key] || group.key),
                h('div', { className: 'slot' }, ...rows))
            }),
            split(h('div', { className: 'space' }, h('strong', null, 'AGENTS.md'),
              muted(snap.agentsMd?.exists ? t('更新仓库与连接器信息，保留托管区外的文字。', 'Updates repository and connector details; keeps text outside managed sections.') : t('首次成功拉取后生成。', 'Created on first successful pull.'))),
              row(btn(agents === null ? t('查看 AGENTS.md','View AGENTS.md') : t('收起 AGENTS.md','Hide AGENTS.md'), () => agents !== null ? setAgents(null) :
                run(t('读取工作说明','Read instructions'), 'getAgentsMd', undefined, out => setAgents(out.text || t('暂无内容','Empty file'))), blocked || !snap.agentsMd?.exists),
              btn(t('更新 AGENTS.md', 'Update AGENTS.md'), () => run(t('更新工作说明', 'Update instructions'), 'updateAgentsMd'), blocked || !snap.repos.length))),
            agents !== null && h('pre', { tabIndex: 0 }, agents)),
          h(About, { snap, t }))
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
