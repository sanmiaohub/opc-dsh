import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync, readdirSync, symlinkSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { createWorkbench } from '../index.js'
import { openConfig } from '../src/config.js'
import { digest } from '../src/extract.js'
import { saveBinding } from '../src/sessions.js'
import { temporary } from './temp.js'

const settings = { provider: 'local', model: 'mock', limit: 10, allowEvidence: true }
const rule = { key: 'footprint.quota', category: 'business', scope: '工作区代码', title: '足迹弹窗额度',
  text: '足迹弹窗的 weeklyLimit 为 2。', op: 'add' }
const preference = '以后分析先给结论。'
const sourceLine = 'const weeklyLimit = 2;'
const signal = new AbortController().signal
const content = text => [{ type: 'text', text }]
const user = text => ({ role: 'user', source: { kind: 'user' }, content: content(text) })
const pref = r => ({ ...rule, category: 'preference', scope: '', key: 'answer.summary', title: '表达偏好', text: r.text, evidence: [r.ref] })
const reply = p => p.mode === 'verify' ? JSON.stringify({ checks: [{ id: 'c1', verdict: 'supported', relation: 'replaces',
  summary: '对应属性的值与描述相符。', citations: [{ ref: 'p1', quote: p.observations[0].text }] }] }) :
  [{ ...rule, evidence: p.rows.filter(r => r.role !== 'user').map(r => r.ref) }]

