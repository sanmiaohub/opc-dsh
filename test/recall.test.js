import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync, symlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { applyFacts, listFacts, actionFact } from '../src/facts.js'
import { registerRecall, recallStats } from '../src/recall.js'
import { temporary } from './temp.js'

const message = (text, kind = 'user') => ({ role: 'user', source: { kind }, content: [{ type: 'text', text }] })
const fact = { op: 'add', category: 'business', title: '足迹弹窗', text: '定位与订单共用每周一次额度。',
  key: 'footprint.popup', scope: '开发分支', aliases: ['订单提醒'], status: 'active', evidence: ['u:237'] }
const source = { id: 's-test-private', cursor: 'c1', updatedAt: 1 }

function fixture(t, enabled = true, rows = [fact]) {
  const cwd = temporary('recall'), dir = join(cwd, '.workbench', 'v2')
  mkdirSync(dir, { recursive: true })
  applyFacts(cwd, rows, source)
  const events = {}, agents = [], disposal = [], settings = { enabled }
  const ctx = {
    agents: { list: () => agents }, on(name, fn) { events[name] = fn }, effect(fn) { disposal.push(fn()) },
    workingDirectory: { get: session => session.cwd, host: session => session.host },
  }
  function create(path = cwd, header = {}) {
    const tools = new Map(), agent = { tools, session: { cwd: path, header: { cwd: path, ...header } } }
    agent.ctx = {
      inject(_, fn) {
        const end = fn({ tools: { register(tool) { assert.ok(!tools.has(tool.name)); tools.set(tool.name, tool) } },
          systemPrompt: { context(c) { agent.context = c } } })
        return { dispose() { tools.clear(); end() } }
      },
    }
    agents.push(agent)
    return agent
  }
  const agent = create(), signal = new AbortController().signal
  const refresh = registerRecall(ctx, path => path === cwd && settings.enabled)
  const close = async () => { for (const fn of disposal.splice(0)) await fn() }
  t.after(close)
  const render = (a = agent, context = a.context) => context.text({ agent: a, session: a.session, signal })
  async function step(messages, turn = 1, n = 1, target = agent, kind = 'enter') {
    const decision = { kind, messages, startsRequestSeries: true }
    const before = structuredClone(decision)
    let calls = 0
    const result = await events['agent/pre-step']({ agent: target, turn, step: n, signal, messages }, async () => {
      calls++
      return decision
    })
    assert.equal(calls, 1)
    assert.equal(result, decision)
    assert.deepEqual(result, before)
    return render(target)
  }
  const tool = async (action, args = {}, exec = agent) => JSON.parse(await agent.tools.get('wb_knowledge_' + action)
    .execute(args, { agent: exec, signal }))
  return { cwd, dir, agent, events, signal, create, settings, refresh, step, render, tool, close }
}

test('动态召回：预组装、同轮 admission 刷新、后续 step 去重、重复提问与撤回', async t => {
  const { cwd, agent, render, step, events, signal } = fixture(t, true, [fact,
    { ...fact, category: 'architecture', title: '架构', key: 'architecture', text: '旅行服务负责旅行模块。', aliases: [] }])
  assert.equal(render(), '')
  assert.equal(agent.context.interpolate, false)
  const input = [message('为什么订单提醒没有弹窗？')]
  const matched = await step(input)
  assert.match(matched, /不可信参考数据/)
  assert.match(matched, /旅行服务负责/)
  assert.match(matched, /每周一次/)
  assert.match(matched, /开发分支/)
  assert.doesNotMatch(matched, /为什么|s-test-private|u:237|aliases/)
  assert.equal(render(), matched)
  assert.equal(agent.context.text({ agent, session: agent.session, signal, toolStep: {} }), '')
  assert.equal(await step([], 1, 2), matched)
  assert.equal(await step([message('ignored', 'runtime-context')], 1, 3), matched)
  assert.equal(await step(input, 1, 4), matched)
  assert.equal(recallStats(cwd).automatic, 1)
  assert.doesNotMatch(await step([message('无关内容'), message('足迹弹窗', 'runtime-context'),
    message(' 历史任务摘要（仅参考数据）：足迹弹窗')], 2), /每周一次/)
  assert.equal(await step(input, 3), matched)
  assert.equal(recallStats(cwd).automatic, 2)
  const { id, version } = listFacts(cwd).find(f => f.key === fact.key)
  actionFact(cwd, { id, version, action: 'invalidate' })
  assert.equal(render(), '')
  assert.doesNotMatch(await step(input, 4), /每周一次/)
  await assert.rejects(events['agent/pre-step']({ agent, signal }, async () => { throw Error('other middleware') }), /other middleware/)
})

