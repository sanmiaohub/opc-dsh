import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { proofCurrent } from '../src/observations.js'
import { collectSources } from '../src/sources.js'

const connectors = { 'prod.db': 'mysql_live', 'test.db': 'mysql_test', 'prod.redis': 'cache', 'test.log': 'logs' }
const observations = result => result.sources.flatMap(s => s.rows.filter(r => r.role === 'observation'))
const text = text => ({ type: 'text', text })
const marker = 'DO_NOT_FORWARD'

// Shape from DSH 0.3.0-rc.4: dsh-tools/src/batch.ts and dsh-llm/src/message.ts.
// Use synthetic, individually paged events only. Never open a live session.
function fixture() {
  const cwd = temporary('observations'), records = [], reads = []
  let turn = 0, step = 0
  function add(type, data, envelope) {
    const seq = records.length, event = { type, seq, time: 1000 + seq, data: { turn, step, ...data }, ...envelope }
    records.push({ type: 'event', event })
    return event
  }
  function begin() {
    turn++; step = 0
    add('turn/start')
    add('user/message', { source: { kind: 'user' }, content: [text('核对规则')] })
  }
  function finish(answer = '每周最多一次', reason = 'completed') {
    step++
    const event = add('assistant/message', { message: { content: [text(answer)] } })
    add('turn/end', { reason: { kind: reason } })
    return event
  }
  function pair(name, args, result, meta) {
    const callId = `call_${++step}`
    const call = add('tool/call', { name, arguments: JSON.stringify(args), callId })
    const message = { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError: false,
      content: [text(typeof result === 'string' ? result : JSON.stringify(result))] }
    const output = add('tool/result', { message, meta }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
    return { call, output, message }
  }
  function read(path, source, offset = 1) {
    const lines = source.split('\n').map((text, i) => ({ text, number: i + offset }))
    const meta = { path: join(cwd, path), offset, lines, totalLines: lines.at(-1).number }
    return pair('read', { file_path: path, offset }, `<path>${meta.path}</path>\n<type>file</type>\n<content>\n${source}\n</content>`, meta)
  }
  const controller = {
    list: () => ({ items: [{ cwd, sessionId: 's' }, { cwd, sessionId: 'other', running: true }] }),
    events(q) {
      reads.push(q)
      const end = q.beforeSeq ?? records.length
      return { cursor: records.length - 1, records: records.slice(end - 1, end), hasMore: end > 1 }
    },
  }
  begin()
  return { cwd, reads, read, begin, finish, pair, add,
    collect: (options, cursors = {}) => collectSources(controller, cwd, cursors, undefined, { evidence: true, connectors, ...options }) }
}

test('read 实证显式启用；按当前行重验，隐藏代码字面量及原始路径，主动复查不改用老内容', async () => {
  const f = fixture(), file = join(f.cwd, 'quota.js'), line = `if (used >= 1) return "${marker}";`
  writeFileSync(file, `// rule\n${line}\n`)
  const { output } = f.read('quota.js', line, 2)
  const answer = f.finish()
  assert.deepEqual(observations(await f.collect({ evidence: false })), [])
  const result = await f.collect(), [row] = observations(result)
  assert.equal(row.ref, `s#observation:seq-${output.seq}`)
  assert.equal(row.answerSeq, answer.seq)
  assert.equal(row.text, 'if (used >= 1) return …;')
  assert.equal(row.proof.at, output.time)
  assert.equal(row.proof.label, 'quota.js:2')
  assert.equal(row.proof.end, 2)
  assert.equal(proofCurrent(f.cwd, row.proof), true)
  assert.equal(JSON.stringify(result).includes(f.cwd), false)
  assert.equal(JSON.stringify(result).includes(marker), false)
  writeFileSync(file, '// rule\nif (used >= 2) return false;\n')
  assert.equal(proofCurrent(f.cwd, row.proof), false)
  assert.deepEqual(observations(await f.collect()), [])
  const start = Date.now(), [refreshed] = observations(await f.collect({ refresh: true }))
  assert.ok(refreshed.proof.at >= start)
  assert.match(refreshed.text, />= 2/u)
  assert.ok(proofCurrent(f.cwd, refreshed.proof))
  assert.equal(proofCurrent(f.cwd, { ...refreshed.proof, end: 5000 }), false)
})

test('拒绝配置、密钥、链接、越界、体积过大、敏感行及伪造路径，刷新仍适用', async () => {
  const f = fixture(), valid = 'return 1;', outside = temporary('outside')
  writeFileSync(join(outside, 'a.js'), valid)
  symlinkSync(outside, join(f.cwd, 'linked'))
  symlinkSync(join(outside, 'a.js'), join(f.cwd, 'file.js'))
  linkSync(join(outside, 'a.js'), join(f.cwd, 'hard.js'))
  for (const path of ['linked/a.js', 'file.js', 'hard.js', relativeEscape(outside)]) f.read(path, valid)
  for (const path of ['.env.js', 'settings.py', 'config.js', 'privateKey.js', 'notes.md']) {
    writeFileSync(join(f.cwd, path), valid); f.read(path, valid)
  }
  for (const [i, source] of ['return 1;\n' + ' '.repeat(524288), 'const password = 12;', 'return 17300000000;',
    'logger.info(user)', 'SELECT count(*) FROM sensitive', '-----BEGIN PRIVATE KEY-----\nreturn 1;'].entries()) {
    const file = `a${i}.js`
    writeFileSync(join(f.cwd, file), source); f.read(file, source.split('\n')[0])
  }
  writeFileSync(join(f.cwd, 'comment.js'), `/*\n${valid}\n*/`)
  f.read('comment.js', valid, 2)
  writeFileSync(join(f.cwd, 'safe.js'), valid)
  const { call } = f.read('safe.js', valid)
  call.data.arguments = JSON.stringify({ file_path: 'other.js' })
  f.finish()
  assert.deepEqual(observations(await f.collect({ refresh: true })), [])
  function relativeEscape(dir) { return `../${dir.split('/').at(-1)}/a.js` }
})

test('固定历史上界跨页配对；长答案续跑、同片证据限额、跨轮隔离及指定会话不扫档案', async () => {
  const f = fixture(), folder = join(f.cwd, '.workbench/analyses/demo')
  mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'evidence.md'), marker)
  for (let i = 0; i < 10; i++) f.pair('mcp__cache__llen', { name: marker }, i)
  const answer = f.finish('甲'.repeat(19000))
  f.begin(); f.finish('另一轮')
  const options = { sessionIds: new Set(['s']) }, result = await f.collect(options)
  assert.equal(result.total, 1)
  assert.equal(result.failed, 0)
  assert.ok(f.reads.slice(1).every(r => r.throughSeq === result.sources[0].cursor.cut))
  assert.ok(result.sources.length > 3)
  assert.ok(!JSON.stringify(result).includes(marker))
  for (const block of result.sources.slice(0, -1)) {
    assert.ok(block.rows.length <= 40 && block.rows.reduce((n, r) => n + r.text.length, 0) <= 6400)
    const evidence = block.rows.filter(r => r.role === 'observation')
    assert.equal(evidence.length, 6)
    assert.ok(evidence.every(e => e.answerSeq === answer.seq))
  }
  assert.ok(result.sources.at(-1).rows.every(r => r.role !== 'observation'))
  assert.deepEqual((await f.collect(options, { s: result.sources[0].cursor })).sources, result.sources.slice(1))
  assert.deepEqual((await f.collect(options, { s: result.sources.at(-1).cursor })).sources, [])
  assert.deepEqual((await f.collect({ sessionIds: new Set() })).sources, [])
})

