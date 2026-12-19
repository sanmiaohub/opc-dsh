import test from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { abortable, clean, streamReview } from '../src/engine.js'

const settings = { provider: 'mock', model: 'fake' }
const stop = { type: 'finish', reason: { kind: 'stop' } }
const delta = text => ({ type: 'text-delta', text })
const block = text => ({ type: 'block-end', block: { type: 'text', text } })
function run(chunks, usage = {}) {
  return streamReview({ async *stream() { yield* chunks } }, settings, {}, new AbortController().signal, usage, '核对原文')
}

test('提炼和验证共用整行过滤：敏感行、超长行和密钥块不被截取为正文', () => {
  const input = ['核对范围', 'password: sample', '凭证 a@b.example', '令牌：不可复制',
    'select name from users', 'https://example.invalid/', 'x'.repeat(3000), '每次先给出结论']
  assert.equal(clean(input.join('\r\n')), '核对范围 每次先给出结论')
  assert.equal(clean('正常文字\n-----BEGIN EXAMPLE-----\n正文'), '')
  assert.equal(clean('甲\u202e乙\u0000丙'), '甲 乙 丙')
  assert.equal(clean({}), '')
  assert.equal(clean('需要核对', 2), '需要')
})

test('原生请求不授予工具，保留验证指令；忽略推理、避免重复计算全文并统计用量', async () => {
  let request
  const usage = {}, payload = { observations: [{ ref: 'p1', text: 'const quota = 2;' }] }
  const llm = { async *stream(req) {
    request = req
    yield { type: 'reasoning-delta', text: '不应包含在正文中' }
    yield delta('{"checks":'); yield delta('[]}'); yield block('{"checks":[]}')
    yield { type: 'usage', usage: { inputTokens: 65, outputTokens: 20 } }
    yield stop
  } }
  assert.equal(await streamReview(llm, settings, payload, new AbortController().signal, usage, '核对原文'), '{"checks":[]}')
  assert.equal(request.tools, undefined)
  assert.equal(request.system, '核对原文')
  assert.equal(request.provider, settings.provider)
  assert.equal(request.model, settings.model)
  assert.ok(request.signal instanceof AbortSignal)
  assert.deepEqual(request.messages, [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(payload) }] }])
  assert.deepEqual(usage, { inputTokens: 65, outputTokens: 20 })
})

test('仅有完整文本块也能读取空结果，异常用量不能污染计数', async () => {
  const usage = {}
  assert.equal(await run([block('[]'), { type: 'usage', usage: { inputTokens: -1, outputTokens: '12' } }, stop], usage), '[]')
  assert.deepEqual(usage, { inputTokens: 0, outputTokens: 0 })
})

test('截断、缺少正常结束、越界响应和工具请求均不能作为验证结果', async () => {
  for (const chunks of [[delta('[]')], [delta('[]'), { type: 'finish', reason: { kind: 'length' } }],
    [delta('x'.repeat(48001)), stop], [{ type: 'tool-call-delta' }, stop], [{ type: 'block-end', block: { type: 'tool-call' } }, stop]]) {
    await assert.rejects(run(chunks), /模型/)
  }
})

test('取消时及时释放挂起流，即使提供方的 next 和 return 均未返回', async () => {
  const ac = new AbortController(), pending = new Promise(() => {})
  let returned = 0, started = 0
  const llm = { stream() {
    started++
    return { [Symbol.asyncIterator]() { return this }, next() { return pending }, return() { returned++; return pending } }
  } }
  const result = streamReview(llm, settings, {}, ac.signal, {}, '提炼')
  ac.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(returned, 1)
  await assert.rejects(streamReview(llm, settings, {}, ac.signal, {}, '提炼'), { name: 'AbortError' })
  assert.equal(started, 1)
})

test('取消监听不会在批次间累积，调用异常也清理', async () => {
  const { signal } = new AbortController()
  for (let i = 0; i < 30; i++) assert.equal(await abortable(Promise.resolve(i), signal), i)
  await assert.rejects(abortable(Promise.reject(Error('失败')), signal), /失败/)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})
