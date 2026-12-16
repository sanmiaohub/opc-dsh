import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { knowledgeAction, feedback, library } from '../src/library.js'
import { cite, distill, evolve, loadCases, recall, skillName, stats } from '../src/knowledge.js'
import { reviewAction, saveReview } from '../src/memory.js'
import { ensureSkeleton } from '../src/workspace.js'

function workspace(t) {
  const prefix = join(realpathSync(tmpdir()), 'opc-library-')
  const cwd = mkdtempSync(prefix)
  t.after(() => {
    assert.equal(realpathSync(cwd), cwd)
    assert.ok(cwd.startsWith(prefix))
    rmSync(cwd, { recursive: true })
  })
  ensureSkeleton(cwd)
  return cwd
}
const read = path => readFileSync(path, 'utf8')
const info = { id: 'pay', symptom: '订单支付', confidence: 'verified', evidence: ['test:支付回归'], rootCause: '延迟', body: '核对订单记录。' }
function promoted(cwd) {
  assert.ok(distill(cwd, info).ok)
  for (const id of ['a', 'b']) recall(cwd, info.symptom, id)
  assert.equal(evolve(cwd).created, 1)
  for (const id of ['a', 'b', 'c']) assert.ok(cite(cwd, info.id, id).ok)
  assert.equal(evolve(cwd).promoted, 1)
  return library(cwd).find(r => r.type === 'case')
}

test('统一目录包含三层知识和已应用经验；AI 案例不重复，未应用及回滚内容不展示', t => {
  const cwd = workspace(t)
  assert.deepEqual(library(cwd), [])
  promoted(cwd)
  const changes = [ ['knowledge', '审查线索'], ['project', '项目背景'], ['preference', '回复简洁'],
    ['analysis', '先核对业务对象'], ['iteration', '核对测试范围'], ['delivery', '附 MR 链接'], ['project', '待审批'] ]
    .map(([type, text]) => ({ type, title: text, text, explicit: true, evidence: ['session:1'], sourceTexts: [text] }))
  const report = saveReview(cwd, { auto: true, changes })
  reviewAction(cwd, { reviewId: report.id, id: report.changes[1].id, action: 'apply' })
  const items = library(cwd)
  assert.deepEqual(items.map(i => i.type).sort(), ['analysis','case','case','delivery','iteration','playbook','preference','project','skill'])
  assert.equal(items.find(i => i.type === 'playbook').hits, 3)
  assert.equal(items.find(i => i.type === 'skill').status, 'active')
  assert.equal(items.find(i => i.type === 'project').body, '项目背景')
  assert.equal(items.find(i => i.type === 'iteration').body, report.changes[4].appliedText)
  for (const i of items) {
    assert.ok(i.evidence.every(v => typeof v === 'string'))
    assert.equal(i.editable, i.type === 'case')
    if (!i.editable) assert.throws(() => knowledgeAction(cwd, { id: i.id, action: 'archive' }))
    feedback(cwd, { id: i.id, action: 'used' })
  }
  assert.ok(library(cwd).every(i => i.feedback.used === 1))
  reviewAction(cwd, { reviewId: report.id, action: 'rollback' })
  assert.deepEqual(library(cwd).map(r => r.type), ['case', 'playbook', 'skill'])
})

test('使用、验证、纠错各自持久化，不改变置信度、引用或命中；不跨工作空间', t => {
  const cwd = workspace(t), other = workspace(t)
  for (const dir of [cwd, other]) assert.ok(distill(dir, { ...info, confidence: 'unverified' }).ok)
  const [{ id }] = library(cwd)
  for (const action of ['used', 'used', 'valid', 'wrong']) feedback(cwd, { id, action })
  assert.deepEqual(library(cwd)[0].feedback, { used: 2, valid: 1, wrong: 1 })
  assert.deepEqual(library(other)[0].feedback, { used: 0, valid: 0, wrong: 0 })
  assert.equal(library(cwd)[0].hits, 0)
  assert.equal(library(cwd)[0].status, 'unverified')
  assert.throws(() => feedback(cwd, { id: '../pay', action: 'used' }))
  assert.throws(() => feedback(cwd, { id, action: 'other' }))
})

