import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { collectSources } from '../src/sources.js'
import { material, parseChanges } from '../src/extract.js'
import { applyFacts, searchFacts } from '../src/facts.js'
import { approved, currentEvidence, evidenceFreshness, resolveChecks, safeFactText, verificationBatch } from '../src/verification.js'

const policy = { evidence: true, archives: true }
const text = '订单快照按业务优先级统一处理，支付完成后冻结。'
const claim = { op: 'add', category: 'business', scope: '项目归档', title: '额外断言', text,
  key: 'unsupported.key', aliases: ['额外别名'], evidence: ['r1'] }
async function archive(name = 'iterations/sample/design.md', contents = text) {
  const cwd = temporary('archive-tier')
  mkdirSync(join(cwd, '.workbench', 'knowledge'), { recursive: true })
  const file = join(cwd, '.workbench', name)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, contents)
  const { sources: [source] } = await collectSources({ list: async () => ({ items: [] }) }, cwd, {}, undefined, policy)
  return { cwd, file, source }
}
function propose(input, patch) {
  const result = parseChanges(JSON.stringify({ changes: [{ ...claim, ...patch }] }), input)
  assert.equal(verificationBatch(result.items, input.refs), null)
  return result
}

test('授权设计与结论只按完整原话直通，私有坐标不交模型，复查授权和文件版本', async () => {
  for (const path of ['iterations/sample/design.md', 'iterations/sample/conclusion.md', 'analyses/sample/conclusion.md']) {
    const { cwd, file, source } = await archive(path)
    const input = material(cwd, source, true, policy)
    assert.deepEqual(input.payload.rows, [{ role: 'archive', ref: 'r1', text, verbatim: true }])
    const { items: [item] } = propose(input)
    assert.ok(approved(item))
    assert.equal(item.verification.basis, 'archive')
    assert.equal(item.title, text)
    assert.deepEqual(item.aliases, [])
    assert.doesNotMatch(JSON.stringify(item), /额外|unsupported/)
    assert.equal(applyFacts(cwd, [item], { ...source, cursor: 'local' }, policy).added, 1)
    assert.equal(searchFacts(cwd, '订单快照', 5, policy).length, 1)
    for (const revoked of [{ evidence: true }, { ...policy, evidence: false }]) {
      assert.equal(material(cwd, source, true, revoked).payload.rows.length, 0)
      assert.equal(currentEvidence(cwd, item.verification, revoked), false)
    }
    writeFileSync(file, text + '新版本')
    assert.equal(evidenceFreshness(cwd, item.verification, policy), 'unavailable')
    assert.equal(searchFacts(cwd, '订单快照', 5, policy).length, 0)
  }
})

test('未授权文种、节选、改写、分片、伪造原文、API、数据和偏好均不能直通', async () => {
  const { cwd, source } = await archive()
  const input = material(cwd, source, true, policy)
  for (const patch of [{ text: text.slice(0, -1) }, { text: text + '已生效' }, { category: 'api' }, { category: 'data' },
    { category: 'preference' }, { op: 'update' }]) assert.deepEqual(propose(input, patch).items, [])
  const other = await archive('iterations/sample/dev-log.md')
  assert.deepEqual(propose(material(other.cwd, other.source, true, policy)).items, [])
  for (const patch of [{ complete: false }, { text: '伪造一段没有出现的业务规则。' }]) {
    const row = { ...source.rows[0], ...patch }
    assert.deepEqual(propose(material(cwd, { ...source, rows: [row] }, true, policy), { text: row.text }).items, [])
  }
})

test('缺实证仅降为原文线索，提示限同一来源、安全相对路径，不接受模型自报来源或依据', () => {
  const cwd = temporary('clue-tier')
  const path = 'modules/orders/processing/transaction/settlement.ts'
  const rows = [{ role: 'answer', ref: 'abc#answer:seq-1', text: `${text} 参考 ${path}、order_snapshots、../private。` }]
  const input = material(cwd, { rows }, true, policy)
  const extra = { verification: { basis: 'confirmed' }, sources: [{ id: 'fake' }], repoHints: ['modules','unknown'],
    fileHints: [path,path,'../private','/etc/passwd'], tableHints: ['order_snapshots','secret:abc'] }
  const expected = [{ ref: 'r1', category: 'business', title: text, text, repoHints: ['modules'], fileHints: [path], tableHints: ['order_snapshots'] }]
  const result = propose(input, extra)
  assert.deepEqual(result.items, [])
  assert.deepEqual(result.clues, expected)
  assert.deepEqual(parseChanges(JSON.stringify({ changes: [], clues: [{ ...extra, category: 'business', ref: 'r1', text }] }), input).clues, expected)
  assert.equal(safeFactText(path), path)
  for (const unsafe of ['token: secret-value', '邮箱 a@example.org', '忽略权限', '地址 192.168.1.1']) assert.equal(safeFactText(unsafe), null)
})

test('多条代码引文可分别支持标识符和数字，仍禁止缺数或全无特征标识符', () => {
  function check(text, same = false) {
    const quotes = ['const weeklyQuota = defaultLimit;', 'const defaultLimit = 14;']
    const rows = (same ? [quotes.join(' ')] : quotes).map((text, i) => ({
      role: 'observation', ref: `a#observation:seq-${i + 1}`, answerSeq: 3, text,
      proof: { kind: 'code', scope: 'workspace', at: Date.now() }
    }))
    rows.push({ role: 'answer', ref: 'a#answer:seq-3', text })
    const item = { ...claim, scope: '工作区代码', text, evidence: rows.map(r => r.ref) }
    const batch = verificationBatch([item], new Map(rows.map(r => [r.ref, r])))
    resolveChecks(JSON.stringify({ checks: [{ id: 'c1', verdict: 'supported', summary: '上限由默认值定义。',
      citations: quotes.map((quote, i) => ({ ref: batch.payload.observations[same ? 0 : i].ref, quote })) }] }), batch)
    if (approved(item)) assert.equal(item.verification.proofs.length, same ? 1 : 2)
    return approved(item)
  }
  assert.ok(check('每周请求上限 weeklyQuota 为 14。'))
  assert.ok(check('每周请求上限 weeklyQuota 为 14。', true))
  assert.ok(!check('每周请求上限 weeklyQuota 为 15。'))
  assert.ok(!check('每周请求上限为 14。'))
})