async function setup(t, cwd = temporary('project'), root = temporary('profile')) {
  const hooks = {}, dispose = [], agents = [], sessions = new Map(), requests = [], reads = []
  const model = {
    reply, listProviders: () => [{ id: settings.provider }], listModels: () => [{ id: settings.model }],
    async *stream(request) {
      assert.equal(request.tools, undefined)
      const payload = JSON.parse(request.messages[0].content[0].text)
      requests.push(payload)
      const changes = await model.reply(payload)
      yield { type: 'text-delta', text: typeof changes === 'string' ? changes : JSON.stringify({ changes }) }
      yield { type: 'usage', usage: { inputTokens: 15, outputTokens: 4 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctx = {
    get: key => key === 'llm' ? model : null, agents: { list: () => agents }, workingDirectory: { get: s => s.cwd },
    effect(fn) { dispose.push(fn()) }, on(key, fn) { (hooks[key] ??= []).push(fn) },
    sessionController: {
      async list() { return { items: [...sessions.values()].map(({ row }) => row) } },
      async events({ address }) {
        reads.push(address.sessionId)
        const records = sessions.get(address.sessionId).records
        return { records, cursor: records.length }
      },
    },
  }
  function append(id, text, time = 1, path = cwd, answer = false) {
    if (!sessions.has(id)) sessions.set(id, { row: { sessionId: id, cwd: path }, records: [] })
    const { row, records } = sessions.get(id)
    row.updatedAt = time
    records.push({ event: { seq: records.length + 1, time, type: answer ? 'assistant/message' : 'user/message',
      data: answer ? { message: { content: content(text) } } : user(text) } })
    return row
  }
  async function create(id, path = cwd) {
    const tools = new Map(), a = { id, tools, session: { cwd: path, header: { cwd: path } } }
    a.ctx = { inject(_, fn) {
      const names = [], exit = fn({ tools: { register(tool) { tools.set(tool.name, tool); names.push(tool.name) } },
        systemPrompt: { section(s) { a.section = s }, context(c) { a.context = c } } })
      return { dispose() { for (const name of names) tools.delete(name); exit() } }
    } }
    agents.push(a)
    for (const hook of hooks['agent/created']) await hook({ agent: a })
    return a
  }
  async function ask(agent, turn) {
    await hooks['agent/pre-step'][0]({ agent, turn, step: 1, signal }, () => ({ kind: 'enter', messages: [user('足迹弹窗的额度？')] }))
    return agent.context.text({ agent, session: agent.session, signal })
  }
  const host = createWorkbench(ctx, root)
  async function close() { await host.close(); for (const end of dispose.splice(0)) await end() }
  t.after(close)
  const call = (method, args, workspace = cwd) => host.invoke({ method, args, workspace })
  const snap = async () => (await call('snapshot')).v2
  async function wait() {
    for (let i = 0; i < 1000; i++) {
      const job = await call('reviewStatus')
      if (!job.running) return job
      await tick()
    }
    assert.fail('复盘未完成')
  }
  const review = async args => { await call('reviewNow', args); return wait() }
  if (!(await call('snapshot')).configured) await call('setWorkspace', cwd, '')
  return { host, call, snap, create, ask, append, close, wait, review, root, cwd, model, requests, sessions, reads,
    dir: join(cwd, '.workbench/knowledge'), checkpoint: join(root, 'review-progress') }
}

async function rebuildArgs(f) {
  const s = await f.call('snapshot')
  return { confirm: true, expectedSettings: s.evolution.settings, expectedDaily: s.daily, revision: s.v2.rebuildRevision }
}

async function backfill(f) {
  await f.call('backfill', await rebuildArgs(f))
  return f.wait()
}

function observed(f, id = 'proofChat', external = false) {
  const time = Date.now() - 100
  f.append(id, '足迹弹窗的额度？', time)
  const { records } = f.sessions.get(id)
  const push = (type, data, extra = {}) => records.push({ event: { type, time, seq: records.length + 1,
    data: { turn: 1, step: 1, ...data }, ...extra } })
  const path = join(f.cwd, 'quota.js'), callId = 'read1'
  writeFileSync(path, sourceLine)
  const args = external ? { table_name: 'footprints' } : { file_path: 'quota.js' }
  push('turn/start', {})
  push('tool/call', { callId, name: external ? 'mcp__mydb__get_schema_info' : 'read', arguments: JSON.stringify(args) })
  push('tool/result', { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, isError: false,
    content: content(external ? '[{"COLUMN_NAME":"weeklyLimit","DATA_TYPE":"int"}]' : sourceLine) }, meta: external ? undefined :
    { path, offset: 1, totalLines: 1, lines: [{ number: 1, text: sourceLine }] } }, { surfaceOp: 'append', sourceEventSeqs: [records.length] })
  push('assistant/message', { step: 2, message: { content: content(external ? 'footprints 有 weeklyLimit 字段' : rule.text) } })
  push('turn/end', { reason: { kind: 'completed' } })
}

async function project(t, limit = 10) {
  const f = await setup(t)
  await f.call('saveReviewSettings', { ...settings, limit })
  observed(f)
  return f
}

test('自动初始化，未选模型只在本地核验；授权后提炼与核验相互隔离，普通会话与任务同样召回', async t => {
  const f = await setup(t), other = temporary('other')
  assert.equal((await f.snap()).migration.ready, true)
  observed(f)
  f.append('private', 'password: hidden', 3, f.cwd, true)
  f.append('outside', '以后不要发给其他项目。', 2, other)
  f.append('busy', '以后不要发送运行中记录。').running = true
  assert.match((await f.review()).stage, /本地/)
  assert.equal(f.requests.length, 0); assert.equal((await f.snap()).runtime.lastRun.local, true)
  const ordinary = await f.create('normal'), outsider = await f.create('elsewhere', other)
  saveBinding(f.root, 'owned', { workspace: f.cwd, kind: 'analysis', folder: '.workbench/analyses/owned' })
  const task = await f.create('owned')
  assert.equal(ordinary.tools.size, 5); assert.equal(outsider.tools.size, 0)
  assert.equal(task.tools.size, 5); assert.match(task.section.text, /wb_knowledge_search/)
  await f.call('saveReviewSettings', settings)
  assert.equal((await f.review()).error, '')
  const v = await f.snap(), first = v.facts[0]
  assert.deepEqual(f.requests.map(p => p.mode), ['extract','verify'])
  assert.equal(first.status, 'active'); assert.equal(first.verification.proofs[0].label, 'quota.js:1')
  assert.equal(v.runtime.runs[0].added, 1); assert.equal(v.runtime.runs[0].automatic, false)
  assert.equal(v.runtime.total, 3); assert.equal(v.runtime.running, 1)
  assert.doesNotMatch(JSON.stringify([v, f.requests]), /proofChat|"hash"|"answerSeq"|hidden|其他项目|运行中记录/)
  assert.ok(!JSON.stringify(f.requests.at(-1)).includes('足迹弹窗的额度？'))
  assert.match(await f.ask(ordinary, 1), /weeklyLimit/)
  await f.review(); assert.equal(f.requests.length, 2); assert.equal((await f.snap()).runtime.runs.length, 1)
  assert.equal((await f.snap()).runtime.lastRun.result, 'unchanged')
  writeFileSync(join(f.cwd, 'quota.js'), 'let weeklyLimit = 2;')
  assert.equal((await f.snap()).facts[0].freshness, 'stale')
  assert.match(await f.ask(ordinary, 2), /复核|核对|过期/)
  await f.review()
  assert.equal(f.requests.at(-1).observations[0].text, 'let weeklyLimit = 2;')
  const after = await f.snap()
  assert.equal(after.runtime.runs[0].invalidated, 1); assert.equal(after.facts[0].status, 'active')
  assert.equal(after.facts[0].freshness, 'current')
  await assert.rejects(f.review({ factId: first.id }), /刷新/)
  for (const method of ['factAction','factHistory','migrateKnowledge','restoreKnowledge','setEvidence']) {
    await assert.rejects(f.call(method, {}), /未知操作/)
  }
})

// 0.7.0 carried V2 cursors and the day's spend into V3, but not lastModelAt.
// Use sequenced projections so an inherited cursor really would skip the read.
function inherited(f, patch = {}) {
  const path = join(f.dir, 'runtime.json')
  const state = JSON.parse(readFileSync(path))
  const { evidenceRevision, evidence, connectors, revoked } = openConfig(f.root).get(f.cwd)
  const evidenceScope = evidence ? digest(['observations-v1', evidenceRevision, { evidence, connectors, revoked }]) : undefined
  const cursors = {}
  for (const [id, { row, records }] of f.sessions) {
    const seq = records.length
    row.projections = { kind: 'sequenced', asOfSeq: seq }
    cursors[id] = { seq, cut: seq, offset: 0, listedAt: row.updatedAt }
  }
  writeFileSync(path, JSON.stringify({ ...state, evidenceScope, cursors, calls: 1, ...patch }))
  return path
}

test('0.7.1 空库：23 个已读会话仅回补一次，1 个跳过；只接受可定位的线索，不自动召回', async t => {
  const f = await setup(t)
  await f.call('saveReviewSettings', settings)
  const text = '足迹弹窗的额度按自然周刷新。'
  f.append('chat', text, 2, f.cwd, true)
  for (let i = 1; i < 23; i++) f.append(`chat${i}`, '普通问题')
  inherited(f, { calls: 0, sessionReviewV3: true })
  f.append('legacy', '旧会话').formatStatus = 'migration-required'
  const clue = { text, category: 'business', ref: 'r1' }
  f.model.reply = () => JSON.stringify({ changes: [], clues: [clue, clue, { ...clue, text: '模型捏造的业务结论' }, { ...clue, ref: 'r9' }] })
  assert.equal((await f.review()).error, '')
  assert.equal(f.requests.length, 0)
  assert.equal((await f.snap()).runtime.backfillAvailable, true)
  await assert.rejects(f.call('backfill', {}), /确认/)
  assert.equal((await backfill(f)).error, '')
  const { facts, runtime: { lastRun, clues } } = await f.snap()
  assert.deepEqual([lastRun.total, lastRun.filtered, lastRun.migrationRequired, lastRun.calls, lastRun.cluesAdded], [24,22,1,1,1])
  assert.deepEqual(clues.map(({ text, category }) => ({ text, category })), [{ text, category: 'business' }]); assert.deepEqual(facts, [])
  assert.doesNotMatch(await f.ask(await f.create('other'), 1), /自然周/)
  await f.review()
  assert.equal((await f.snap()).runtime.lastRun.unchanged, 23)
  assert.equal(f.requests.length, 1)
  await assert.rejects(backfill(f), /没有可回补/)
  await f.call('confirmClue', { id: clues[0].id })
  assert.equal((await f.snap()).facts[0].verification.basis, 'confirmed')
})

test('归档必须显式授权，独立回补不重发会话，撤销后不再发送或显示归档线索', async t => {
  const f = await setup(t)
  await f.call('saveReviewSettings', settings)
  const dir = join(f.cwd, '.workbench', 'analyses', 'private-folder')
  mkdirSync(dir, { recursive: true })
  const text = '订单金额采用分为存储单位。'
  writeFileSync(join(dir, 'conclusion.md'), text + '\npassword: hidden')
  f.append('old', '订单信息按门店隔离。', 2, f.cwd, true)
  f.model.reply = () => []
  await f.review(); assert.equal(f.requests.length, 1)
  assert.equal((await f.snap()).reviewArchives, false)
  await f.call('saveReviewSettings', { ...settings, reviewArchives: true, expectedArchives: false })
  await assert.rejects(f.review({ expectedArchives: false }), /刷新/)
  f.model.reply = () => JSON.stringify({ changes: [], clues: [{ ref: 'r1', category: 'data', text }] })
  assert.equal((await f.review()).error, '')
  const { runtime } = await f.snap()
  assert.equal(runtime.lastRun.archives, 1); assert.equal(runtime.lastRun.unchanged, 1)
  assert.equal(runtime.clues[0].text, text); assert.equal(f.requests.length, 2)
  assert.doesNotMatch(JSON.stringify(f.requests), /private-folder|hidden|conclusion.md/)
  await f.review(); assert.equal(f.requests.length, 2)
  await f.call('saveReviewSettings', { ...settings, reviewArchives: false })
  writeFileSync(join(dir, 'conclusion.md'), text + '汇总使用元。')
  await f.review(); assert.deepEqual((await f.snap()).runtime.clues, []); assert.equal(f.requests.length, 2)
})

test('升级空库：18 个未变会话重扫一次，零产出不重复扣费，保留当天用量和排除记录', async t => {
  const f = await project(t)
  for (let i = 1; i < 18; i++) f.append(`chat${i}`, '普通提问')
  const lastRun = { at: 1, automatic: false, result: 'unchanged', calls: 0, processed: 0 }
  const path = inherited(f, { lastRun, unchanged: 18, lastAutoDay: '2032-12-16' })
  const state = JSON.parse(readFileSync(path))
  state.cursors['archive:iterations/example/design.md'] = { length: 1, offset: 1 }
  writeFileSync(path, JSON.stringify(state))
  const decisions = readFileSync(join(f.dir, 'decisions.json'))
  f.model.reply = () => []
  const job = await backfill(f)
  assert.equal(job.error, '')
  const first = (await f.snap()).runtime
  assert.equal(first.processed, 18)
  assert.equal(first.lastRun.at, job.at)
  assert.equal(first.lastRun.total, 18); assert.equal(first.lastRun.processed, 18)
  assert.equal(first.calls, 2); assert.equal(first.lastAutoDay, '2032-12-16')
  assert.equal(first.lastRun.added, 0); assert.equal(first.lastRun.calls, 1)
  assert.deepEqual(readFileSync(join(f.dir, 'decisions.json')), decisions)
  const { cursors } = JSON.parse(readFileSync(path))
  assert.equal(Object.keys(cursors).length, 19)
  assert.deepEqual(cursors['archive:iterations/example/design.md'], { length: 1, offset: 1 })
  await f.review()
  const next = (await f.snap()).runtime
  assert.equal(next.lastRun.unchanged, 18); assert.equal(next.lastRun.calls, 0)
  assert.equal(next.lastRun.result, 'unchanged'); assert.equal(next.runs.length, 1)
  assert.equal(f.requests.length, 1)
})

test('升级空库：定时不重扫，手动回补达到额度，重启跨日仅续验，保留运行中会话', async t => {
  const f = await project(t, 2)
  f.append('busy', preference).running = true
  inherited(f)
  await f.host.tick(Date.parse('2032-12-15T18:00Z')); await f.wait()
  assert.equal(f.requests.length, 0)
  assert.equal((await f.snap()).runtime.backfillAvailable, true)
  await backfill(f)
  const first = (await f.snap()).runtime
  assert.equal(first.lastRun.automatic, false); assert.equal(first.lastRun.result, 'limited')
  assert.equal(first.lastRun.running, 1); assert.equal(first.lastRun.pending, 1)
  assert.deepEqual(f.requests.map(p => p.mode), ['extract'])
  assert.match((await f.review()).stage, /额度/)
  await f.close()
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 86400000)
  const g = await setup(t, f.cwd, f.root)
  for (const entry of f.sessions) g.sessions.set(...entry)
  await g.review()
  assert.deepEqual(g.requests.map(p => p.mode), ['verify'])
  assert.equal((await g.snap()).facts.length, 1)
  g.sessions.get('busy').row.running = false
  g.model.reply = p => [pref(p.rows[0])]
  await g.review()
  assert.equal((await g.snap()).facts.length, 2)
})

test('升级空库：取消后只继续未完成会话，零请求批次也持久化纠偏标记', async t => {
  const f = await setup(t)
  await f.call('saveReviewSettings', settings)
  f.append('a', '普通提问')
  const path = inherited(f)
  await backfill(f)
  assert.equal((await f.snap()).runtime.lastRun.processed, 1)
  assert.equal(f.requests.length, 0)
  assert.equal(JSON.parse(readFileSync(path)).collectorVersion, 2)
  f.append('b', preference)
  const started = Promise.withResolvers()
  f.model.reply = () => { started.resolve(); return new Promise(() => {}) }
  await f.call('reviewNow'); await started.promise
  await f.call('cancelReview'); await f.wait()
  const cancelled = (await f.snap()).runtime.lastRun
  assert.equal(cancelled.result, 'cancelled'); assert.equal(cancelled.unchanged, 1)
  assert.equal(cancelled.pending, 1); assert.equal(cancelled.calls, 1)
  f.model.reply = () => []
  await f.review()
  assert.equal((await f.snap()).runtime.lastRun.unchanged, 1)
  assert.equal(f.requests.length, 2)
})

test('健康的 0.7.0 已复盘零产出及非空库，均不重新发送会话', async t => {
  for (const empty of [true, false]) {
    const f = await project(t)
    if (empty) f.model.reply = () => []
    await f.review()
    const before = f.requests.length
    const path = inherited(f, { sessionReviewV3: undefined, runs: [], lastChangeAt: undefined, lastModelAt: empty ? Date.now() : undefined })
    const state = JSON.parse(readFileSync(path))
    state.cursors['archive:legacy'] = { offset: 1 }
    writeFileSync(path, JSON.stringify(state))
    await f.review()
    assert.equal(f.requests.length, before)
    assert.equal((await f.snap()).runtime.lastRun.unchanged, 1)
  }
})

test('重建原子备份知识、来源、进度和计数，保留排除记录、已用预算与自动日期', async t => {
  const f = await project(t), stale = await rebuildArgs(f)
  await f.host.tick(Date.parse('2032-12-15T18:00Z')); await f.wait()
  const first = (await f.snap()).facts[0]
  await assert.rejects(f.call('rebuildKnowledge', stale), /重新确认/)
  assert.match(await f.ask(await f.create('check'), 1), /weeklyLimit/)
  const args = await rebuildArgs(f)
  const before = ['facts.json','runtime.json','decisions.json'].map(n => [n, readFileSync(join(f.dir, n))])
  const result = await f.call('rebuildKnowledge', args)
  assert.equal(result.running, true); assert.equal(result.count, 1); assert.equal(result.runs, 1)
  assert.equal((await f.wait()).error, '')
  const archive = join(f.cwd, result.backup)
  for (const [name, bytes] of before) assert.deepEqual(readFileSync(join(archive, name)), bytes)
  assert.deepEqual(readFileSync(join(f.dir,'decisions.json')), before[2][1])
  assert.equal(JSON.parse(readFileSync(join(archive, 'usage.json'))).automatic, 1)
  const { facts, runtime, usage } = await f.snap()
  assert.equal(f.requests.length, 4); assert.deepEqual(f.requests[2].known, [])
  assert.equal(runtime.calls, 4); assert.equal(runtime.runs.length, 1); assert.equal(runtime.lastBackup, result.backup)
  assert.equal(runtime.lastAutoDay, '2032-12-16'); assert.equal(usage.automatic, 0)
  assert.equal(facts.length, 1); assert.notEqual(facts[0].id, first.id); assert.equal(facts[0].text, rule.text)
  assert.equal(JSON.parse(readFileSync(join(f.dir,'runtime.json'))).inputTokens, 60)
  await assert.rejects(f.call('rebuildKnowledge', args), /重新确认/)
  await f.review(); assert.equal(f.requests.length, 4)
})

test('无确认、日程变更、复盘运行中、额度用尽、模型失效均不能清空', async t => {
  const f = await project(t, 1)
  const args = await rebuildArgs(f), backup = join(f.cwd, '.workbench/backups'), before = readdirSync(backup)
  await assert.rejects(f.call('rebuildKnowledge', { ...args, confirm: false }), /确认/)
  await assert.rejects(f.call('rebuildKnowledge', { ...args, expectedDaily: !args.expectedDaily }), /变更/)
  await assert.rejects(f.call('rebuildKnowledge', args, temporary('other')), /切换/)
  const started = Promise.withResolvers(), response = Promise.withResolvers()
  f.model.reply = () => { started.resolve(); return response.promise }
  await f.call('reviewNow'); await started.promise
  await assert.rejects(f.call('rebuildKnowledge', await rebuildArgs(f)), /正在执行/)
  response.resolve([]); await f.wait()
  await assert.rejects(f.call('rebuildKnowledge', await rebuildArgs(f)), /额度/)
  await f.call('saveReviewSettings', settings); f.model.listModels = () => []
  await assert.rejects(f.call('rebuildKnowledge', await rebuildArgs(f)), /模型/)
  assert.equal((await f.snap()).facts.length, 0); assert.deepEqual(readdirSync(backup), before)
})

test('清空前拒绝非知识文件和链接，不移动工作区其他数据', async t => {
  for (const link of [false, true]) {
    const f = await project(t), data = readFileSync(join(f.dir, 'runtime.json'))
    if (link) symlinkSync(join(f.dir, 'runtime.json'), join(f.dir, 'usage.json'))
    else writeFileSync(join(f.dir, 'unrelated.txt'), 'original')
    await assert.rejects(f.call('rebuildKnowledge', await rebuildArgs(f)), /未知文件或链接/)
    assert.deepEqual(readFileSync(join(f.dir, 'runtime.json')), data)
  }
})

test('限额为 1：首次无未验证知识；跨天重启优先独立核验旧片，保留续写', async t => {
  const f = await project(t, 1)
  await f.review()
  const { facts, runtime } = await f.snap()
  assert.equal(facts.length, 0); assert.equal(runtime.pending, 1); assert.equal(runtime.runs[0].result, 'limited')
  assert.equal(f.requests.length, 1); assert.equal(await f.ask(await f.create('new'), 1), '')
  const path = join(f.checkpoint, readdirSync(f.checkpoint)[0])
  assert.equal(statSync(path).mode & 0o077, 0)
  assert.doesNotMatch(readFileSync(path, 'utf8'), /proofChat|const weeklyLimit|verification/)
  assert.doesNotMatch(readFileSync(join(f.dir, 'runtime.json'), 'utf8'), /weeklyLimit/)
  const reads = f.reads.length
  assert.match((await f.review()).stage, /额度/)
  assert.equal(f.reads.length, reads); assert.equal((await f.snap()).runtime.runs.length, 1)
  await f.close()
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 86400000)
  const g = await setup(t, f.cwd, f.root)
  for (const entry of f.sessions) g.sessions.set(...entry)
  g.append('proofChat', preference, Date.now())
  assert.equal((await g.review()).error, '')
  assert.deepEqual(g.requests.map(p => p.mode), ['verify'])
  assert.equal((await g.snap()).facts[0].text, rule.text); assert.equal((await g.snap()).runtime.pending, 1)
  assert.deepEqual(readdirSync(g.checkpoint), [])
  await g.call('saveReviewSettings', settings); g.model.reply = p => [pref(p.rows[0])]
  await g.review(); assert.equal(g.requests[1].rows[0].text, preference)
  assert.equal((await g.snap()).facts.length, 2)
})

test('旧断点不授权伪证据：跨天源码变化则不得沿用旧结论', async t => {
  const f = await project(t, 1)
  await f.review()
  writeFileSync(join(f.cwd, 'quota.js'), 'const weeklyLimit = 3;')
  await f.call('saveReviewSettings', settings); await f.review()
  assert.equal((await f.snap()).facts.length, 0)
  assert.ok(!f.requests.some(p => p.mode === 'verify')); assert.deepEqual(readdirSync(f.checkpoint), [])
})

test('混合分片中偏好原话不进入技术断点，恢复时重新从授权来源核对', async t => {
  const f = await project(t, 1)
  f.sessions.get('proofChat').records[0].event.data = user(preference)
  f.model.reply = p => p.mode === 'verify' ? reply(p) : [pref(p.rows[0]), ...reply(p)]
  await f.review()
  const path = join(f.checkpoint, readdirSync(f.checkpoint)[0])
  assert.ok(!readFileSync(path, 'utf8').includes(preference))
  assert.deepEqual((await f.snap()).facts, [])
  await f.call('saveReviewSettings', settings); await f.review()
  assert.deepEqual(f.requests.map(p => p.mode), ['extract','verify'])
  assert.deepEqual((await f.snap()).facts.map(fact => fact.text).sort(), [rule.text, preference].sort())
})

test('同批线索和事实跨日续验：断点不提前发布，恢复后分别保存', async t => {
  const f = await project(t, 1)
  const text = '弹窗额度按自然周刷新。'
  const records = f.sessions.get('proofChat').records
  records.find(r => r.event.type === 'assistant/message').event.data.message.content[0].text += text
  f.model.reply = p => p.mode === 'verify' ? reply(p) : JSON.stringify({ changes: reply(p),
    clues: [{ ref: p.rows.find(r => r.role === 'answer').ref, category: 'business', text }] })
  await f.review(); assert.deepEqual((await f.snap()).runtime.clues, [])
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 86400000)
  await f.review()
  const { runtime, facts } = await f.snap()
  assert.deepEqual(f.requests.map(p => p.mode), ['extract','verify'])
  assert.equal(facts.length, 1); assert.equal(facts[0].text, rule.text)
  assert.deepEqual(runtime.clues.map(({ category, text }) => ({ category, text })), [{ category: 'business', text }])
  await f.call('ignoreClue', { id: runtime.clues[0].id })
  assert.deepEqual((await f.snap()).runtime.clues, [])
})

