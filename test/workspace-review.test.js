import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, readdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { createWorkbench } from '../index.js'
import { openConfig } from '../src/config.js'
import { saveBinding } from '../src/sessions.js'
import { distill } from '../src/knowledge.js'
import { listFacts } from '../src/facts.js'
import { temporary } from './temp.js'

const settings = { provider: 'local', model: 'mock', incremental: false, limit: 10 }
const fact = { key: 'footprint.quota', category: 'business', scope: '开发分支', title: '足迹弹窗额度',
  text: '足迹弹窗每周一次，尚未上线。', op: 'add', evidence: ['r1'] }
const signal = new AbortController().signal
const content = text => [{ type: 'text', text }]
const user = text => ({ role: 'user', source: { kind: 'user' }, content: content(text) })
async function setup(t, cwd = temporary('project'), root = temporary('profile')) {
  const hooks = {}, dispose = [], agents = [], sessions = new Map(), requests = []
  const model = {
    reply: () => [fact], listProviders: () => [{ id: settings.provider }], listModels: () => [{ id: settings.model }],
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
      async events({ address }) { const records = sessions.get(address.sessionId).records; return { records, cursor: records.length } },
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
  const migrate = async () => {
    const s = await call('snapshot')
    return call('migrateKnowledge', { confirm: true, expectedSettings: s.evolution.settings, expectedDaily: s.daily }, s.workspace)
  }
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
  return { host, call, snap, create, ask, append, close, migrate, wait, review, root, cwd, model, requests, sessions }
}

const rule = { ...fact, text: '足迹弹窗的 weeklyLimit 为 2。', scope: '工作区代码' }
async function rebuildArgs(f) {
  const s = await f.call('snapshot')
  return { confirm: true, expectedSettings: s.evolution.settings, expectedDaily: s.daily, revision: s.v2.rebuildRevision }
}

test('重建完整备份人工编辑、来源、历史、进度和计数；从原会话重新生成并保留当天预算', async t => {
  const f = await setup(t)
  await f.migrate(); await f.call('saveReviewSettings', settings)
  f.append('source', '足迹弹窗额度？')
  await f.review()
  const first = (await f.snap()).facts[0], stale = await rebuildArgs(f)
  await f.call('factAction', { action: 'edit', id: first.id, version: first.version, text: '足迹弹窗人工修订' })
  await assert.rejects(f.call('rebuildKnowledge', stale), /重新确认/)
  const agent = await f.create('check')
  assert.match(await f.ask(agent, 1), /人工修订/)
  const args = await rebuildArgs(f), live = join(f.cwd, '.workbench/v2')
  const before = ['facts.json','runtime.json'].map(n => [n, readFileSync(join(live, n))])
  const result = await f.call('rebuildKnowledge', args)
  assert.equal(result.running, true); assert.equal(result.count, 1); assert.equal(result.runs, 1)
  assert.equal((await f.wait()).error, '')
  const archive = join(f.cwd, result.backup)
  for (const [name, bytes] of before) assert.deepEqual(readFileSync(join(archive, name)), bytes)
  assert.equal(JSON.parse(readFileSync(join(archive, 'usage.json'))).automatic, 1)
  const { facts, runtime, usage } = await f.snap()
  assert.equal(f.requests.length, 2); assert.deepEqual(f.requests[1].known, [])
  assert.equal(runtime.calls, 2); assert.equal(runtime.runs.length, 1); assert.equal(runtime.lastBackup, result.backup)
  assert.equal(runtime.runs[0].deep, true); assert.equal(usage.automatic, 0)
  assert.equal(facts.length, 1); assert.notEqual(facts[0].id, first.id); assert.equal(facts[0].text, fact.text)
  assert.equal(JSON.parse(readFileSync(join(live,'runtime.json'))).inputTokens, 30)
  await assert.rejects(f.call('rebuildKnowledge', args), /重新确认/)
  await f.review(); assert.equal(f.requests.length, 2)
})

test('无确认、日程变更、复盘运行中、额度用尽、模型失效均不能清空', async t => {
  const f = await setup(t)
  await f.migrate(); await f.call('saveReviewSettings', { ...settings, limit: 1 })
  const args = await rebuildArgs(f), backup = join(f.cwd, '.workbench/backups'), before = readdirSync(backup)
  await assert.rejects(f.call('rebuildKnowledge', { ...args, confirm: false }), /确认/)
  await assert.rejects(f.call('rebuildKnowledge', { ...args, expectedDaily: !args.expectedDaily }), /变更/)
  await assert.rejects(f.call('rebuildKnowledge', args, temporary('other')), /切换/)
  f.append('chat', '足迹弹窗额度')
  const started = Promise.withResolvers(), response = Promise.withResolvers()
  f.model.reply = () => { started.resolve(); return response.promise }
  await f.call('reviewNow'); await started.promise
  await assert.rejects(f.call('rebuildKnowledge', await rebuildArgs(f)), /正在执行/)
  response.resolve([fact]); await f.wait()
  await assert.rejects(f.call('rebuildKnowledge', await rebuildArgs(f)), /额度/)
  await f.call('saveReviewSettings', settings); f.model.listModels = () => []
  await assert.rejects(f.call('rebuildKnowledge', await rebuildArgs(f)), /模型/)
  assert.equal((await f.snap()).facts.length, 1); assert.deepEqual(readdirSync(backup), before)
})

test('清空前拒绝非知识文件和链接，不移动工作区其他数据', async t => {
  for (const link of [false, true]) {
    const f = await setup(t)
    await f.migrate(); await f.call('saveReviewSettings', settings)
    const dir = join(f.cwd, '.workbench/v2'), data = readFileSync(join(dir, 'runtime.json'))
    if (link) symlinkSync(join(dir, 'runtime.json'), join(dir, 'usage.json'))
    else writeFileSync(join(dir, 'unrelated.txt'), 'original')
    await assert.rejects(f.call('rebuildKnowledge', await rebuildArgs(f)), /未知文件或链接/)
    assert.deepEqual(readFileSync(join(dir, 'runtime.json')), data)
  }
})

const sourceLine = 'const weeklyLimit = 2;'
function observed(f, id = 'proofChat', external = false) {
  const time = Date.now() - 100
  f.append(id, '足迹弹窗的额度？', time)
  const { records } = f.sessions.get(id)
  const push = (type, data, extra = {}) => records.push({ event: { type, time, seq: records.length + 1,
    data: { turn: 1, step: 1, ...data }, ...extra } })
  const path = join(f.cwd, 'quota.js'), callId = 'read1'
  writeFileSync(path, sourceLine)
  const args = external ? { query: 'SELECT COUNT(*) AS n FROM footprints' } : { file_path: 'quota.js' }
  push('turn/start', {})
  push('tool/call', { callId, name: external ? 'mcp__mydb__execute_sql' : 'read', arguments: JSON.stringify(args) })
  push('tool/result', { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, isError: false,
    content: content(external ? '[{"n":2}]' : sourceLine) }, meta: external ? undefined :
    { path, offset: 1, totalLines: 1, lines: [{ number: 1, text: sourceLine }] } }, { surfaceOp: 'append', sourceEventSeqs: [records.length] })
  push('assistant/message', { step: 2, message: { content: content(external ? 'footprints 当时有 2 条' : rule.text) } })
  push('turn/end', { reason: { kind: 'completed' } })
}

