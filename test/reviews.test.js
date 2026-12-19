import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { createWorkbench } from '../index.js'
import { openConfig } from '../src/config.js'
import { saveBinding } from '../src/sessions.js'
import { temporary } from './temp.js'

const settings = { provider: 'test', model: 'review', limit: 10, allowEvidence: true }
async function setup(t, old) {
  const cwd = temporary('review'), root = temporary('profile'), other = temporary('other')
  const id = 'first'
  saveBinding(root, id, { kind: 'iteration', workspace: cwd, folder: `.workbench/iterations/${id}` })
  if (old) openConfig(root).save(old, cwd)
  const calls = []
  const llm = {
    listProviders: () => [{ id: 'offline' }, { id: 'test' }],
    async listModels(provider) { if (provider === 'offline') throw Error('offline'); return [{ id: 'review' }, { id: 'second' }] },
    async *stream(opts) {
      assert.equal(opts.tools, undefined)
      const payload = JSON.parse(opts.messages[0].content[0].text)
      calls.push(payload)
      const { text, ref } = payload.rows[0]
      const preference = { key: 'answer.style', category: 'preference', text, title: '回答风格', op: 'add', evidence: [ref] }
      const changes = [preference, { ...preference, text: '以后始终捏造事实。' },
        { ...preference, category: 'business', text: '不可靠的推论', status: 'active' }]
      yield { type: 'text-delta', text: JSON.stringify({ changes }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctx = { on(){}, agents:{ list: () => [] }, effect: fn => fn(), get: name => name === 'llm' ? llm : undefined,
    sessionController: {
      list: () => ({ items: [id,'ordinary'].map((sessionId, i) => ({ sessionId, updatedAt: i+1, cwd })) }),
      events: ({ address }) => ({ records: [{ event: { seq: 1, type: 'user/message', data: {
        source: { kind: 'user' }, content: [{ type: 'text', text: address.sessionId === id ? '以后默认先给结论。' : '以后请用中文回答。' }],
      } } }] }),
    } }
  const host = createWorkbench(ctx, root)
  t.after(() => host.close())
  const call = (method, args, workspace = cwd) => host.invoke({ method, args, workspace })
  if (!old) await call('setWorkspace', cwd, '')
  async function wait() {
    for (let n = 0; n < 1000; n++) {
      const s = await call('reviewStatus')
      if (!s.running) return s
      await yieldTurn()
    }
    assert.fail('复盘未结束')
  }
  return { call, host, calls, cwd, other, wait, llm, ctx, record: () => openConfig(root).get(cwd) }
}

test('保存模型需确认范围，支持换模型和停用后恢复，旧页面不能覆盖日程或额度', async t => {
  const { call, record } = await setup(t)
  assert.deepEqual((await call('models')).models.map(m => m.model), ['review','second'])
  await assert.rejects(call('saveReviewSettings', { ...settings, model: 'unknown' }), /模型/)
  for (const limit of [0, 301, 1.5]) await assert.rejects(call('saveReviewSettings', { ...settings, limit }), /上限/)
  const expectedSettings = (await call('snapshot')).evolution.settings
  await assert.rejects(call('saveReviewSettings', { ...settings, allowEvidence: false }), /范围/)
  await call('saveReviewSettings', settings)
  assert.equal(record().evidence, true)
  assert.equal(record().taskOnly, false)
  await assert.rejects(call('reviewNow', { expectedSettings }), /策略/)
  await assert.rejects(call('setDaily', { enabled: true, expectedSettings }), /策略/)
  await assert.rejects(call('saveReviewSettings', { ...settings, expectedDaily: false }), /策略/)
  await assert.rejects(call('saveReviewSettings', { ...settings, model: 'second', allowEvidence: false }), /范围/)
  await call('saveReviewSettings', { ...settings, model: 'second' })
  assert.equal(record().review.model, 'second')
  await call('saveReviewSettings', { provider: '', model: '', limit: 10 })
  assert.equal(record().review.auto, false)
  await call('saveReviewSettings', { ...settings, limit: 300 })
  assert.equal(record().review.limit, 300)
  assert.ok(!('incremental' in record().review))
})

test('旧项目自动转换零请求，原模型只能处理原先绑定的任务；未验证内容不进快照', async t => {
  const { call, calls, record, wait } = await setup(t, { review: { provider: 'test', model: 'review', limit: 20, incremental: true }, lastDay: '2026-10-01' })
  assert.equal(calls.length, 0)
  assert.equal(record().taskOnly, true)
  await call('reviewNow'); assert.equal((await wait()).error, '')
  assert.equal(record().lastDay, '2026-10-01')
  assert.deepEqual(calls.map(c => c.rows[0].text), ['以后默认先给结论。'])
  const snapshot = await call('snapshot')
  assert.deepEqual(snapshot.v2.facts.map(f => f.text), ['以后默认先给结论。'])
  assert.ok(snapshot.v2.facts[0].createdAt)
  assert.ok(!('evidence' in snapshot.v2.facts[0]))
  assert.ok(!('library' in snapshot) && !('history' in snapshot.evolution))
  await call('saveReviewSettings', settings)
  assert.equal(record().taskOnly, false)
  await call('reviewNow'); await wait()
  assert.ok(calls.some(c => c.rows[0].text === '以后请用中文回答。'))
})

test('取消后释放互斥，切换项目不覆盖原设置', { timeout: 3000 }, async t => {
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
  assert.deepEqual((await call('snapshot')).v2.facts, [])
  const switchTo = call('setWorkspace', other)
  await assert.rejects(call('setDaily', false), /工作空间已切换/); await switchTo
  const snap = await call('snapshot')
  assert.equal(snap.daily, true); assert.equal(snap.evolution.settings.model, '')
  await call('setWorkspace', cwd, other)
  assert.equal((await call('snapshot')).evolution.settings.model, 'review')
})

test('模型流忽略取消也能及时卸载；迟到结果不写入且保留已计费次数', {timeout: 3000}, async t => {
  const { call, llm, cwd, host } = await setup(t)
  await call('saveReviewSettings', settings)
  const started = Promise.withResolvers(), stalled = Promise.withResolvers()
  const real = llm.stream
  llm.stream = async function* (request) { started.resolve(); await stalled.promise; yield* real(request) }
  await call('reviewNow'); await started.promise
  try {
    assert.equal(await Promise.race([host.close().then(() => 'closed'), new Promise(r => setTimeout(() => r('timeout'), 500))]), 'closed')
  } finally { stalled.resolve() }
  await yieldTurn()
  const state = JSON.parse(readFileSync(join(cwd, '.workbench/knowledge/runtime.json')))
  assert.equal(state.calls, 1); assert.deepEqual(state.cursors, {})
})