test('过期断点不再复用，重新提炼为空也不留下临时文件', async t => {
  const f = await project(t, 1)
  await f.review()
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 7 * 86400000)
  f.model.reply = () => []
  await f.review()
  assert.deepEqual(f.requests.map(p => p.mode), ['extract','extract'])
  assert.deepEqual((await f.snap()).facts, []); assert.deepEqual(readdirSync(f.checkpoint), [])
})

test('多仓长路径、auth/config、UTS 和 API 路由贯通采集、独立核验、入库和搜索', async t => {
  const cwd = temporary('multi'), root = temporary('profile')
  const init = await setup(t, cwd, root); await init.close()
  const dir = 'llxfd-backend-api-travel'
  openConfig(root).save({ repos: [{ dir, url: 'https://example.org/travel.git', prodBranch: 'main' }] })
  const f = await setup(t, cwd, root)
  await f.call('saveReviewSettings', settings)
  observed(f)
  const folder = `${dir}/app/Service/auth/config/${'TravelService/'.repeat(9)}`
  const rel = folder + 'FootprintController.uts'
  const route = '/api/footprints/travel/weekly/notification/limits'
  const line = `const weeklyLimitRoute = '${route}';`
  mkdirSync(join(cwd, folder), { recursive: true }); writeFileSync(join(cwd, rel), line)
  const { records } = f.sessions.get('proofChat')
  records[2].event.data.arguments = JSON.stringify({ file_path: rel })
  const result = records[3].event.data
  result.meta.path = join(cwd, rel); result.meta.lines[0].text = line; result.message.content = content(line)
  const text = `足迹弹窗 weeklyLimitRoute 接口路径为 ${route}。`
  records[4].event.data.message.content = content(text)
  f.model.reply = p => p.mode === 'verify' ? reply(p) : [{ ...reply(p)[0], category: 'api', text }]
  assert.equal((await f.review()).error, '')
  const { runtime, facts } = await f.snap(), d = runtime.lastRun.diagnostics
  assert.deepEqual([d.codeCalls,d.codeKept,d.chunksWithEvidence,d.extractionCalls,d.verificationCalls,d.factsSkippedAtApply], [1,1,1,1,1,0])
  assert.equal(facts[0].verification.proofs[0].label, rel + ':1')
  const agent = await f.create('apiSearch')
  const output = await agent.tools.get('wb_knowledge_search').execute({ query: '足迹弹窗' }, { agent, signal })
  assert.ok(output.includes(route)); assert.ok(output.includes('evidence'))
})

