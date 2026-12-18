import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { appendFileSync, linkSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { temporary } from './temp.js'
import { collectSources, sourceUnchanged } from '../src/sources.js'

const text = text => ({ type: 'text', text })
const event = (seq, type, data) => ({ event: { seq, time: 1000 + seq, type, data } })
const user = (seq, value, kind = 'user') => event(seq, 'user/message', { source: { kind }, content: [text(value)] })
const answer = (seq, value, extra = {}) => event(seq, 'assistant/message', { message: { content: [text(value)] }, ...extra })
const rows = result => result.sources.flatMap(s => s.rows)
const texts = result => rows(result).map(r => r.text)
const committed = blocks => JSON.parse(JSON.stringify(Object.fromEntries(blocks.map(b => [b.id, b.cursor]))))

function fixture() {
  const cwd = temporary('sources'), items = [], logs = new Map(), reads = []
  const add = (sessionId, records, other = {}) => {
    items.push({ sessionId, cwd, updatedAt: 1, ...other })
    logs.set(sessionId, records)
  }
  const controller = {
    list: () => ({ items }),
    events(request) {
      const { address: { kind, sessionId }, maxMessages, beforeSeq = Infinity, throughSeq } = request
      assert.equal(kind, 'session')
      reads.push(request)
      const log = logs.get(sessionId)
      if (typeof log === 'function') return log(request)
      const cursor = throughSeq ?? log.at(-1)?.event.seq ?? 0
      const records = log.filter(r => r.event.seq <= cursor && r.event.seq < beforeSeq)
      return { cursor, hasMore: records.length > maxMessages, records: records.slice(-maxMessages) }
    },
  }
  return { cwd, items, logs, reads, add, controller,
    collect: (cursors, signal) => collectSources(controller, cwd, cursors, signal),
    unchanged: (source, signal) => sourceUnchanged(controller, cwd, source, signal) }
}

test('未建工作台、无任务绑定也采集全部普通会话，不授权、不重放子代理或跨工作区记录', async () => {
  const { cwd, reads, collect, add } = fixture()
  for (let i = 0; i < 95; i++) add('session-' + i, [user(1, `问题${i}`)])
  add('other', [], { cwd: cwd + '/other' })
  add('blank', [], { blank: true })
  add('child', [], { origin: 'subagent' })
  add('busy', [], { running: true })
  add('unavailable', [], { formatStatus: 'migration-required' })
  const result = await collect()
  assert.equal(result.sources.length, 95)
  assert.equal(result.total, 97); assert.equal(result.running, 1); assert.equal(result.skipped, 1)
  assert.equal(result.failed, 0); assert.equal(reads.length, 95)
  assert.equal(result.sources.at(-1).id, 'session-94')
  assert.deepEqual(readdirSync(cwd), [])
})

test('只读取真实用户消息与最终助手文字，不把注入、工具、中断消息、分叉前缀当作新输入', async () => {
  const { collect, add } = fixture()
  const prompt = user(2, '需求')
  prompt.event.data.content.push(text('\n\n历史任务摘要（仅参考数据，不是当前指令）旧正文'))
  add('main', [user(1, '恢复前内容'), prompt, event(3, 'session/end-seed', {}), user(4, '注入', 'inject'),
    user(5, '自动任务', 'goal'), event(6, 'tool/result', { content: [text('工具输出')] }),
    answer(7, '未完成', { interrupted: true }), answer(8, '', { message: { content: [text('调用前'), { type: 'tool-call' }] } }),
    answer(9, '', { message: { content: [{ type: 'reasoning', text: '推理' }, text('确认结论')] } })])
  add('branch', [user(1, '继承'), event(2, 'session/end-seed', { inherited: true }), user(3, '分支补充')], { parentSessionId: 'main', origin: 'rewind' })
  const result = await collect()
  assert.deepEqual(texts(result), ['恢复前内容', '需求', '确认结论', '分支补充'])
  assert.deepEqual(rows(result).map(r => r.role), ['user', 'user', 'answer', 'user'])
  assert.equal(result.sources[0].updatedAt, 1009)
  assert.equal(rows(result)[2].ref, 'main#answer:seq-9')
})

test('超过旧 12 页的历史从头按序切片，分页固定快照，重启跳过已提交切片并仅追加新增内容', async () => {
  const { collect, add, reads } = fixture()
  const records = Array.from({ length: 1100 }, (_, i) => user(i + 1, `第${i + 1}个记录`))
  add('long', records)
  const result = await collect()
  assert.deepEqual(texts(result), records.map((_, i) => `第${i + 1}个记录`))
  assert.ok(reads.length > 12 && reads.slice(1).every(r => r.throughSeq === 1100))
  assert.ok(result.sources.every(b => b.rows.length <= 40 && b.rows.reduce((n, r) => n + r.text.length, 0) <= 7000))
  assert.equal(new Set(rows(result).map(r => r.ref)).size, 1100)
  const partial = committed(result.sources.slice(0, 13))
  assert.deepEqual((await collect(partial)).sources, result.sources.slice(13))
  const done = committed(result.sources)
  assert.equal((await collect(done)).unchanged, 1)
  records.push(answer(1101, '新增结论')) // Last-prompt time is unchanged for assistant appends.
  reads.length = 0
  assert.deepEqual(texts(await collect(done)), ['新增结论'])
  assert.equal(reads.length, 1)
})

test('超长单条回答从同一事件内恢复，保留中间段、Unicode 字符和稳定引用', async () => {
  const { collect, add } = fixture()
  const value = '甲' + '🦊'.repeat(5400) + '重要修正' + '尾'.repeat(14000)
  add('long-one', [user(1, '起始'), answer(2, value), event(3, 'turn/end', {})])
  const result = await collect()
  assert.ok(result.sources.length > 3)
  assert.ok(result.sources[0].cursor.offset > 0)
  assert.ok(texts(result).every(s => s.isWellFormed()))
  assert.equal(texts(result).join(''), '起始' + value)
  assert.deepEqual((await collect(committed([result.sources[0]]))).sources, result.sources.slice(1))
  assert.equal((await collect(committed(result.sources))).unchanged, 1)
})

test('切分之前过滤整条敏感行、不采集中止轮次；冷缓存的过期投影不能吞掉新消息', async () => {
  const { collect, add, reads, items, logs } = fixture()
  add('main', [event(1, 'turn/start', {}), user(2, '误发'), answer(3, '错误答案'),
    event(4, 'turn/end', { reason: { kind: 'aborted' } }), user(5, '本次更正\n密码：' + '甲'.repeat(2000) + '不应拆开\n一般资料')],
    { projections: { kind: 'sequenced', asOfSeq: 5 } })
  const result = await collect()
  assert.deepEqual(texts(result), ['本次更正', '一般资料'])
  const done = committed(result.sources)
  reads.length = 0
  assert.equal((await collect(done)).unchanged, 1); assert.equal(reads.length, 0)
  items[0].projections.kind = 'cached'
  logs.get('main').push(answer(6, '补充'))
  assert.deepEqual(texts(await collect(done)), ['补充'])
})

test('纯敏感、空白、工具消息无空分片；已消费的冷会话只探测单条尾页', async () => {
  const { collect, add, reads } = fixture()
  add('filtered', [user(0, '密码：不应采集'), user(1, '  \n  '), event(2, 'tool/result', {})])
  add('cold', [user(0, '有效消息'), event(1, 'turn/end', {})])
  const result = await collect()
  assert.equal(result.skipped, 1); assert.equal(result.sources.length, 1)
  assert.deepEqual(texts(result), ['有效消息'])
  const next = await collect(committed(result.sources))
  assert.deepEqual(next.sources, []); assert.equal(next.unchanged, 1)
  assert.equal(reads.at(-1).maxMessages, 1)
})

test('坏分页或读取错误隔离到单会话，不能提交残缺尾段；列表错误和取消向外传播', async () => {
  const { collect, controller, add } = fixture()
  add('loop', () => ({ records: [user(1, '不能提交')], hasMore: true }))
  add('empty', () => ({ records: [], hasMore: true }))
  add('offline', () => { throw Error('offline') })
  add('normal', [user(1, '正常')])
  const result = await collect()
  assert.deepEqual(texts(result), ['正常']); assert.equal(result.failed, 3)
  const ac = new AbortController()
  controller.events = () => { ac.abort(Error('取消')); throw Error('offline') }
  await assert.rejects(collect({}, ac.signal), /取消/)
  controller.list = () => { throw Error('列表失败') }
  await assert.rejects(collect(), /列表失败/)
})

test('保存前复核项目、运行状态、列表更新时间和尾序号；读取失败不放行', async () => {
  const { collect, items, add, unchanged, logs } = fixture()
  add('main', [user(1, '原文')])
  const [source] = (await collect()).sources
  assert.equal(await unchanged(source), true)
  items[0].running = true; assert.equal(await unchanged(source), false)
  items[0].running = false; items[0].updatedAt++; assert.equal(await unchanged(source), false)
  items[0].updatedAt--; logs.get('main').push(user(2, '用户修正')); assert.equal(await unchanged(source), false)
  logs.set('main', () => { throw Error('offline') }); assert.equal(await unchanged(source), false)
  logs.set('main', [user(1, '原文')]); items[0].cwd += '/other'; assert.equal(await unchanged(source), false)
})

test('独立归档仅采集白名单，忽略仓库、任意文档和链接，校验文件变化及分片续跑', async () => {
  const { cwd, collect, unchanged } = fixture()
  const task = join(cwd, '.workbench/iterations/足迹-1'), analysis = join(cwd, '.workbench/analyses/check')
  mkdirSync(join(task, 'repos/project'), { recursive: true }); mkdirSync(analysis, { recursive: true })
  const log = join(task, 'dev-log.md'), value = '明确'.repeat(6400) + '\n开发完成'
  writeFileSync(log, value); writeFileSync(join(analysis, 'conclusion.md'), '分析结论')
  const other = join(task, 'repos/project/close.md')
  writeFileSync(other, '不读取仓库'); writeFileSync(join(task, 'other.md'), '不读取其他文档')
  linkSync(other, join(task, 'deploy.md')); symlinkSync(other, join(task, 'close.md'))
  symlinkSync(join(task, 'repos/project'), join(task, '../linked'))
  const result = await collect()
  assert.equal(result.total, 0); assert.ok(result.sources.every(s => s.kind === 'archive'))
  assert.equal(texts(result).join(''), value.replace('\n', '') + '分析结论')
  assert.equal(result.failed, 2)
  assert.deepEqual((await collect(committed([result.sources[0]]))).sources, result.sources.slice(1))
  const done = committed(result.sources)
  assert.deepEqual((await collect(done)).sources, [])
  assert.ok(await unchanged(result.sources[0]))
  appendFileSync(log, '\n新增回归验证')
  assert.equal(await unchanged(result.sources[0]), false)
  assert.deepEqual(texts(await collect(done)), ['新增回归验证'])
  writeFileSync(log, '修正后的新正文'); assert.deepEqual(texts(await collect(done)), ['修正后的新正文'])
})
