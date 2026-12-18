import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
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
  return { host, call, snap, create, ask, append, close, migrate, wait, review, root, cwd, model, requests }
}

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