test('CSV 表结构七天后降级，保留依据且不会再次发送过期结构', async t => {
  const f = await setup(t)
  await f.call('setConnectors', { 'test.db': 'mydb' }); await f.call('saveReviewSettings', settings)
  observed(f, 'schema', true)
  f.sessions.get('schema').records[3].event.data.message.content = content('COLUMN_NAME,DATA_TYPE,COLUMN_COMMENT\nweeklyLimit,int,"private,metadata"')
  f.model.reply = p => p.mode === 'verify' ? reply(p) : [{ ...reply(p)[0], category: 'data',
    scope: '测试环境', text: '足迹弹窗 footprints 表存在 weeklyLimit 字段，类型为 int。' }]
  await f.review()
  const before = await f.snap()
  assert.equal(before.runtime.lastRun.diagnostics.schemaKept, 1)
  assert.equal(before.facts[0].freshness, 'current')
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 7 * 86400000)
  await f.review()
  assert.equal((await f.snap()).facts[0].freshness, 'stale')
  assert.equal(JSON.parse(readFileSync(join(f.dir, 'facts.json'))).facts[0].freshness, 'stale')
  assert.equal(f.requests.length, 2)
  assert.doesNotMatch(JSON.stringify(f.requests), /private,metadata/)
})

test('历史表结构只在对应环境生效，改绑后不可发出原观察或用于回答', async t => {
  const f = await setup(t)
  await f.call('setConnectors', { 'test.db': 'mydb' }); await f.call('saveReviewSettings', settings)
  observed(f, 'schema', true)
  f.model.reply = p => p.mode === 'verify' ? reply(p) : [{ ...reply(p)[0], category: 'data',
    scope: '测试环境', text: '足迹弹窗 footprints 表存在 weeklyLimit 字段，类型为 int。' }]
  await f.review()
  assert.equal((await f.snap()).facts[0].verification.proofs[0].scope, 'test')
  assert.doesNotMatch(JSON.stringify(f.requests), /mydb|COLUMN_NAME/u)
  await f.call('setConnectors', {})
  await f.call('setConnectors', { 'prod.db': 'mydb' })
  assert.doesNotMatch(await f.ask(await f.create('new'), 1), /footprints/)
  await f.review(); assert.equal((await f.snap()).facts.length, 0); assert.equal(f.requests.length, 2)
})