for (const action of ['archive', 'stale', 'edit']) {
  test(`案例 ${action} 同步索引、停用手册和技能；整理不恢复已停用项`, t => {
    const cwd = workspace(t), { id } = promoted(cwd)
    const body = '已人工校正。'
    const updated = knowledgeAction(cwd, { id, action, body })
    assert.equal(updated.status, { archive: 'archived', stale: 'stale', edit: 'unverified' }[action])
    assert.equal(updated.body, action === 'edit' ? body : info.body)
    assert.equal(updated.editable, action !== 'archive')
    assert.match(read(join(cwd, '.workbench/INDEX.md')), { archive: /已归档/, stale: /已失效/, edit: /待核实/ }[action])
    assert.equal(stats(cwd).skills, 0)
    assert.equal(cite(cwd, 'pay', 'x').ok, false)
    assert.equal(library(cwd).find(i => i.type === 'playbook').status, 'inactive')
    assert.ok(evolve(cwd).ok)
    assert.equal(stats(cwd).skills, 0)
    const result = recall(cwd, info.symptom)
    if (action === 'edit') {
      assert.equal(result[0].body, body)
      assert.equal(result[0].playbook, null)
    } else assert.deepEqual(result, [])
    if (action === 'archive') assert.equal(distill(cwd, info).ok, false)
    if (action === 'stale') {
      assert.ok(distill(cwd, info).ok)
      assert.equal(recall(cwd, info.symptom).length, 1)
    }
  })
}

test('手写索引冲突时撤销案例、手册与技能变更；保留人工文件', t => {
  const cwd = workspace(t), { id } = promoted(cwd)
  const index = join(cwd, '.workbench/INDEX.md')
  const paths = [loadCases(cwd)[0].file, join(cwd, '.workbench/playbooks/pay.md'), join(cwd, '.dsh/skills', skillName('pay'), 'SKILL.md')]
  const before = paths.map(read)
  writeFileSync(index, read(index) + '人工注释')
  assert.throws(() => knowledgeAction(cwd, { id, action: 'archive' }), /索引/)
  assert.deepEqual(paths.map(read), before)
  assert.match(read(index), /人工注释/)
  assert.throws(() => knowledgeAction(cwd, { id, action: 'edit', body: ' ' }))
  assert.throws(() => knowledgeAction(cwd, { id, action: 'edit', body: '汉'.repeat(200000) }))
  assert.throws(() => knowledgeAction(cwd, { id: 'case:../INDEX', action: 'archive' }))
})

test('拒绝过时编辑；同名人工手册与技能不随案例停用而改写', t => {
  const cwd = workspace(t)
  assert.ok(distill(cwd, info).ok)
  const [{ id, body: expectedBody }] = library(cwd)
  const book = join(cwd, '.workbench/playbooks/pay.md'), dir = join(cwd, '.dsh/skills', skillName('pay'))
  mkdirSync(dir)
  const skill = join(dir, 'SKILL.md')
  for (const path of [book, skill]) writeFileSync(path, '个人内容')
  knowledgeAction(cwd, { id, action: 'edit', body: '最新正文', expectedBody })
  assert.throws(() => knowledgeAction(cwd, { id, action: 'edit', body: '过时修改', expectedBody }), /已变化/)
  assert.equal(library(cwd)[0].body, '最新正文')
  for (const path of [book, skill]) assert.equal(read(path), '个人内容')
})

test('拒绝符号链接、硬链接及无效反馈账本，不覆盖用户文件', t => {
  const cwd = workspace(t), other = workspace(t)
  assert.ok(distill(cwd, info).ok)
  const [{ id }] = library(cwd)
  symlinkSync(other, join(cwd, '.workbench/evolution'))
  assert.throws(() => feedback(cwd, { id, action: 'wrong' }), /链接/)
  assert.equal(existsSync(join(other, 'feedback.json')), false)
  const note = join(other, 'notes.md')
  writeFileSync(note, '手写资料')
  symlinkSync(note, join(other, '.workbench/cases/pay.md'))
  assert.throws(() => knowledgeAction(other, { id, action: 'edit', body: '替换' }))
  const root = workspace(t)
  assert.ok(distill(root, info).ok)
  mkdirSync(join(root, '.workbench/evolution'))
  const file = join(root, '.workbench/evolution/feedback.json')
  writeFileSync(file, '{}')
  assert.throws(() => feedback(root, { id, action: 'wrong' }), /未覆盖/)
  assert.equal(read(file), '{}')
  linkSync(note, join(root, '.workbench/playbooks/pay.md'))
  assert.throws(() => library(root))
  assert.equal(read(note), '手写资料')
})