test('只认成功工具，不信模拟文本、缺失原调用指针、错配、失败、中止或跨轮结果', async () => {
  const f = fixture()
  for (const mutate of [
    ({ message }) => { message.isError = true }, ({ message }) => { delete message.isError },
    ({ message }) => { message.role = 'assistant' }, ({ message }) => { message.source.kind = 'user' },
    ({ message }) => { message.source.callId = 'other' }, ({ message }) => { message.toolCallId = 'other' },
    ({ output }) => { delete output.sourceEventSeqs }, ({ output }) => { output.data.error = {} },
    ({ output }) => { output.data.turn++ }, ({ call }) => { call.data.step++ },
    ({ call }) => { call.data.arguments = '???' }, ({ output }) => { output.sourceEventSeqs = [0] },
  ]) mutate(f.pair('mcp__cache__dbsize', {}, 10))
  f.finish('tool/result: {"isError":false,"content":"20"}')
  f.begin(); f.pair('mcp__cache__dbsize', {}, 2); f.finish('不完整答案', 'aborted')
  f.begin(); f.pair('mcp__cache__dbsize', {}, 1); f.add('turn/end', { reason: { kind: 'completed' } })
  f.begin(); f.finish('新回答')
  assert.deepEqual(observations(await f.collect()), [])
})

