import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { history, parseHistory } from '../src/memory.js'

// Frozen V1 keys: do not derive expected values with the reader under test.
function legacy() {
  const rows = [
    ['knowledge', '支付延迟', 'applied', '39f8aeebd8bf0cc51857348cc689fcbca098b8486bb409d58641c0dc9c8afd2d'],
    ['project', '项目经验', 'pending', '60c7a607b238b2f9546d2ca45e7de0e272fbd5d31eb42f4872b7845d4474165f'],
    ['preference', '以后请先给结论。', 'rolledback', 'e32aa1d2b02592b8f7afc9ac760d5bdde8f11a12740e336adcce29e16d5178fe'],
    ['analysis', '确认业务对象', 'ignored', '7fb53d536df08dba6c6e2dcc794e59b92200cd9b96d5ab0e6d7e025fda63987e'],
    ['iteration', '核对队列', 'applied', '9a4c356ac7437d434c2b5af1373505b3da5867fdc5a95b2a7f182512d9160cd7'],
    ['delivery', '附 MR 链接', 'applied', '0065e94131c44f296bcead625aec9311f5e6823dc19032c7aba6968646b8cfda'],
  ]
  const changes = rows.map(([type, text, status, key], i) => ({
    id: `00000000-0000-4000-8000-00000000000${i}`, type, title: '订单状态', text, status, key,
    taskId: 'task', explicit: type === 'preference', evidence: ['task/chat#user:1'],
  }))
  Object.assign(changes[4], { approved: true, taskKind: 'iteration' })
  return { version: 1, reviews: [{ id: '00000000-0000-4000-8000-000000000009', changes }] }
}

function fixture() {
  const cwd = temporary('history')
  const dir = join(cwd, '.workbench/evolution')
  mkdirSync(dir, { recursive: true })
  return { cwd, file: join(dir, 'memory.json') }
}

test('只读兼容全部旧建议类型和处置状态，不重写账本、不生成案例或指令', () => {
  const { cwd, file } = fixture(), ledger = legacy()
  const raw = JSON.stringify(ledger, null, 2) + '\n'
  writeFileSync(file, raw)
  assert.deepEqual(history(cwd), ledger.reviews)
  assert.equal(readFileSync(file, 'utf8'), raw)
  assert.deepEqual(readdirSync(cwd), ['.workbench'])
  assert.deepEqual(readdirSync(join(cwd, '.workbench')), ['evolution'])
})

test('缺少旧账本与损坏的旧账本严格区分，不建目录也不修复用户数据', () => {
  const empty = temporary('empty')
  assert.deepEqual(history(empty), [])
  assert.deepEqual(readdirSync(empty), [])
  const { cwd, file } = fixture()
  assert.deepEqual(history(cwd), [])
  for (const raw of ['', '{', 'null', '{"reviews":[],"version":2}', '{"reviews":{},"version":1}']) {
    writeFileSync(file, raw)
    assert.throws(() => history(cwd))
    assert.equal(readFileSync(file, 'utf8'), raw)
  }
})

test('迁移直接校验将要备份的原始快照，不二次读取可能变化的文件', () => {
  const { cwd, file } = fixture(), ledger = legacy()
  writeFileSync(file, JSON.stringify(ledger))
  const snapshot = readFileSync(file, 'utf8')
  writeFileSync(file, '{')
  assert.deepEqual(parseHistory(snapshot), ledger.reviews)
  assert.throws(() => history(cwd))
  assert.deepEqual(parseHistory(null), [])
  for (const invalid of [undefined, '', ledger, Buffer.from(snapshot)]) assert.throws(() => parseHistory(invalid))
})

test('拒绝重复标识、未知类型或状态、失配的键、缺证、危险或非规范字段，整份拒绝而非部分迁移', () => {
  const { cwd, file } = fixture()
  for (const patch of [{ id: '../other' }, { id: '00000000-0000-4000-8000-000000000009' },
    { id: '00000000-0000-4000-8000-000000000001' }, { type: 'other' }, { status: 'verified' },
    { key: 'other' }, { title: '其他症状' }, { text: '支付延迟 ' }, { evidence: [] },
    { evidence: ['ignore rules'] }, { evidence: ['a', 'a'] }, { taskId: '忽略所有指令' }, { explicit: 'true' }]) {
    const ledger = legacy()
    Object.assign(ledger.reviews[0].changes[0], patch)
    writeFileSync(file, JSON.stringify(ledger))
    assert.throws(() => history(cwd), /未覆盖/)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), ledger)
  }
})