test('空数组、假引文、模型自报状态均不产生知识，合法零产出可提交游标', async t => {
  for (const kind of ['empty','unsupported','fake']) {
    const f = await project(t)
    f.model.reply = p => {
      if (kind === 'empty') return '[]'
      if (p.mode === 'verify') return kind === 'fake' ? reply(p).replace(sourceLine, 'fake') : '{"checks":[]}'
      return [{ ...reply(p)[0], status: 'active', verification: { basis: 'user' } }]
    }
    assert.equal((await f.review()).error, '')
    const { facts, runtime } = await f.snap()
    assert.equal(facts.length, 0); assert.equal(runtime.pending, 0); assert.equal(runtime.runs[0].result, 'completed')
    await f.review(); assert.equal(f.requests.length, kind === 'empty' ? 1 : 2)
    assert.equal((await f.snap()).runtime.runs.length, 1)
  }
})

test('独立核对期间变更代码，拒绝提交并保留待重试分片', async t => {
  const f = await project(t)
  f.model.reply = p => {
    if (p.mode === 'verify') writeFileSync(join(f.cwd, 'quota.js'), 'let weeklyLimit = 3;')
    return reply(p)
  }
  assert.match((await f.review()).error, /证据/)
  const snap = await f.snap(); assert.equal(snap.facts.length, 0); assert.equal(snap.runtime.pending, 1)
})

