import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const client = runInNewContext(`${source}\nopcClient`, { AbortController })
const { filterFacts, libraryView, relatedFacts, verificationInfo, nextReview, runSummary, reviewResults, scheduleWindow, settingsPlan, reviewArgs, rebuildPlan } = client()
const zh = text => text, en = (_, text) => text
const observed = Date.now() - 1000
const proofs = ['code', 'schema', 'database', 'redis', 'log'].map((kind, i) => ({
  kind, at: observed + i, label: `来源${i}`, scope: i === 0 ? 'workspace' : i % 2 ? 'prod' : 'test', hash: 'private', path: 'private',
}))
const verification = { at: observed + 5, basis: 'evidence', summary: '规则与记录一致', proofs }
const fact = { id: 'A', status: 'active', category: 'api', scope: 'billing', title: '重复提交', text: '幂等', aliases: ['订单'], verification }
const settings = { provider: 'P', model: 'M', auto: true, limit: 5 }
const snap = { workspace: '/project', daily: true, evolution: { settings },
  v2: { facts: [fact], runtime: { calls: 2, runs: [] }, rebuildRevision: 'abc' } }

test('列表、搜索、计数、关联和详情仅使用有效且有验证依据的知识', () => {
  const hidden = ['invalid', 'superseded', 'candidate', 'conflict'].map(status => ({ ...fact, status }))
  for (const patch of [{ stale: true }, { userEdited: true }, { verification: null }, { verification: { ...verification, proofs: [] } }])
    hidden.push({ ...fact, ...patch })
  const preference = { ...fact, id: 'B', category: 'preference', verification: { ...verification, basis: 'user', proofs: [] } }
  const peer = { ...fact, id: 'C' }
  const facts = [...hidden, fact, peer, preference]
  const view = libraryView(facts, { category: 'api' })
  assert.deepEqual(view.active, [fact, peer, preference])
  assert.equal(view.total, 2)
  assert.equal(view.counts.get(''), 3)
  assert.deepEqual(relatedFacts(facts, fact), [peer])
  assert.equal(relatedFacts(facts, { ...fact, scope: '' }).length, 0)
  for (const item of hidden) assert.equal(verificationInfo(item, zh), null)
  assert.match(verificationInfo(preference, zh).basis, /长期偏好/)
  assert.deepEqual(filterFacts(facts, { category: 'api', query: 'BILLING 订单 重复 幂等 来源1 一致' }), [fact, peer])
  assert.deepEqual(filterFacts([fact], { query: 'private' }), [])
})

test('搜索实时更新分类计数、页码夹取；近 7 日按实际创建时间而非更新时间', () => {
  const now = Date.now(), week = 7 * 86400000
  const facts = Array.from({ length: 26 }, (_, i) => ({ ...fact, id: `${i}`, title: `item ${i}`, updatedAt: now,
    category: i === 25 ? 'data' : 'api', createdAt: i < 3 ? now - week + i : undefined }))
  const first = libraryView(facts, { category: 'api' }, now)
  assert.equal(first.recent, 2)
  assert.equal(first.items.length, 12)
  assert.equal(first.pages, 3)
  assert.equal(first.counts.get('data'), 1)
  const last = libraryView(facts, { category: 'api', page: 20 }, now)
  assert.equal(last.current, 2)
  assert.deepEqual(last.items, [facts[24]])
  const empty = libraryView(facts, { query: 'item 25', category: 'api', page: 1 }, now)
  assert.equal(empty.current, 0)
  assert.equal(empty.total, 0)
  assert.equal(empty.counts.get(''), 1)
  assert.equal(empty.counts.get('data'), 1)
  assert.equal(empty.active.length, 26)
})