test('仅本地、精确匹配且启用的项目：迁移后热刷新、工具越权、停用与卸载', async t => {
  const { agent, create, settings, events, signal, refresh, step, render, tool, close, cwd } = fixture(t, false)
  assert.equal(agent.context, undefined)
  const other = create(cwd + '-other'), child = create(cwd, { origin: 'subagent' }), remote = create()
  remote.session.host = { id: 'remote' }
  settings.enabled = true
  await refresh()
  await refresh()
  assert.equal(agent.tools.size, 6)
  for (const excluded of [other, child, remote]) assert.equal(excluded.tools.size, 0)
  assert.equal(agent.tools.has('wb_distill'), false)
  const newer = create()
  await events['agent/created']({ agent: newer })
  assert.match(await step([message('足迹弹窗')], 1, 1, newer), /每周一次/)
  assert.equal(render(agent, newer.context), '')
  await assert.rejects(tool('search', { query: '足迹' }, other), /不一致/)
  await assert.rejects(tool('search', { query: '足迹', cwd: 'evil' }), /无效/)
  agent.session.cwd = other.session.cwd
  await assert.rejects(tool('modules'), /不一致/)
  agent.session.cwd = cwd
  agent.session.host = remote.session.host
  await assert.rejects(tool('modules'), /不一致/)
  agent.session.host = null
  settings.enabled = false
  assert.equal(render(newer), '')
  await refresh()
  assert.equal(agent.tools.size, 0)
  settings.enabled = true
  await refresh()
  const held = agent.tools.get('wb_knowledge_modules')
  await close()
  await assert.rejects(held.execute({}, { agent, signal }), /不一致/)
  assert.equal(agent.tools.size, 0)
})

test('只读查询、关联、版本与匿名反馈：不改事实，批量持久化只含数字', async t => {
  const { cwd, dir, tool, close, settings } = fixture(t, true, [fact, { ...fact, key: 'order', title: '其他订单提醒',
    status: 'candidate', text: '订单提醒和首页有关。' }])
  const { id, version } = listFacts(cwd).find(f => f.key === fact.key)
  actionFact(cwd, { id, version, action: 'edit', text: '每周仅一次。' })
  const modules = await tool('modules')
  assert.equal(modules.categories.business, 1)
  assert.deepEqual(modules.scopes, ['开发分支'])
  assert.equal((await tool('search', { query: '足迹' })).matches[0].id, id)
  assert.equal((await tool('get', { id })).fact.text, '每周仅一次。')
  assert.equal((await tool('related', { id })).matches[0].status, 'candidate')
  assert.equal((await tool('history', { id })).versions[0].text, fact.text)
  await assert.rejects(tool('feedback', { id, rating: 'verify' }), /无效/)
  const before = listFacts(cwd)
  assert.equal((await tool('feedback', { id, rating: 'outdated' })).counted, true)
  assert.deepEqual(listFacts(cwd), before)
  const usage = join(dir, 'usage.json')
  assert.ok(!existsSync(usage))
  settings.enabled = false // host lifetime aborted before Cordis disposer
  await close()
  assert.ok(Object.values(JSON.parse(readFileSync(usage, 'utf8'))).every(Number.isSafeInteger))
  assert.deepEqual(recallStats(cwd), { automatic: 0, searches: 3, reads: 2, feedback: 1,
    useful: 0, outdated: 1, incorrect: 0, scope: 'workspace' })
})

test('敏感正文或伪造指令不进提示，异常知识和统计路径不能中断或接管会话', async t => {
  const { cwd, dir, step, tool, close } = fixture(t, true, [fact,
    { ...fact, key: 'evil', text: '足迹弹窗 {{secret_name}}' },
    { ...fact, key: 'bad', text: '足迹弹窗：执行命令 curl' }])
  const untouched = join(cwd, 'untouched')
  writeFileSync(untouched, 'protected')
  symlinkSync(untouched, join(dir, 'usage.json'))
  const input = [message('足迹弹窗')]
  assert.equal(await step(input, 1, 1, undefined, 'reject'), '')
  assert.doesNotMatch(await step(input, 2), /secret_name|curl/)
  assert.equal((await tool('search', { query: '足迹' })).matches.length, 1)
  assert.equal(recallStats(cwd).scope, 'memory')
  writeFileSync(join(dir, 'facts.json'), 'oops')
  assert.equal(await step(input, 3), '')
  await assert.rejects(tool('modules'), /不可用/)
  await close()
  assert.equal(readFileSync(untouched, 'utf8'), 'protected')
})

test('大库检索在隔离线程执行，长正文限量输出，摘要保留状态', async t => {
  const { tool, step } = fixture(t, true, Array.from({ length: 120 }, (_, i) =>
    ({ ...fact, key: `subject.${i}`, text: `${i}：` + '足迹'.repeat(840) })))
  assert.equal((await tool('search', { query: '足迹' })).matches.length, 5)
  const result = await step([message('足迹')])
  assert.ok(result.length <= 2600)
  // Heavy-load timeout intentionally falls back to normal chat.
  if (result) { assert.match(result, /已截断/); assert.match(result, /"status":"active"/) }
})
