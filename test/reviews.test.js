import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { createWorkbench } from '../index.js'
import { saveBinding, instructions } from '../src/sessions.js'

const settings = { provider: 'test', model: 'review', limit: 10, auto: true, incremental: false }
async function setup(t) {
  const base = realpathSync(tmpdir()), tmp = mkdtempSync(join(base, 'opc-integration-'))
  const cwd = join(tmp, 'work'), root = join(tmp, 'store'), other = join(tmp, 'other')
  mkdirSync(cwd); mkdirSync(other)
  const id = 'session-first', folder = `.workbench/iterations/${id}`
  saveBinding(root, id, { kind: 'iteration', workspace: cwd, folder })
  const calls = []
  const llm = {
    listProviders: () => [{ id: 'offline' }, { id: 'test' }],
    async listModels(provider) { if (provider === 'offline') throw Error('offline'); return [{ id: 'review' }] },
    async *stream(opts) {
      assert.equal(opts.tools, undefined)
      const payload = JSON.parse(opts.messages[0].content[0].text)
      calls.push(payload)
      const evidence = [payload.tasks[0].rows[0].ref]
      const changes = [['knowledge',payload.tasks[0].rows[0].text], ['project','封面服务复用现有队列'], ['iteration','复核异步任务的消费者配置'], ['knowledge','无依据的结论']]
        .map(([type, text]) => ({ type, text, title: '封面迭代', taskId: id, evidence, certain: true }))
      yield { type: 'text-delta', text: JSON.stringify({ summary: '检查完成', changes }) }
      yield { type: 'usage', usage: { inputTokens: 55, outputTokens: 25 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctx = { on(){}, agents:{ list: () => [] }, effect: fn => fn(), get: name => name === 'llm' ? llm : undefined,
    sessionController: {
      list: () => ({ items: [id,'session-next'].map((sessionId, i) => ({ sessionId, updatedAt: i+1, cwd })) }),
      events: ({ address }) => ({ records: [{ event: { seq: 1, type: 'user/message', data: {
        source: { kind: 'user' }, content: [{ type: 'text', text: address.sessionId === id ? '开发封面能力' : `${id} 继续检查队列` }],
      } } }] }),
    } }
  const host = createWorkbench(ctx, root)
  t.after(async () => {
    await host.close()
    assert.equal(realpathSync(tmp), tmp); assert.ok(tmp.startsWith(join(base, 'opc-integration-')))
    rmSync(tmp, { recursive: true })
  })
  const call = (method, args, workspace = cwd) => host.invoke({ method, args, workspace })
  await call('setWorkspace', cwd, '')
  async function wait() {
    for (let n = 0; n < 500; n++) {
      const s = await call('reviewStatus')
      if (!s.running) return s
      await yieldTurn()
    }
    assert.fail('复盘未结束')
  }
  return { call, host, calls, cwd, other, wait, llm, id, ctx, record: () => JSON.parse(readFileSync(join(root, 'config.json'))).spaces[cwd] }
}

test('新复盘只自动应用有依据的建议，旧版关闭自动应用也不产生待确认，支持整次回滚', async t => {
  const { call, calls, cwd, wait, id } = await setup(t)
  assert.deepEqual((await call('models')).models, [{ provider:'test', model:'review' }])
  await assert.rejects(call('saveReviewSettings', { ...settings, model: 'unknown' }), /模型/)
  await assert.rejects(call('saveReviewSettings', { ...settings, limit: 0 }), /上限/)
  await assert.rejects(call('saveReviewSettings', { ...settings, limit: 301 }), /上限/)
  const expectedSettings = (await call('snapshot')).evolution.settings
  await call('saveReviewSettings', { ...settings, auto: false })
  await assert.rejects(call('reviewNow', { expectedSettings }), /策略/)
  await assert.rejects(call('setDaily', { enabled: true, expectedSettings }), /策略/)
  await assert.rejects(call('saveReviewSettings', { ...settings, expectedDaily: false }), /策略/)
  await call('consolidateNow'); assert.equal(calls.length, 0)
  await call('reviewNow'); assert.equal((await wait()).error, '')
  const { tasks, library, evolution } = await call('snapshot')
  assert.equal(tasks[0].sessionIds.length, 2); assert.ok(tasks[0].folder.includes(id))
  const report = evolution.history[0]
  assert.deepEqual(report.taskIds, [id]); assert.equal(report.sessionCount, 2)
  assert.equal(library.find(c => c.type === 'case').domain, '迭代开发')
  assert.equal(report.usage.inputTokens, 55); assert.equal(report.rejected, 2)
  assert.deepEqual(report.changes.map(c => [c.type,c.status]), [['knowledge','applied'],['iteration','applied']])
  const prompt = () => instructions({ kind: 'iteration', folder: tasks[0].folder, workspace: cwd, connectors: {} })
  assert.match(prompt(), /异步任务变更须核对/)
  assert.equal((await call('getAgentsMd')).text, '')
  await call('feedback', { id: library.find(c => c.type === 'case').id, action: 'valid' })
  await call('reviewNow'); assert.match((await wait()).stage, /未调用模型/); assert.equal(calls.length, 1)
  await call('reviewNow', { deep: true }); assert.equal((await wait()).error, '')
  assert.equal(calls.length, 2); assert.match(calls[1].library[0].feedback, /"valid":1/)
  assert.deepEqual((await call('snapshot')).evolution.history[0].changes, [])
  await call('reviewAction', { reviewId: report.id, action: 'rollback' })
  assert.doesNotMatch(prompt(), /异步任务变更须核对/)
  assert.equal((await call('getAgentsMd')).text, ''); assert.equal((await call('snapshot')).library.length, 0)
  await call('saveReviewSettings', { ...settings, limit: 300 })
  assert.equal((await call('snapshot')).evolution.settings.limit, 300)
})

test('每日只整理一次，设置模型后自动增量和深度分别去重', async t => {
  const { call, host, calls, wait } = await setup(t)
  const now = Date.parse('2032-12-15T18:00Z')
  await host.tick(now); assert.equal(calls.length, 0)
  await call('saveReviewSettings', { ...settings, incremental: true })
  await host.tick(now + 60000); assert.equal((await wait()).error, '')
  assert.equal(calls[0].deep, false)
  await host.tick(now + 86400000); assert.equal((await wait()).error, '')
  assert.equal(calls[1].deep, true)
  await host.tick(now + 86500000); await wait(); assert.equal(calls.length, 2)
})

test('取消、切换项目、排队写请求不跨项目且不保存取消结果', async t => {
  const { call, llm, wait, cwd, other } = await setup(t)
  await call('saveReviewSettings', settings)
  const started = Promise.withResolvers()
  llm.stream = async function*({ signal }) {
    started.resolve()
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    signal.throwIfAborted()
  }
  await call('reviewNow'); await started.promise
  await assert.rejects(call('reviewNow'), /正在执行/)
  await call('cancelReview'); assert.match((await wait()).stage, /已取消/)
  assert.equal((await call('snapshot')).evolution.history.length, 0)
  const switchTo = call('setWorkspace', other)
  await assert.rejects(call('setDaily', false), /工作空间已切换/); await switchTo
  const snap = await call('snapshot')
  assert.equal(snap.daily, true); assert.equal(snap.evolution.settings.model, '')
  await call('setWorkspace', cwd, other)
  assert.equal((await call('snapshot')).evolution.settings.model, 'review')
})

test('模型流忽略取消也能及时卸载；迟到结果不写入且保留已计费次数', {timeout: 2500}, async t => {
  const { call, llm, cwd, host } = await setup(t)
  await call('saveReviewSettings', settings)
  const started = Promise.withResolvers(), stalled = Promise.withResolvers()
  const real = llm.stream
  llm.stream = async function* (request) { started.resolve(); await stalled.promise; yield* real(request) }
  await call('reviewNow'); await started.promise
  try {
    const result = await Promise.race([host.close().then(() => 'closed'), new Promise(r => setTimeout(() => r('timeout'), 500))])
    assert.equal(result, 'closed')
  } finally { stalled.resolve() }
  await yieldTurn()
  const state = JSON.parse(readFileSync(join(cwd, '.workbench/evolution/engine-state.json')))
  assert.equal(state.calls, 1); assert.deepEqual(state.marks, {})
  assert.throws(() => readFileSync(join(cwd, '.workbench/evolution/memory.json')), { code: 'ENOENT' })
})

test('每日深度失败不计成功，半小时后只补一次且不重复本地整理', async t => {
  const { call, host, llm, record, wait } = await setup(t)
  await call('saveReviewSettings', settings)
  const now = Date.parse('2032-12-15T18:00Z')
  let attempts = 0
  llm.stream = async function* () { attempts++; throw Error('offline') }
  await host.tick(now); assert.ok((await wait()).error)
  const stamp = record().lastEvolution.at
  assert.equal(record().lastDeepDay, undefined)
  await host.tick(now + 60000); assert.equal(attempts, 1)
  await host.tick(now + 1800000); await wait()
  await host.tick(now + 3600000); await wait()
  assert.equal(attempts, 2); assert.equal(record().lastEvolution.at, stamp)
  assert.equal(record().lastDeepDay, undefined)
})

test('补跑成功才写深度成功日；主动取消不补跑', async t => {
  const { call, host, llm, record, wait, calls, cwd, id } = await setup(t)
  await call('saveReviewSettings', settings)
  const now = Date.parse('2032-12-15T18:00Z'), original = llm.stream
  llm.stream = async function* () { throw Error('offline') }
  await host.tick(now); await wait()
  llm.stream = original
  await host.tick(now + 1800000); await wait(); await yieldTurn()
  assert.equal(record().lastDeepDay, '2032-12-16')
  assert.equal(calls.length, 1)
  await host.tick(now + 3600000); assert.equal(calls.length, 1)
  // Unchanged tasks correctly skip the provider, so give tomorrow a new archive.
  const dir = join(cwd, '.workbench/iterations', id)
  mkdirSync(dir); writeFileSync(join(dir, 'close.md'), '已完成新增测试')
  const started = Promise.withResolvers()
  llm.stream = async function* () { started.resolve(); await new Promise(() => {}) }
  await host.tick(now + 86400000); await started.promise
  await call('cancelReview'); await wait()
  assert.equal(record().deepRetry, null)
  assert.equal(record().lastDeepDay, '2032-12-16')
})

test('模型响应前若有新会话内容或归档被修改，不使用过时证据自动生效', async t => {
  const { call, ctx, llm, id, cwd, wait } = await setup(t)
  await call('saveReviewSettings', settings)
  const original = llm.stream, list = ctx.sessionController.list
  llm.stream = async function* (request) {
    yield* original(request)
    ctx.sessionController.list = () => ({items: list().items.map(row => ({...row, updatedAt: 99}))})
  }
  await call('reviewNow'); assert.match((await wait()).error, /会话已变化/)
  ctx.sessionController.list = list
  llm.stream = async function* (request) {
    yield* original(request)
    ctx.sessionController.list = () => ({ items: [...list().items, { cwd, sessionId: 'new-correction', parentSessionId: id, updatedAt: 3 }] })
  }
  await call('reviewNow'); assert.match((await wait()).error, /会话已变化/)
  ctx.sessionController.list = list
  const dir = join(cwd, '.workbench/iterations', id)
  mkdirSync(dir)
  llm.stream = async function* (request) { yield* original(request); writeFileSync(join(dir, 'close.md'), '结论已修正') }
  await call('reviewNow'); assert.match((await wait()).error, /归档已变化/)
  assert.equal((await call('snapshot')).evolution.history.length, 0)
})