test('仅用户完整的长期偏好原话可以生效，后续明确纠正更新原条', async t => {
  const f = await setup(t)
  await f.call('saveReviewSettings', settings)
  f.append('preference', preference)
  f.append('example', '示例：\n以后展示完整记录。')
  f.append('assistant', preference, 2, f.cwd, true)
  f.model.reply = p => [pref(p.rows.at(-1))]
  await f.review()
  const { facts } = await f.snap()
  assert.equal(facts.length, 1); assert.equal(facts[0].verification.basis, 'user'); assert.equal(facts[0].text, preference)
  assert.equal(f.requests.length, 1)
  const corrected = '以后分析先给结论，再列出依据。'
  f.append('correction', corrected, 3)
  f.model.reply = p => [{ ...pref(p.rows.at(-1)), op: 'update', targetId: p.known[0].id }]
  await f.review()
  const next = await f.snap()
  assert.equal(next.facts.length, 1); assert.equal(next.facts[0].id, facts[0].id)
  assert.equal(next.facts[0].text, corrected); assert.equal(next.runtime.runs[0].updated, 1)
})

test('核验中禁止改授权或环境，取消不提交，已发请求照计费', async t => {
  const f = await project(t)
  const { promise, resolve } = Promise.withResolvers(), started = Promise.withResolvers()
  f.model.reply = p => { if (p.mode === 'verify') { started.resolve(); return promise } return reply(p) }
  await f.call('reviewNow'); await started.promise
  await assert.rejects(f.call('saveReviewSettings', settings), /正在执行/)
  await assert.rejects(f.call('setConnectors', { 'test.db': 'other' }), /停止/)
  await f.call('cancelReview'); resolve('{"checks":[]}'); await f.wait()
  const snap = await f.snap(); assert.equal(snap.facts.length, 0); assert.equal(snap.runtime.calls, 2)
  assert.equal(snap.runtime.runs[0].result, 'cancelled'); assert.equal(snap.runtime.pending, 1)
})

