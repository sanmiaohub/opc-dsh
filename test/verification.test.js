import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { currentEvidence, verificationBatch, resolveChecks } from '../src/verification.js'

const now = Date.now() - 1000, day = 86400000
const connectors = { 'test.db': 'mysql_testing' }
const db = { kind: 'database', scope: 'test', slot: 'test.db', label: 'orders', at: now,
  connectorHash: createHash('sha256').update(connectors['test.db']).digest('hex') }
const code = { kind: 'code', scope: 'workspace', at: now }
const one = { ref: 'chat#observation:seq-1', role: 'observation', text: 'const quota = 2;', proof: code, answerSeq: 4 }
const two = { ref: 'chat#observation:seq-3', role: 'observation', text: 'orders 当时全表记录数：27', proof: db, answerSeq: 4 }
const answer = { ref: 'chat#answer:seq-4', role: 'answer', text: '结论' }
const joint = { op: 'add', title: '订单规则', category: 'business', scope: '工作区代码+测试环境', text: '代码 quota 为 2，测试环境 orders 当时有 27 条。' }
function decide(fields = {}, rows = [one,two,answer], patch = {}) {
  const item = { ...joint, ...fields, evidence: rows.map(r => r.ref), status: 'candidate' }
  const batch = verificationBatch([item], new Map(rows.map(r => [r.ref, r])))
  if (!batch) return item
  const citations = batch.payload.observations.map(r => ({ ref: r.ref, quote: r.text }))
  resolveChecks(JSON.stringify({ checks: [{ id: 'c1', verdict: 'supported', summary: '代码数值和当时的统计相符。', citations, ...patch }] }), batch)
  return item
}

test('代码与数据必须同时有直接引文，按环境核对，不能推断部署、其他对象或数字', () => {
  const item = decide()
  assert.equal(item.status, 'active'); assert.deepEqual(item.verification.proofs, [code, db])
  assert.doesNotMatch(JSON.stringify(item.verification), /const quota/)
  for (const bad of [{ scope: '工作区代码+生产环境' }, { text: joint.text + '已部署' },
    { text: joint.text.replace('27','28') }, { text: joint.text.replace('orders','products') },
    { text: '代码 quota 为 27，测试环境 orders 当时有 2 条。' }]) {
    assert.equal(decide(bad).status, 'candidate')
  }
  assert.equal(decide({}, [one,answer]).status, 'candidate')
  assert.equal(decide({}, [one,two,{ ...answer, ref: 'other#answer:seq-4' }]).status, 'candidate')
  assert.equal(decide({}, [one,two,answer], { summary: 'password: example' }).status, 'candidate')
  assert.equal(decide({}, [one,two,answer], { citations: [{ ref: 'p3', quote: one.text }] }).status, 'candidate')
})

test('时效由历史观测决定，不因复盘更新；绑定变化、重复、未授权一律失效', () => {
  const policy = { evidence: true, connectors }
  for (const [kind, ttl] of [['database', day], ['schema', 7 * day]]) {
    const v = { basis: 'evidence', at: now + ttl, proofs: [{ ...db, kind }] }
    assert.equal(currentEvidence('.', v, policy, now + ttl - 1), true)
    assert.equal(currentEvidence('.', v, policy, now + ttl), false)
    for (const change of [{ evidence: false }, { connectors: {} }, { connectors: { ...connectors, 'prod.db': 'mysql_testing' } }]) {
      assert.equal(currentEvidence('.', v, { ...policy, ...change }, now), false)
    }
  }
  assert.equal(decide({}, [one, { ...two, proof: { ...db, at: now - day } }, answer]).status, 'candidate')
})