async function evidenceProject(t, limit = 10) {
  const f = await setup(t)
  await f.migrate(); await f.call('saveReviewSettings', { ...settings, limit })
  f.enable = async () => {
    const snap = await f.call('snapshot')
    return f.call('setEvidence', { enabled: true, expectedSettings: snap.evolution.settings, expectedDaily: snap.daily })
  }
  f.reply = p => p.mode === 'verify' ? JSON.stringify({ checks: [{ id: 'c1', verdict: 'supported',
    summary: '对应属性的值与描述相符。', citations: [{ ref: 'p1', quote: p.observations[0].text }] }] }) :
    [{ ...rule, evidence: p.rows.filter(r => r.role !== 'user').map(r => r.ref) }]
  f.model.reply = f.reply
  return f
}

test('启用只需一次：历史重扫、独立核对、自动生效，代码变化即时阻止召回并可重读', async t => {
  const f = await evidenceProject(t)
  observed(f)
  await f.review()
  assert.equal((await f.snap()).facts[0].status, 'candidate')
  assert.ok(!JSON.stringify(f.requests).includes(sourceLine))
  await assert.rejects(f.call('setEvidence', { enabled: true, expectedSettings: {}, expectedDaily: false }), /变更/)
  await f.enable()
  assert.equal((await f.review()).error, '')
  const v = await f.snap(), first = v.facts[0]
  assert.deepEqual(f.requests.map(p => p.mode), ['extract','extract','verify'])
  assert.equal(first.status, 'active'); assert.equal(first.verification.proofs[0].label, 'quota.js:1')
  assert.equal(v.runtime.runs[0].verified, 1)
  assert.doesNotMatch(JSON.stringify([v, f.requests]), /proofChat|"hash"|"answerSeq"/)
  assert.ok(!JSON.stringify(f.requests.at(-1)).includes('足迹弹窗的额度？'))
  const a = await f.create('ordinary')
  assert.match(await f.ask(a, 1), /weeklyLimit/)
  await f.review(); assert.equal(f.requests.length, 3)
  writeFileSync(join(f.cwd, 'quota.js'), 'let weeklyLimit = 2;')
  assert.doesNotMatch(await f.ask(a, 2), /weeklyLimit/)
  assert.equal((await f.snap()).facts[0].stale, true)
  await f.review({ deep: true })
  assert.equal(f.requests.at(-1).observations[0].text, 'let weeklyLimit = 2;')
  const after = await f.snap()
  assert.equal(after.runtime.runs[0].expired, 1); assert.equal(after.facts[0].status, 'active')
  assert.equal(after.facts[0].version, first.version + 2)
  await f.call('setEvidence', { enabled: false }); await f.review()
  assert.equal(f.requests.length, 4)
})

