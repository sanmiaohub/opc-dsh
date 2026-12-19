import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { approved, blocked, currentEvidence, decisionFingerprint, verificationBatch, resolveChecks } from '../src/verification.js'

const now = Date.now() - 1000, day = 86400000
const connectors = { 'test.db': 'mysql_testing' }
const db = { kind: 'schema', scope: 'test', slot: 'test.db', label: 'orders', at: now,
  connectorHash: createHash('sha256').update(connectors['test.db']).digest('hex') }
const code = { kind: 'code', scope: 'workspace', at: now }
const one = { ref: 'chat#observation:seq-1', role: 'observation', text: 'const quota = 2;', proof: code, answerSeq: 4 }
const two = { ref: 'chat#observation:seq-3', role: 'observation', text: 'orders 已观察到的部分字段及类型：order_id:bigint', proof: db, answerSeq: 4 }
const answer = { ref: 'chat#answer:seq-4', role: 'answer', text: '这是助手的结论' }
const joint = { op: 'add', title: '订单规则', category: 'business', scope: '工作区代码+测试环境', text: '代码 quota 为 2，测试环境 orders 的 order_id 类型为 bigint。' }
const schema = { scope: '测试环境', category: 'data', text: 'orders 的 order_id 类型为 bigint。' }
const local = { scope: '工作区代码', text: '代码 quota 为 2。' }
test('历史拒绝决策兼容明文与指纹，仅按相同正文、标题或原偏好来源排除', () => {
  const item = { category: 'preference', text: '以后使用中文。', title: '默认语言' }
  const refs = ['chat#user:seq-1']
  for (const previous of [{ text: '以后 使用中文' }, { title: item.title }, { evidence: ['task/' + refs[0]] },
    { textHash: decisionFingerprint('以后使用中文') }, { titleHash: decisionFingerprint('默认语言') },
    { evidenceHashes: refs.map(decisionFingerprint) }]) assert.equal(blocked(item, [previous], refs), true)
  assert.equal(blocked(joint, [{ evidenceHashes: refs.map(decisionFingerprint) }], refs), false)
  assert.equal(blocked(item, [{ textHash: decisionFingerprint('其他偏好') }], refs), false)
})
const refs = rows => new Map(rows.map(r => [r.ref, r]))
const response = (batch, patch = {}) => JSON.stringify({ checks: [{ id: 'c1', verdict: 'supported', summary: '引用与结论相符。',
  citations: batch.payload.observations.map(r => ({ ref: r.ref, quote: r.text })), ...patch }] })
function decide(fields = {}, rows = [one,two,answer], patch = {}) {
  const item = { ...joint, ...fields, evidence: rows.map(r => r.ref), status: 'active', verification: { basis: 'user' } }
  const batch = verificationBatch([item], refs(rows))
  if (batch) resolveChecks(response(batch, patch), batch)
  return item
}

test('同轮代码与表结构均需直接引文，测试数据或代码不能证明生产、部署或其他数值', () => {
  const item = decide()
  assert.equal(item.status, 'active')
  assert.ok(approved(item))
  assert.deepEqual(item.verification.proofs, [code, db])
  assert.doesNotMatch(JSON.stringify(item.verification), /const quota|order_id/)
  for (const bad of [{ scope: '工作区代码+生产环境' }, { text: joint.text + '已部署' }, { text: joint.text + '已上线' },
    { text: joint.text.replace('2','3') }, { text: joint.text.replace('orders','products') },
    { text: joint.text.replace('order_id','customer_id') }, { text: joint.text.replace('bigint', 'int') }]) {
    assert.equal(decide(bad).verification, undefined)
  }
  assert.equal(decide({}, [one,answer]).verification, undefined)
  assert.equal(decide({}, [one,two,{ ...answer, ref: 'other#answer:seq-4' }]).verification, undefined)
  for (const patch of [{ summary: 'password: example' }, { verdict: 'unknown' }, { verdict: 'contradicted' },
    { citations: [{ ref: 'p3', quote: one.text }] }, { citations: [{ ref: 'p1', quote: 'const quota = 3;' }] }]) {
    assert.equal(decide({}, [one,two,answer], patch).verification, undefined)
  }
  assert.ok(approved(decide(schema, [two, answer])))
  assert.equal(decide({ ...schema, category: 'business' }, [two, answer]).verification, undefined)
})

test('验证输入不带原始坐标或助手解释，同轮反例不能被提炼漏引隐藏，核对期间篡改正文作废', () => {
  const item = { ...joint, evidence: [one.ref, answer.ref] }
  const batch = verificationBatch([item], refs([one,two,answer]))
  assert.doesNotMatch(JSON.stringify(batch.payload), /chat#|proof|助手的结论|mysql_testing|connectorHash/)
  assert.equal(batch.payload.observations.length, 2)
  assert.deepEqual(batch.payload.claims[0].allowed, ['p1','p2'])
  assert.throws(() => resolveChecks('无效', batch), /格式异常/)
  resolveChecks('{"checks":[]}', batch)
  assert.equal(item.verification, undefined)
  item.text += '未经校验的断言。'
  resolveChecks(response(batch), batch)
  assert.equal(item.verification, undefined)
})

test('临时快照、仅有回答、无依据提议、开发与测试过程不入库；可复用规范仍可验证', () => {
  const count = { ...two, proof: { ...db, kind: 'database' }, text: 'orders 当时全表记录数：27' }
  assert.equal(decide({ ...schema, text: 'orders 当时有 27 条。' }, [count,answer]).verification, undefined)
  assert.equal(decide({ text: '代码 quota 为 2，测试环境 orders 当时有 27 条。' }, [one,count,answer]).verification, undefined)
  assert.equal(decide(local, [answer]).verification, undefined)
  for (const text of ['本次迭代修改 quota 为 2。','quota 可能是 2。','quota 测试通过。','建议 quota 为 2。']) {
    assert.equal(decide({ ...local, text }, [one,answer]).verification, undefined)
  }
  assert.equal(decide({ ...local, category: 'delivery' }, [one,answer]).verification, undefined)
  assert.ok(approved(decide({ ...local, category: 'delivery', text: '订单实现统一使用 quota 为 2。' }, [one,answer])))
})

test('时效由历史观测决定，不因复盘更新；权限撤销、绑定变化、重复、未授权一律失效', () => {
  const policy = { evidence: true, connectors }
  const v = { basis: 'evidence', at: now, proofs: [db] }
  assert.equal(currentEvidence('.', undefined, policy), false)
  assert.equal(currentEvidence('.', { ...v, at: now + 1 }, policy, now), false)
  assert.equal(currentEvidence('.', v, policy, now + 7 * day - 1), true)
  assert.equal(currentEvidence('.', { ...v, at: now + 7 * day }, policy, now + 7 * day), false)
  for (const change of [{ evidence: false }, { connectors: {} }, { revoked: { [db.connectorHash]: now } },
    { connectors: { ...connectors, 'prod.db': 'mysql_testing' } }]) {
    assert.equal(currentEvidence('.', v, { ...policy, ...change }, now), false)
  }
  assert.equal(decide({}, [one, { ...two, proof: { ...db, at: now - 7 * day } }, answer]).verification, undefined)
})
