import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { registerWorkspace } from '../src/schema.js'
import { blockedDecisions, ensureKnowledge } from '../src/migration.js'
import { listClues, syncClues, decideClue } from '../src/clues.js'
import { listFacts } from '../src/facts.js'
import { parseChanges } from '../src/extract.js'
import { archiveKnowledge, rebuildRevision } from '../src/project-reviews.js'

const text = '订单结算金额按分存储。'
const archive = 'archive:analyses/private-folder/conclusion.md'
function setup() {
  const workspace = temporary('clues')
  mkdirSync(join(workspace, '.workbench'))
  registerWorkspace(workspace)
  ensureKnowledge(workspace)
  const record = { workspace, reviewArchives: true, knowledgeV2: true }
  const path = join(workspace, '.workbench', 'knowledge', 'clues.json')
  function add(id, fields = {}, suffix = '') {
    const c = { ref: 'r1', text, category: 'business', ...fields }
    const row = { text: c.text + suffix, role: id === archive ? 'archive' : 'answer',
      ref: `${id}#${id === archive ? 'L7:100' : 'answer:seq-12'}` }
    const input = { refs: new Map([['r1', row]]) }
    return syncClues(record, [], [c, c], { id, updatedAt: 110 }, input)
  }
  return { record, workspace, path, add }
}

test('队列按规范化指纹和真实坐标去重，按频次排序，重跑不增加次数，来源脱敏', () => {
  const { record, workspace, path, add } = setup()
  assert.equal(add('private-id', { fileHints: ['opc/a.js', '../outside', 'unknown'] }, ' opc/a.js ../outside'), 1)
  assert.equal(add('private-id'), 0)
  assert.equal(add('other', { text: text.slice(0, -1) }), 0)
  assert.equal(add('last', { text: '订单状态仅允许顺序流转。' }), 1)
  const rows = listClues(record)
  assert.equal(rows.length, 2)
  assert.deepEqual([rows[0].text, rows[0].seenCount, rows[0].fileHints], [text, 2, ['opc/a.js']])
  assert.doesNotMatch(JSON.stringify(rows), /private-id|seq-12/)
  const db = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(db.schemaVersion, 1)
  assert.deepEqual(db.clues[0].sources[0], { id: 'private-id', ref: 'private-id#answer:seq-12', at: 110 })
  assert.deepEqual(listFacts(workspace), [])
  assert.equal(syncClues(record, [], [], null, null, new Set([text])), 0)
  assert.equal(listClues(record).length, 1)
})

test('旧版只读预览不落盘；迁移与中断重试幂等；撤销归档后不泄露归档来源或提示', () => {
  const { record, path, add } = setup()
  const legacy = [{ text, category: 'business', archive: true }, { text: 'password: hidden', category: 'business' }]
  const [preview] = listClues(record, legacy)
  assert.ok(preview.id)
  assert.equal(existsSync(path), false)
  syncClues(record, legacy); syncClues(record, legacy)
  assert.equal(listClues(record)[0].id, preview.id)
  assert.equal(listClues(record)[0].seenCount, 1)
  assert.doesNotMatch(readFileSync(path, 'utf8'), /hidden/)
  add(archive, { repoHints: ['privateRepo'] }, ' privateRepo')
  record.reviewArchives = false
  assert.deepEqual(listClues(record), [])
  assert.throws(() => decideClue(record, preview.id, 'confirm'), /不可见/)
  add('chat')
  const [mixed] = listClues(record)
  assert.equal(mixed.seenCount, 1)
  assert.doesNotMatch(JSON.stringify(mixed), /private|归档/)
})

test('忽略只存不可逆指纹，重建后仍阻止提取与回补，旧版重复提交无效', () => {
  const { record, workspace, add } = setup()
  add('chat')
  const [clue] = listClues(record)
  decideClue(record, clue.id, 'ignore')
  assert.throws(() => decideClue(record, clue.id, 'confirm'), /已变化/)
  assert.deepEqual(listClues(record, [clue]), [])
  archiveKnowledge(record, rebuildRevision(record))
  const decisions = blockedDecisions(workspace)
  assert.equal(decisions.length, 1)
  assert.doesNotMatch(JSON.stringify(decisions), /订单|chat/)
  const variant = text.slice(0, -1)
  const input = { refs: new Map([['r1', { role: 'answer', text: variant, ref: 'new#answer:seq-1' }]]) }
  const raw = JSON.stringify({ changes: [], clues: [{ ref: 'r1', category: 'business', text: variant }] })
  assert.deepEqual(parseChanges(raw, input, decisions).clues, [])
  assert.equal(add('new', { text: variant }), 0)
})

test('确认只允许上下文类，不能通过请求覆盖类别或证据；确认后移出待核验队列', () => {
  const { record, workspace, add } = setup()
  for (const category of ['api', 'data']) {
    const value = `${category} ${text}`
    add('chat', { category, text: value })
    const clue = listClues(record).find(c => c.category === category)
    assert.throws(() => decideClue(record, clue.id, 'confirm'), /直接证据/)
    assert.throws(() => decideClue(record, clue.id, 'other'), /无效/)
  }
  add('chat')
  const clue = listClues(record).find(c => c.category === 'business')
  decideClue(record, clue.id, 'confirm')
  const [fact] = listFacts(workspace)
  assert.equal(fact.verification.basis, 'confirmed')
  assert.equal(fact.text, text)
  assert.equal(listClues(record).length, 2)
  assert.equal(add('new'), 0)
})

test('高频线索在队列达到 500 条后保留，技术类重复项不可通过修改分类确认', () => {
  const { record, add } = setup()
  add('one'); add('two', { category: 'data' }); add('three')
  const legacy = Array.from({ length: 501 }, (_, i) => ({ text: `业务项目 ${i} 的订单按自然周刷新。`, category: 'business' }))
  syncClues(record, legacy)
  const rows = listClues(record)
  assert.equal(rows.length, 500)
  assert.equal(rows[0].seenCount, 3)
  assert.throws(() => decideClue(record, rows[0].id, 'confirm'), /直接证据/)
})

test('损坏、软链接及多硬链接队列拒绝读写，不覆盖原文件', () => {
  for (const link of [null, symlinkSync, linkSync]) {
    const { record, path, add } = setup()
    const target = link ? path + '.other' : path
    writeFileSync(target, 'broken')
    if (link) link(target, path)
    assert.throws(() => listClues(record))
    assert.throws(() => add('chat'))
    assert.equal(readFileSync(target, 'utf8'), 'broken')
  }
})