test('额度用尽保留线索，单条补证只处理选定来源，不改其他会话游标', async t => {
  const f = await evidenceProject(t, 1); await f.enable(); observed(f)
  await f.review()
  const item = (await f.snap()).facts[0]
  assert.equal(item.status, 'candidate'); assert.equal(f.requests.length, 1)
  assert.doesNotMatch(await f.ask(await f.create('new'), 1), /weeklyLimit/)
  const args = { deep: true, factId: item.id, factVersion: item.version }
  await assert.rejects(f.review({ ...args, factVersion: 8 }), /已变化/)
  await f.call('saveReviewSettings', settings); f.append('else', '绝不能发给单条检查的其他会话')
  assert.equal((await f.review(args)).error, '')
  assert.equal(f.requests.length, 2); assert.equal(f.requests[1].mode, 'verify')
  assert.equal((await f.snap()).facts[0].status, 'active')
  await f.review(); assert.match(JSON.stringify(f.requests.at(-1)), /绝不能发给单条检查的其他会话/)
})

test('配置的历史统计只在对应环境生效，改绑后不可再用于回答', async t => {
  const f = await evidenceProject(t); await f.call('setConnectors', { 'test.db': 'mydb' }); await f.enable()
  observed(f, 'statistics', true)
  f.model.reply = p => p.mode === 'verify' ? f.reply(p) : [{ ...f.reply(p)[0], category: 'data',
    scope: '测试环境', text: '足迹弹窗统计表 footprints 当时有 2 条。' }]
  await f.review()
  assert.equal((await f.snap()).facts[0].verification.proofs[0].scope, 'test')
  assert.doesNotMatch(JSON.stringify(f.requests), /mydb|SELECT|COUNT\(/u)
  await f.call('setConnectors', {})
  await f.call('setConnectors', { 'prod.db': 'mydb' })
  assert.doesNotMatch(await f.ask(await f.create('new'), 1), /footprints/)
  await f.review(); assert.equal((await f.snap()).facts[0].status, 'candidate')
  assert.ok(!f.requests.at(-1).rows.some(row => row.role === 'observation'))
})

test('假引文与模型自报状态不能晋升；相同材料补证失败后不重复扣费', async t => {
  const f = await evidenceProject(t); await f.enable(); observed(f)
  f.model.reply = p => p.mode === 'verify' ? f.reply(p).replace(sourceLine, 'fake') :
    [{ ...f.reply(p)[0], status: 'active', verification: { basis: 'user' } }]
  await f.review(); await f.review({ deep: true })
  const count = f.requests.length
  await f.review({ deep: true }); assert.equal(f.requests.length, count)
  assert.equal((await f.snap()).facts[0].status, 'candidate')
})

test('独立核对期间变更代码，拒绝提交并保留待重试分片', async t => {
  const f = await evidenceProject(t); await f.enable(); observed(f)
  f.model.reply = p => {
    if (p.mode === 'verify') writeFileSync(join(f.cwd, 'quota.js'), 'let weeklyLimit = 3;')
    return f.reply(p)
  }
  assert.match((await f.review()).error, /证据/)
  const snap = await f.snap(); assert.equal(snap.facts.length, 0); assert.equal(snap.runtime.pending, 1)
})

test('冲突先冻结：深度复盘必须核对两个版本，不能只选看起来更可信的一个', async t => {
  const f = await evidenceProject(t); await f.enable(); observed(f); await f.review()
  f.append('disagree', '足迹弹窗的 weeklyLimit 改为 3。', Date.now())
  f.model.reply = () => [{ ...rule, text: '足迹弹窗的 weeklyLimit 为 3。' }]
  await f.review()
  const item = (await f.snap()).facts[0]
  assert.equal(item.status, 'conflict')
  f.model.reply = f.reply
  await f.review({ deep: true })
  const last = f.requests.at(-1)
  assert.equal(last.conflict, true); assert.equal(last.claims.length, 2)
  assert.equal((await f.snap()).facts[0].status, 'conflict')
  f.model.reply = p => {
    const reply = JSON.parse(f.reply(p))
    reply.checks.push({ id: 'c2', verdict: 'contradicted' })
    return JSON.stringify(reply)
  }
  const result = await f.review({ deep: true, factId: item.id, factVersion: item.version })
  assert.equal(result.error, '')
  const resolved = (await f.snap()).facts[0]
  assert.equal(resolved.status, 'active'); assert.equal(resolved.text, rule.text)
  assert.equal(resolved.alternative, undefined); assert.equal(resolved.version, item.version + 1)
})

test('仅用户完整的长期偏好原话可以直接生效，带上下文的片段不行', async t => {
  const f = await evidenceProject(t); await f.enable()
  const text = '以后分析先给结论。'
  f.append('preference', text)
  f.append('example', '示例：\n以后展示完整记录。')
  f.model.reply = p => [{ ...fact, category: 'preference', scope: '', key: `delivery.${p.rows.length}`,
    title: '表达偏好', text: p.rows.at(-1).text, evidence: [p.rows.at(-1).ref] }]
  await f.review()
  const { facts } = await f.snap()
  assert.equal(facts.find(f => f.text === text).verification.basis, 'user')
  assert.equal(facts.find(f => f.text !== text).status, 'candidate')
  assert.equal(f.requests.length, 2)
})

test('证据核对过程中不允许切换授权、改绑，取消后不提交且保留调用数', async t => {
  const f = await evidenceProject(t); await f.enable(); observed(f)
  const { promise, resolve } = Promise.withResolvers()
  const started = Promise.withResolvers()
  f.model.reply = p => { if (p.mode === 'verify') { started.resolve(); return promise } return f.reply(p) }
  await f.call('reviewNow'); await started.promise
  await assert.rejects(f.call('setEvidence', { enabled: false }), /正在执行/)
  await assert.rejects(f.call('setConnectors', { 'test.db': 'other' }), /停止/)
  await f.call('cancelReview'); resolve('{"checks":[]}'); await f.wait()
  const snap = await f.snap(); assert.equal(snap.facts.length, 0); assert.equal(snap.runtime.calls, 2)
  assert.equal(snap.evidence, true); assert.equal(snap.runtime.pending, 1)
})

test('普通会话 → 自动召回 → 另一个会话纠正 → 原条更新；任务权限、历史和失效隔离', async t => {
  const { cwd, root, call, snap, append, create, ask, model, requests, migrate, review } = await setup(t)
  const other = temporary('other')
  const ordinary = await create('normal'), outsider = await create('elsewhere', other)
  saveBinding(root, 'owned', { workspace: cwd, kind: 'analysis', folder: '.workbench/analyses/owned' })
  const task = await create('owned')
  assert.ok(task.tools.has('wb_recall')); assert.equal(ordinary.tools.size, 0)
  await call('setDaily', false); await call('saveReviewSettings', settings)
  await assert.rejects(call('migrateKnowledge', {}), /确认/)
  await assert.rejects(call('migrateKnowledge', { confirm: true, expectedDaily: true }), /变更/)
  append('session-private', '足迹弹窗每周一次，未上线。\npassword: hidden', 3, cwd, true)
  append('outside', '另一个项目', 2, other)
  append('busy', '暂不采集').running = true
  await migrate()
  assert.equal(ordinary.tools.size, 6); assert.equal(outsider.tools.size, 0)
  assert.equal(task.tools.size, 6); assert.match(task.section.text, /wb_knowledge_search/)
  await assert.rejects(call('knowledgeAction', {}), /停用/)
  await call('consolidateNow'); assert.equal(requests.length, 0)
  const { runtime } = await snap()
  assert.equal(runtime.total, 2); assert.equal(runtime.pending, 1); assert.equal(runtime.running, 1)
  assert.equal((await review()).error, '')
  assert.equal(requests[0].rows[0].role, 'answer')
  assert.doesNotMatch(JSON.stringify(requests), /hidden|session-private|另一个项目|暂不采集/)
  const first = (await snap()).facts[0], fresh = await create('fresh')
  assert.equal(first.status, 'candidate'); assert.match(await ask(fresh, 1), /每周一次/)
  assert.doesNotMatch(JSON.stringify(await snap()), /session-private|#answer:/)
  append('correction', '更正足迹弹窗额度：订单和定位共用每周一次。', 5)
  model.reply = p => [{ ...fact, text: '订单和定位共用每周一次，尚未上线。', op: 'update', targetId: p.known[0].id }]
  await review(); await review()
  assert.equal(requests.length, 2)
  const data = await snap(), current = data.facts[0]
  assert.equal(data.facts.length, 1); assert.equal(current.id, first.id); assert.equal(current.version, 2)
  assert.match(await ask(fresh, 2), /订单和定位共用/)
  assert.equal((await call('factHistory', { id: first.id }))[0].text, first.text)
  await call('factAction', { id: first.id, version: 2, action: 'invalidate' })
  assert.equal(await ask(fresh, 3), '')
  assert.equal((await snap()).usage.automatic, 2)
  await call('restoreKnowledge', { confirm: true })
  assert.equal(ordinary.tools.size, 0); assert.ok(task.tools.has('wb_recall'))
  assert.equal((await snap()).migration.version, 1)
  assert.equal(JSON.parse(readFileSync(join(cwd, '.workbench/evolution/engine-state.json'))).calls, 2)
  await migrate()
  assert.equal((await snap()).usage.automatic, 0)
  assert.equal((await snap()).runtime.calls, 2)
})

test('取消和过期材料不写结论，失败照计费，重启接续且达到额度时全量不清除游标', async t => {
  const f = await setup(t)
  await f.migrate(); await f.call('saveReviewSettings', { ...settings, limit: 4 })
  f.append('chat', '足迹弹窗额度')
  const started = Promise.withResolvers()
  f.model.reply = () => { started.resolve(); return new Promise(() => {}) }
  await f.call('reviewNow'); await started.promise
  await assert.rejects(f.call('restoreKnowledge', { confirm: true }), /正在执行/)
  await f.call('cancelReview'); await f.wait()
  assert.match((await f.snap()).runtime.runs[0].message, /已取消/)
  f.model.reply = () => { f.append('chat', '足迹弹窗补充', 2); return [fact] }
  assert.match((await f.review()).error, /来源已变化/)
  f.model.reply = () => 'bad'
  assert.match((await f.review()).error, /格式异常/)
  assert.equal((await f.snap()).facts.length, 0)
  await f.close()
  const g = await setup(t, f.cwd, f.root)
  g.append('chat', '足迹弹窗额度'); g.append('chat', '足迹弹窗补充', 2)
  await g.review(); assert.equal((await g.snap()).runtime.calls, 4)
  assert.match((await g.review({ full: true, deep: true })).stage, /额度/)
  await g.call('saveReviewSettings', settings); await g.review()
  assert.equal(g.requests.length, 1); assert.equal((await g.snap()).facts.length, 1)
})

test('深度核对只比较同类候选且冻结矛盾；拒绝虚假引用、助手偏好和敏感内容', async t => {
  const f = await setup(t)
  await f.migrate(); await f.call('saveReviewSettings', settings)
  f.append('one', '足迹弹窗每周一次，或每天一次。以后默认缩写。', 1, f.cwd, true)
  f.model.reply = ({ mode }) => mode === 'compare' ? [{ op: 'conflict', evidence: ['r1','r2'] }] : [fact,
    { ...fact, key: 'footprint.frequency', text: '足迹弹窗每天一次。' },
    { ...fact, key: 'fake', evidence: ['r99'] }, { ...fact, key: 'credential', text: 'password: value' },
    { ...fact, key: 'user', category: 'preference', text: '以后默认缩写。' }]
  await f.review(); assert.equal((await f.snap()).runtime.runs[0].rejected, 3)
  await f.review({ deep: true }); await f.review({ deep: true })
  assert.deepEqual(f.requests.map(p => p.mode), ['extract','compare'])
  assert.deepEqual((await f.snap()).facts.map(x => x.status), ['conflict','conflict'])
  assert.equal(await f.ask(await f.create('new'), 1), '')
})

test('人工案例按受保护候选迁移；项目文件不能替另一个配置同意自动复盘或召回', async t => {
  const f = await setup(t)
  distill(f.cwd, { symptom: '足迹弹窗', rootCause: '开发分支共用额度', confidence: 'verified', evidence: ['test:quota'] })
  await f.migrate(); await f.migrate()
  const { facts } = await f.snap()
  assert.equal(facts.length, 1); assert.equal(facts[0].userEdited, true); assert.equal(facts[0].status, 'candidate')
  await f.close()
  const g = await setup(t, f.cwd)
  await g.call('saveReviewSettings', { ...settings, incremental: true })
  const a = await g.create('unrelated'); g.append('new', '足迹弹窗')
  assert.equal((await g.snap()).migration.needsConsent, true); assert.equal(a.tools.size, 0)
  await assert.rejects(g.call('reviewNow'), /确认/); await g.host.tick(); assert.equal(g.requests.length, 0)
  await g.migrate(); assert.equal(a.tools.size, 6); assert.equal((await g.snap()).facts.length, 1)
  await g.call('rebuildKnowledge', await rebuildArgs(g)); await g.wait()
  assert.equal((await g.snap()).facts.some(x => x.userEdited), false)
  const h = await setup(t, f.cwd)
  await h.migrate()
  assert.equal((await h.snap()).facts.some(x => x.userEdited), false)
})

test('关闭两个日程时不外发；每日按项目轮转，不改当前项目，失败只补一次', async t => {
  const f = await setup(t), b = temporary('other')
  const now = Date.parse('2032-12-15T18:00Z')
  await f.call('setDaily', false); await f.call('saveReviewSettings', settings); await f.migrate()
  f.append('first', '足迹弹窗'); await f.host.tick(now); assert.equal(f.requests.length, 0)
  await f.call('setDaily', true); await f.call('setWorkspace', b)
  await f.call('saveReviewSettings', settings, b); await f.migrate(); f.append('next', '另一个项目', 2, b)
  f.model.reply = p => p.rows[0].text === '足迹弹窗' ? 'bad' : [fact]
  async function drain(n) {
    for (let i = 0; i < 1000; i++) {
      if (f.requests.length >= n && openConfig(f.root).get(f.cwd).deepRetry && (n === 1 || openConfig(f.root).get(b).lastDeepDay)) return
      await tick()
    }
    assert.fail('后台任务未完成')
  }
  await f.host.tick(now); await drain(1); await f.host.tick(now + 60000); await drain(2)
  assert.equal((await f.call('snapshot')).workspace, b)
  assert.equal(listFacts(f.cwd).length, 0); assert.equal(listFacts(b).length, 1)
  await f.host.tick(now + 1799999); assert.equal(f.requests.length, 2)
  await f.host.tick(now + 1800000); await f.call('setWorkspace', f.cwd, b); await f.wait()
  await f.host.tick(now + 3600000); await f.wait(); assert.equal(f.requests.length, 3)
  assert.equal(openConfig(f.root).get().deepRetry, null)
})

test('损坏进度不降级也不重新计费', async t => {
  const f = await setup(t)
  await f.migrate(); await f.call('saveReviewSettings', settings); f.append('x', '足迹')
  const path = join(f.cwd, '.workbench/v2/runtime.json')
  writeFileSync(path, '{')
  assert.equal((await f.snap()).migration.ready, false)
  assert.match((await f.review()).error, /损坏/)
  assert.equal(f.requests.length, 0); assert.equal(readFileSync(path, 'utf8'), '{')
})