test('验证依据仅显示公开字段，知识详情支持键盘关闭、只读复制、失败反馈', () => {
  const info = verificationInfo(fact, zh)
  assert.equal(info.basis, '已自动验证')
  assert.equal(info.at, verification.at)
  assert.equal(info.summary, verification.summary)
  assert.deepEqual(Array.from(info.proofs, p => p.label), ['代码 · 工作区 · 来源0','表结构 · 生产环境 · 来源1','数据库 · 测试环境 · 来源2','Redis · 生产环境 · 来源3','日志 · 测试环境 · 来源4'])
  assert.deepEqual(Array.from(info.proofs, p => p.at), proofs.map(p => p.at))
  assert.match(info.proofs[0].freshness, /代码/)
  assert.match(info.proofs[1].freshness, /7 天/)
  for (const proof of info.proofs.slice(2)) assert.match(proof.freshness, /24 小时/)
  assert.match(verificationInfo(fact, en).proofs[0].label, /Code · Workspace/)
  assert.doesNotMatch(JSON.stringify(info), /private/)
  const library = source.slice(source.indexOf('function FactDetails'), source.indexOf('const changes ='))
  for (const marker of ['验证时间', '历史观测时间', 'showModal()', 'node.close()', 'onCancel:', 'clipboard.writeText(item.text)', '复制失败', "'aria-pressed'", "'aria-haspopup': 'dialog'"]) assert.ok(library.includes(marker), marker)
  assert.doesNotMatch(library, /textarea|\.run\(|contentEditable|\.innerHTML/)
})

test('每日时间基于北京日期，标记已执行后跨月、跨年顺延，关闭或错过时如实提示', () => {
  const start = Date.parse('2026-12-31T18:00:00Z')
  assert.equal(nextReview(snap, zh, start - 1), '2027-01-01 02:00')
  assert.equal(nextReview(snap, zh, start), '今日待运行')
  assert.equal(nextReview({ ...snap, daily: false }, zh, start), '已关闭')
  assert.equal(nextReview({ ...snap, lastDay: '2027-01-01' }, zh, start), '2027-01-02 02:00')
  assert.equal(nextReview({ ...snap, lastDay: '2026-12-31' }, en, start - 86400000), '2027-01-01 02:00')
})

test('复盘摘要区分没有新材料、正常零产出、完成、限额、停止、失败和未知', () => {
  const states = ['unchanged', 'limited', 'failed', 'cancelled', 'completed', 'unknown'].map(result => ({ result }))
  states.push({ result: 'completed', invalidated: 1 })
  assert.deepEqual(states.map(r => runSummary(r, zh)), ['无新增内容', '已达额度，未完成部分下次继续', '复盘失败', '已停止', '已完成，暂无新结论', '结果未知', '已完成'])
  assert.equal(new Set(states.map(r => runSummary(r, en))).size, states.length)
  assert.match(source, /job\.total > 0 .*value: job\.done, max: job\.total/)
  assert.equal(source.match(/run\(review, 'reviewNow'/g)?.length, 1)
  assert.doesNotMatch(source, /增量复盘|深度复盘|待补证|扫描待办|重新分析全部历史|启用 V2|setEvidence|知识草稿|actionFact|factHistory|consolidateNow|EvidenceSwitch|Migration\(/)
})

test('模型保存一次确认数据范围，日程和手动复盘请求不扩大授权', () => {
  const text = settingsPlan(snap, settings, zh), english = settingsPlan(snap, settings, en)
  for (const label of ['/project', 'P / M', '最多 5 次', '02:00', '历史', '代码片段', '表结构', '明确的长期偏好', '不把临时统计作为工具证据发送', '脱敏', '立即开始并计费', '不会主动访问数据库', '普通会话', '当前会话模型', '不会关闭召回']) assert.ok(text.includes(label), label)
  assert.doesNotMatch(text, /归档/)
  for (const label of ['/project', 'P / M', '02:00', 'history', 'charges', 'read-only tool calls', 'table schemas', 'long-term user preferences', 'do not query databases directly or send temporary statistics as tool evidence']) assert.ok(english.includes(label), label)
  assert.match(source, /args\.model && !window\.confirm\(settingsPlan\(snap, args, t\)\)/)
  assert.match(source, /snap\.v2\?\.taskOnly \|\| !snap\.v2\?\.evidence/)
  assert.match(source, /仅使用原授权材料/)
  assert.match(source, /连接器必须唯一绑定.*旧证据失效/)
  assert.match(source, /value: chosen, disabled: .*snap\.v2\?\.evidence && job\.running/)
  for (const enabled of [true, false]) assert.deepEqual({ ...reviewArgs(snap, 'setDaily', enabled) }, { enabled, expectedSettings: settings })
  assert.deepEqual({ ...reviewArgs(snap, 'reviewNow') }, { expectedSettings: settings })
})

test('重建只在高级维护出现，检查并发、额度、模型、刷新凭据及双重确认', () => {
  const plan = rebuildPlan(snap, zh)
  assert.deepEqual({ ...plan.args }, { confirm: true, revision: 'abc', expectedSettings: settings, expectedDaily: true })
  assert.match(plan.scope, /1 条可见知识.*保留原始会话.*当日已用额度/)
  assert.match(plan.cost, /P \/ M.*2\/5/)
  for (const patch of [{ sync: { running: true } }, { evolution: { settings, job: { running: true } } },
    { evolution: { settings: { ...settings, model: '' } } }, { v2: { ...snap.v2, rebuildRevision: '' } },
    { v2: { ...snap.v2, runtime: { calls: 5 } } }]) assert.equal(rebuildPlan({ ...snap, ...patch }, zh).args, undefined)
  const maintenance = source.slice(source.indexOf('function Maintenance'), source.indexOf('const switchRow'))
  assert.equal(maintenance.match(/window\.confirm\(/g).length, 2)
  assert.match(maintenance, /高级维护/)
  assert.match(source, /ui\.ready && h\(Maintenance/)
  assert.equal(source.match(/清空并重建知识库/g).length, 1)
})

test('页面停留跨过证据时效时，最早到期的证据使整条知识退出；代码无固定期限', () => {
  const day = 86400000
  const entry = (...proofs) => ({ ...fact, verification: { ...verification, proofs } })
  const code = entry(proofs[0]), schema = entry(proofs[1]), mixed = entry(...proofs)
  const entries = [code, schema, mixed]
  const initial = libraryView(entries, {}, observed + day)
  assert.equal(initial.recheck, observed + day + 2)
  const partial = libraryView(entries, {}, initial.recheck)
  assert.deepEqual(partial.items, [code, schema])
  assert.equal(partial.recheck, observed + 7 * day + 1)
  const final = libraryView(entries, {}, partial.recheck)
  assert.deepEqual(final.items, [code])
  assert.equal(final.recheck, Infinity)
})

test('无调用检查独立展示，不让上次产生知识的复盘冒充本次，也不重复历史', () => {
  const runs = [{ at: 2, result: 'completed', updated: 2 }, { at: 1, result: 'limited' }]
  const lastRun = { at: 3, result: 'unchanged', local: true }
  assert.equal(reviewResults({ runs, lastRun }).latest, lastRun)
  assert.equal(reviewResults({ runs, lastRun }).earlier, runs)
  assert.match(runSummary(lastRun, zh), /本地校验完成，未调用模型/)
  assert.deepEqual(reviewResults({ runs, lastRun: runs[0] }).earlier, [runs[1]])
  assert.equal(reviewResults({ runs }).latest, runs[0])
})

test('手动复盘通知按批次匹配，短任务读完快照前不展示旧成果，不串入自动任务错误', () => {
  const { manualResult, reviewStatusText } = client()
  const last = { at: 1, automatic: false, result: 'completed', calls: 2 }
  const r = { at: 2, automatic: false, result: 'unchanged', total: 18, unchanged: 18, calls: 0 }
  assert.equal(manualResult(2, { running: true, at: 2 }, last, zh), null)
  assert.equal(reviewStatusText({ running: true, at: 2 }, last, zh), '')
  assert.match(reviewStatusText({ at: 2 }, last, zh), /尚未同步/)
  const text = reviewStatusText({ at: 2 }, r, zh)
  assert.equal(text, '已检查 18 个会话 · 暂无新增内容 · 未消耗额度')
  assert.equal(manualResult(2, { at: 3, error: '其他错误' }, r, zh).text, text)
  assert.equal(manualResult(2, { at: 3, running: true }, r, zh).text, text)
  assert.match(manualResult(2, { at: 3 }, { ...r, at: 3, automatic: true }, zh).text, /未能读取/)
  assert.equal(manualResult(2, { at: 2, error: '写入失败' }, last, zh).error, true)
  assert.match(reviewStatusText({ at: 2, stage: '已达每日额度' }, last, zh), /未启动/)
  assert.match(reviewStatusText({}, r, en), /Checked 18 chats.*No new material.*No quota used/)
})

test('区分未选模型、跳过、没有材料、已付费零产出、续跑与缺少统计的旧记录', () => {
  const { reviewStatusText } = client()
  const show = patch => reviewStatusText({}, { result: 'unchanged', calls: 0, ...patch }, zh)
  assert.match(show({ local: true, pending: 1 }), /1 个分片待处理.*未选模型.*未消耗额度/)
  assert.match(show({ running: 1, skipped: 2 }), /1 个运行中.*跳过 2 个会话/)
  assert.match(show({ total: 0 }), /没有可复盘的会话/)
  assert.match(show({ processed: 3 }), /没有可提炼的材料/)
  assert.match(show({ result: 'completed', calls: 2 }), /暂无新结论.*调用模型 2 次/)
  assert.match(show({ result: 'limited', pending: 4, calls: 1 }), /4 个分片待处理.*下次继续/)
  assert.match(show({ result: 'failed', failed: 1 }), /1 个失败.*复盘失败/)
  assert.match(show({ result: 'cancelled', calls: 1 }), /已停止.*调用模型 1 次/)
  assert.doesNotMatch(show({ calls: undefined }), /已检查|未消耗|undefined/)
})

test('北京时间跨零点及两点刷新；驻留页面只探测只读状态、识别短任务和卸载取消', async () => {
  const midnight = Date.parse('2026-12-31T16:00:00Z')
  assert.notEqual(scheduleWindow(midnight - 1), scheduleWindow(midnight))
  assert.notEqual(scheduleWindow(midnight), scheduleWindow(midnight + 2 * 3600000))
  const calls = []
  let poll, refreshes = 0, cleared = false, at = 1
  const { watchSchedule } = client(async (_, init) => {
    calls.push({ ...JSON.parse(init.body), signal: init.signal })
    return { ok: true, json: async () => ({ ok: true, result: { at } }) }
  })
  const clock = { setInterval(fn) { poll = fn; return 1 }, clearInterval() { cleared = true } }
  const page = new EventTarget()
  const stop = watchSchedule('/project', { at: 1 }, () => refreshes++, clock, page)
  await poll()
  assert.equal(refreshes, 0)
  at = 2
  await Promise.all([poll(), poll()])
  assert.equal(refreshes, 1)
  assert.deepEqual(calls.map(c => c.method), ['reviewStatus', 'reviewStatus'])
  assert.ok(calls.every(c => c.workspace === '/project'))
  stop()
  assert.equal(cleared, true)
  assert.equal(calls[0].signal.aborted, true)
})