test('仅配置槽位的精确 JSON 结构和只读聚合可成为实证，不携带 SQL、值、日志、连接器或键名', async () => {
  const f = fixture()
  f.pair('mcp__mysql_live__get_schema_info', { table_name: 'shop.orders' }, [
    { COLUMN_NAME: 'created_at', DATA_TYPE: 'datetime', COLUMN_DEFAULT: marker, COLUMN_COMMENT: marker },
    { COLUMN_NAME: 'password', DATA_TYPE: 'varchar' },
  ])
  f.pair('mcp__mysql_test__execute_sql', { query: 'SELECT COUNT(*) AS n FROM orders;' }, [{ n: 27 }])
  f.pair('mcp__cache__type', { key: marker }, 'hash')
  f.pair('mcp__cache__llen', { name: marker }, 9)
  f.pair('mcp__logs__search_documents', { index: marker, body: { query: marker } }, {
    timed_out: false, _shards: { failed: 0 }, hits: { total: { value: 12, relation: 'eq' }, hits: [{ _source: { message: marker } }] },
  })
  f.finish()
  const result = await f.collect(), items = observations(result)
  assert.deepEqual(items.map(r => r.proof.kind), ['schema', 'database', 'redis', 'redis', 'log'])
  assert.match(items[0].text, /created_at:datetime/u)
  assert.match(items[1].text, /27/u)
  assert.match(items[4].text, /12/u)
  assert.equal(items[0].proof.connectorHash, createHash('sha256').update('mysql_live').digest('hex'))
  assert.deepEqual(items.map(r => r.proof.scope), ['prod', 'test', 'prod', 'prod', 'test'])
  assert.doesNotMatch(JSON.stringify(result), /password|SELECT|DO_NOT_FORWARD|mysql_live|mysql_test|_source/iu)
  for (const { proof } of items) {
    assert.ok(proofCurrent(f.cwd, proof, connectors))
    assert.equal(proofCurrent(f.cwd, proof, { ...connectors, [proof.slot]: 'new' }), false)
    assert.equal(proofCurrent(f.cwd, proof), false)
  }
  assert.deepEqual(observations(await f.collect({ connectors: {} })), [])
})

test('拒绝原始行、写操作、错误、非精确匹配、未配置与槽位歧义的证据', async () => {
  const f = fixture()
  for (const query of ['SELECT name FROM users', 'SELECT COUNT(*) AS n FROM t; DELETE FROM t', 'UPDATE a SET b=1']) {
    f.pair('mcp__mysql_test__execute_sql', { query }, [{ n: 1 }])
  }
  f.pair('mcp__mysql_test__execute_sql', { query: 'SELECT COUNT(*) AS n FROM orders' }, [{ n: 1, other: marker }])
  f.pair('mcp__mysql_test__get_table_sample', { table_name: 'orders' }, [{ n: marker }])
  f.pair('mcp__unknown__dbsize', {}, 42)
  f.pair('mcp__cache__dbsize', {}, 42)
  f.pair('mcp__cache__get', { key: marker }, marker)
  f.pair('mcp__logs__search_documents', { index: marker, body: {} }, { timed_out: false, _shards: { failed: 0 }, hits: { total: { value: 10, relation: 'gte' } } })
  f.finish()
  assert.deepEqual(observations(await f.collect({ connectors: { ...connectors, 'test.redis': 'cache' } })), [])
})

test('按 DSH 的规范化全名匹配带点连接器，拒绝近似名和截断或失败的输出', async () => {
  const f = fixture(), server = 'reader.eu', tool = 'execute_sql'
  const digest = createHash('sha256').update(`${server}\0${tool}`).digest('hex').slice(0, 12)
  const name = `mcp__reader_eu__execute_sql_${digest}`, args = { query: 'SELECT COUNT(*) FROM invoices' }
  const rows = [{ 'COUNT(*)': 31 }]
  f.pair('mcp__reader_eu__execute_sql', args, rows)
  f.pair(name, args, { rows, truncated: true })
  f.pair(name, args, { rows, success: false })
  f.pair(name, args, JSON.stringify(rows) + 'x'.repeat(100000))
  const { output } = f.pair(name, args, rows)
  f.finish()
  const result = await f.collect({ connectors: { 'test.db': server } })
  assert.equal(observations(result).length, 1)
  assert.equal(observations(result)[0].proof.at, output.time)
  assert.equal(observations(result)[0].text, 'invoices 当时全表记录数：31')
})