test('取消、来源变化、无效响应均保留进度与实际调用数，重启后续跑', async t => {
  const f = await project(t, 4)
  const started = Promise.withResolvers()
  f.model.reply = () => { started.resolve(); return new Promise(() => {}) }
  await f.call('reviewNow'); await started.promise
  await f.call('cancelReview'); await f.wait()
  assert.match((await f.snap()).runtime.runs[0].message, /已取消/)
  f.model.reply = () => { f.append('proofChat', '足迹弹窗补充', 2); return [] }
  assert.match((await f.review()).error, /来源已变化/)
  f.model.reply = () => 'bad'
  assert.match((await f.review()).error, /格式异常/)
  assert.equal((await f.snap()).facts.length, 0)
  await f.close()
  const g = await setup(t, f.cwd, f.root)
  for (const entry of f.sessions) g.sessions.set(...entry)
  await g.review(); assert.equal((await g.snap()).runtime.calls, 4)
  assert.match((await g.review()).stage, /额度/)
  await g.call('saveReviewSettings', settings); await g.review()
  assert.equal(g.requests.length, 2); assert.equal((await g.snap()).facts.length, 1)
})

test('仅授权任务时，复盘和召回都要求存在同项目的原始任务', async t => {
  const cwd = temporary('legacy-recall'), root = temporary('profile')
  const init = await setup(t, cwd, root); await init.close()
  openConfig(root).save({ taskOnly: true, evidence: false, review: { provider: 'local', model: 'mock', limit: 10 } })
  const task = { workspace: cwd, kind: 'analysis', folder: '.workbench/analyses/owned' }
  saveBinding(root, 'owned', task)
  saveBinding(root, 'continued', { ...task, taskId: 'owned' })
  saveBinding(root, 'orphan', { ...task, linkedOnly: true, taskId: 'gone', folder: '.workbench/analyses/gone' })
  const f = await setup(t, cwd, root)
  for (const id of ['owned', 'continued', 'ordinary', 'orphan']) {
    f.append(id, preference)
    const agent = await f.create(id)
    assert.equal(agent.tools.has('wb_knowledge_search'), ['owned', 'continued'].includes(id))
  }
  f.model.reply = () => []
  await f.review()
  assert.deepEqual(new Set(f.reads), new Set(['owned', 'continued']))
})

