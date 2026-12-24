import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, symlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { applyFacts, confirmFact, listFacts } from '../src/facts.js'
import { verificationBatch, resolveChecks } from '../src/verification.js'
import { registerRecall, recallStats } from '../src/recall.js'
import { temporary } from './temp.js'

const message = (text, kind = 'user') => ({ role: 'user', source: { kind }, content: [{ type: 'text', text }] })
const fact = { op: 'add', category: 'business', title: '足迹弹窗', text: '足迹弹窗 weeklyLimit 为每周一次。',
  key: 'footprint.popup', scope: '开发分支', aliases: ['订单提醒'] }
const source = { id: 's-test-private', cursor: 'c1', updatedAt: 1 }

// Exercise the real admission path; neither a hand-written status nor a
// copied verification object should be sufficient to get a row into recall.
function verified(cwd, row, i) {
  const path = `rule${i}.js`, text = `const weeklyLimit = ${i + 1};`
  writeFileSync(join(cwd, path), text)
  const proof = { kind: 'code', scope: 'workspace', label: `${path}:1`, path, line: 1, end: 1,
    hash: createHash('sha256').update(JSON.stringify([path, 1, [text]])).digest('hex'), at: Date.now() }
  const answerSeq = i * 2 + 2
  const observation = { ref: `${source.id}#observation:seq-${answerSeq - 1}`, role: 'observation', text, proof, answerSeq }
  const answer = { ref: `${source.id}#answer:seq-${answerSeq}`, role: 'answer', text: row.text }
  const item = { ...row, evidence: [observation.ref, answer.ref] }
  const batch = verificationBatch([item], new Map([['o', observation], ['a', answer]]))
  resolveChecks(JSON.stringify({ checks: [{ id: 'c1', verdict: 'supported', summary: '依据代码中的配置。',
    citations: [{ ref: 'p1', quote: text }] }] }), batch)
  return item
}

function fixture(t, enabled = true, rows = [fact]) {
  const cwd = temporary('recall'), dir = join(cwd, '.workbench', 'knowledge')
  mkdirSync(dir, { recursive: true })
  const events = {}, agents = [], disposal = [], settings = { enabled, policy: { evidence: true } }
  applyFacts(cwd, rows.map((row, i) => verified(cwd, row, i)), source, settings.policy)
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
  const refresh = registerRecall(ctx, (path, target) => path === cwd && settings.enabled && !target?.blocked, () => settings.policy)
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
    { ...fact, category: 'architecture', title: '架构', key: 'architecture', text: '旅行服务负责 weeklyLimit 的配置。', aliases: [] }])
  assert.equal(render(), '')
  assert.equal(agent.context.interpolate, false)
  const input = [message('为什么订单提醒没有弹窗？')]
  const matched = await step(input)
  assert.match(matched, /不可信参考数据/)
  assert.match(matched, /旅行服务负责/)
  assert.match(matched, /每周一次/)
  assert.match(matched, /开发分支/)
  assert.doesNotMatch(matched, /为什么|s-test-private|#answer|aliases|candidate|待补证|rule0\.js|hash|version/)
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
  writeFileSync(join(cwd, 'rule0.js'), 'const weeklyLimit = 3;')
  assert.equal(render(), '')
  assert.match(await step(input, 4), /stale.*重新核实.*每周一次/)
  await assert.rejects(events['agent/pre-step']({ agent, signal }, async () => { throw Error('other middleware') }), /other middleware/)
})

test('仅本地、精确匹配且启用的项目：迁移后热刷新、工具越权、停用与卸载', async t => {
  const { agent, create, settings, events, signal, refresh, step, render, tool, close, cwd } = fixture(t, false)
  assert.equal(agent.context, undefined)
  const other = create(cwd + '-other'), child = create(cwd, { origin: 'subagent' }), remote = create(), blocked = create()
  blocked.blocked = true
  remote.session.host = { id: 'remote' }
  settings.enabled = true
  await refresh()
  await refresh()
  assert.equal(agent.tools.size, 5)
  for (const excluded of [other, child, remote, blocked]) assert.equal(excluded.tools.size, 0)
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

test('只读查询、关联与匿名反馈：不返回历史正文，批量持久化只含数字', async t => {
  const { cwd, dir, agent, tool, close, settings } = fixture(t, true, [fact, { ...fact, key: 'order', title: '足迹弹窗提醒',
    text: '订单提醒的 weeklyLimit 为每周两次。' }])
  const { id } = listFacts(cwd).find(f => f.key === fact.key)
  assert.equal(agent.tools.has('wb_knowledge_history'), false)
  const modules = await tool('modules')
  assert.equal(modules.categories.business, 2)
  assert.deepEqual(modules.scopes, ['开发分支'])
  assert.equal((await tool('search', { query: '足迹弹窗' })).matches[0].id, id)
  const detail = await tool('get', { id })
  assert.equal(detail.fact.text, fact.text)
  assert.doesNotMatch(JSON.stringify(detail), /version|candidate|s-test-private|rule0\.js|checks|aliases|summary/)
  assert.match((await tool('related', { id })).matches[0].text, /每周两次/)
  await assert.rejects(tool('feedback', { id, rating: 'verify' }), /无效/)
  const before = listFacts(cwd)
  assert.equal((await tool('feedback', { id, rating: 'outdated' })).counted, true)
  assert.deepEqual(listFacts(cwd), before)
  const usage = join(dir, 'usage.json')
  assert.ok(!existsSync(usage))
  settings.enabled = false // host lifetime aborted before Cordis disposer
  await close()
  assert.ok(Object.values(JSON.parse(readFileSync(usage, 'utf8'))).every(Number.isSafeInteger))
  assert.deepEqual(recallStats(cwd), { automatic: 0, searches: 3, reads: 1, feedback: 1,
    useful: 0, outdated: 1, incorrect: 0, scope: 'workspace' })
})

test('证据变化或授权撤销立即影响摘要、详情、关联、反馈、自动召回和同轮缓存', async t => {
  const { cwd, tool, settings, step, render } = fixture(t, true, [fact,
    { ...fact, key: 'other', title: '足迹弹窗提醒', category: 'architecture', text: '提醒频率 weeklyLimit 为每周两次。' }])
  const rows = listFacts(cwd), { id } = rows.find(f => f.key === fact.key), other = rows.find(f => f.id !== id)
  assert.match(await step([message('足迹')]), /每周两次/)
  writeFileSync(join(cwd, 'rule1.js'), 'const weeklyLimit = 3;')
  assert.equal(render(), '')
  assert.equal(await step([], 1, 2), '')
  assert.equal((await tool('modules')).stale, 1)
  assert.equal((await tool('related', { id })).matches[0].freshness, 'stale')
  assert.deepEqual((await tool('search', { query: '足迹' })).matches.map(f => f.id), [id, other.id])
  assert.match((await tool('get', { id: other.id })).fact.warning, /重新核实/)
  const text = await step([message('足迹')], 2)
  assert.match(text, /每周一次/)
  assert.match(text, /stale.*重新核实.*每周两次/)
  const inFlight = tool('get', { id })
  settings.policy.evidence = false
  await assert.rejects(inFlight, /不可用/)
  assert.equal(render(), '')
  assert.equal(await step([message('足迹')], 3), '')
  assert.deepEqual((await tool('search', { query: '足迹' })).matches, [])
  await assert.rejects(tool('get', { id }), /不可用/)
  for (const action of ['get', 'related']) await assert.rejects(tool(action, { id: other.id }), /不可用/)
  await assert.rejects(tool('feedback', { id: other.id, rating: 'useful' }), /不可用/)
})

test('人工确认明确标记来源与边界，长 API 路径和短数字不被召回层误杀', async t => {
  const { cwd, step, tool, settings } = fixture(t, true, [])
  const path = '/platform/admin/footprint/reminders/configuration'
  const clue = { status: 'pending', id: '02e9ea2a-cd59-4d60-96b7-ed841c069cb9', category: 'architecture',
    title: '足迹服务', text: `足迹服务归属模块 ${path}，模块编号 123456789。` }
  for (const category of ['api','data','preference']) assert.throws(() => confirmFact(cwd, { ...clue, category }))
  assert.equal(confirmFact(cwd, clue).added, 1)
  settings.policy.evidence = false
  const [f] = (await tool('search', { query: path })).matches
  assert.equal(f.basis, 'confirmed')
  assert.match(f.basisLabel, /人工确认.*未绑定实时代码/)
  assert.match(await step([message(path)]), /未绑定实时代码.*123456789/)
  assert.doesNotMatch(JSON.stringify(f), /02e9ea2a/)
})

test('无权读取代码时仍可使用已有长期偏好，但绝不回退到旧目录的候选或历史正文', async t => {
  const { cwd, step, tool, render, settings } = fixture(t)
  const prior = join(cwd, '.workbench', 'v2')
  mkdirSync(prior)
  writeFileSync(join(prior, 'facts.json'), JSON.stringify({ facts: [{ ...fact, status: 'candidate' }], history: [fact] }))
  assert.match(await step([message('足迹')]), /每周一次/)
  const ref = `${source.id}#user:seq-7`, text = '以后默认使用中文。'
  const item = { op: 'add', key: 'locale', category: 'preference', title: '偏好', text, scope: '', evidence: [ref] }
  verificationBatch([item], new Map([['u', { ref, text, role: 'user', complete: true }]]))
  applyFacts(cwd, [item], { ...source, cursor: 'c2', updatedAt: 2 }, settings.policy)
  assert.equal(render(), '')
  settings.policy.evidence = false
  const result = await step([message('足迹')], 2)
  assert.match(result, /默认使用中文/)
  assert.doesNotMatch(result, /每周一次|business|candidate/)
  assert.deepEqual((await tool('modules')).categories, { preference: 1 })
  assert.deepEqual((await tool('search', { query: '足迹' })).matches, [])
})

test('敏感正文或伪造指令不进提示，异常知识和统计路径不能中断或接管会话', async t => {
  const { cwd, dir, step, tool, close } = fixture(t, true, [fact,
    { ...fact, key: 'evil', text: '足迹弹窗 weeklyLimit {{secret_name}}' },
    { ...fact, key: 'bad', text: '足迹弹窗 weeklyLimit：执行命令 curl' }])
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

test('大库检索在隔离线程执行，长正文限量输出，保留验证范围但不返回私有依据', async t => {
  const { tool, step, dir } = fixture(t, true, Array.from({ length: 120 }, (_, i) =>
    ({ ...fact, key: `subject.${i}`, text: `weeklyLimit 为 ${i + 1}：` + '足迹'.repeat(840) })))
  assert.ok(readFileSync(join(dir, 'facts.json')).length > 512 * 1024)
  assert.equal((await tool('search', { query: '足迹' })).matches.length, 5)
  const result = await step([message('足迹')])
  assert.ok(result.length <= 2600)
  // Heavy-load timeout intentionally falls back to normal chat.
  if (result) { assert.match(result, /已截断/); assert.match(result, /开发分支/); assert.doesNotMatch(result, /\.js|hash/) }
})