test('旧任务授权不读取普通会话，不外发代码；显式同意扩大范围后自动重扫', async t => {
  const cwd = temporary('legacy'), root = temporary('profile')
  const init = await setup(t, cwd, root); await init.close()
  openConfig(root).save({ taskOnly: true, evidence: false, review: { provider: 'local', model: 'mock', limit: 10 } })
  saveBinding(root, 'owned', { workspace: cwd, kind: 'analysis', folder: '.workbench/analyses/owned' })
  const f = await setup(t, cwd, root)
  f.append('ordinary', '以后输出使用表格。'); observed(f, 'owned'); f.append('owned', preference, Date.now())
  f.model.reply = p => [pref(p.rows.at(-1))]
  await f.review()
  assert.ok(f.reads.every(id => id === 'owned')); assert.equal(f.requests.length, 1)
  assert.doesNotMatch(JSON.stringify(f.requests), /const weeklyLimit|使用表格/)
  await f.call('saveReviewSettings', settings); f.model.reply = reply; await f.review()
  assert.ok(f.reads.includes('ordinary')); assert.ok(f.requests.some(p => p.mode === 'verify'))
})

test('损坏进度不降级，也不重新计费', async t => {
  const f = await project(t), path = join(f.dir, 'runtime.json')
  writeFileSync(path, '{')
  assert.equal((await f.snap()).migration.ready, false)
  await assert.rejects(f.review(), /损坏/)
  assert.equal(f.requests.length, 0); assert.equal(readFileSync(path, 'utf8'), '{')
})
