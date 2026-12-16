import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { temporary } from './temp.js'
import { saveReview, reviewAction, history, memoryContext } from '../src/memory.js'

const save = (cwd, ...changes) => saveReview(cwd, { auto: true, summary: '独立验证', changes })
const pref = (text, ref = 'task/s#user:1') => ({ type: 'preference', text, taskId: 'task', explicit: true,
  evidence: [ref], sourceTexts: [text] })
const act = (cwd, r, action, index = 0) => reviewAction(cwd, { reviewId: r.id, id: r.changes[index].id, action })
const ledger = cwd => join(cwd, '.workbench/evolution/memory.json')

test('相反偏好待确认；人工应用前先解除旧偏好，非冲突维度仍可共存', () => {
  const cwd = temporary('pref')
  const old = save(cwd, pref('分析回复先说明证据，最后再说结论。'))
  act(cwd, old, 'apply')
  const next = save(cwd, pref('以后请先说结论。', 'task/s#user:2'))
  assert.equal(next.changes[0].status, 'pending')
  assert.throws(() => act(cwd, next, 'apply'), /冲突.*回滚/)
  assert.equal(history(cwd)[0].changes[0].status, 'pending')
  assert.doesNotMatch(memoryContext(cwd, 'analysis'), /先说明结论/)
  act(cwd, old, 'rollback')
  act(cwd, next, 'apply')
  assert.equal(save(cwd, pref('回复简洁')).changes[0].status, 'applied')
  assert.match(memoryContext(cwd, 'analysis'), /以后请先说结论/)
  assert.doesNotMatch(memoryContext(cwd, 'analysis'), /先说明证据/)
})

test('同批互斥偏好和无法判别的既有偏好都不自动覆盖', () => {
  const cwd = temporary('samebatch')
  const r = save(cwd, pref('以后先说结论'), pref('今后请最后再说结论'))
  assert.deepEqual(r.changes.map(c => c.status), ['pending','pending'])
  act(cwd, r, 'apply')
  assert.throws(() => act(cwd, r, 'apply', 1), /冲突/)
  const other = temporary('unknown-pref')
  act(other, save(other, pref('沿用之前的格式')), 'apply')
  assert.equal(save(other, pref('以后先说结论')).changes[0].status, 'pending')
})

test('流程自动应用要求佐证同一主题、任务类型且非反向；偏好必须来自明确原文', () => {
  const rule = { type: 'iteration', taskKind: 'iteration', text: '核对异步消费者与队列配置', evidence: ['task/s#user:1'] }
  for (const c of [rule, { ...rule, sourceTexts: ['修改页脚'] }, { ...rule, sourceTexts: ['不需要队列'] },
    { ...rule, sourceTexts: ['复用队列'], taskKind: 'analysis' },
    { ...pref('以后先说结论'), sourceTexts: ['简洁回复'] }, { ...pref('以后先说结论'), explicit: false }]) {
    const cwd = temporary('unsupported')
    assert.equal(save(cwd, c).changes[0].status, 'pending')
    assert.equal(memoryContext(cwd, 'iteration'), '')
  }
  const cwd = temporary('supported')
  const r = save(cwd, { ...rule, sourceTexts: ['检查队列，示例来源不得入账'] })
  assert.match(memoryContext(cwd, 'iteration'), /消费者/)
  assert.doesNotMatch(readFileSync(ledger(cwd), 'utf8'), /示例来源不得入账|sourceTexts/)
  assert.deepEqual(history(cwd), [r])
  delete r.changes[0].sourceVerified
  const db = JSON.parse(readFileSync(ledger(cwd), 'utf8'))
  db.reviews = [r]
  writeFileSync(ledger(cwd), JSON.stringify(db))
  assert.equal(memoryContext(cwd, 'iteration'), '')
  assert.equal(act(cwd, r, 'rollback').changes[0].status, 'rolledback')
})

test('已回滚模板相同出处继续去重，新出处无论是否改写均进入待确认', () => {
  for (const text of ['以后请先说结论。', '今后分析报告必须结论先行。']) {
    const cwd = temporary('relearn')
    const r = save(cwd, pref('以后请先说结论。'))
    act(cwd, r, 'rollback')
    assert.equal(save(cwd, pref(text)).duplicates, 1)
    const fresh = pref(text, 'task/s#user:12')
    const again = save(cwd, fresh)
    assert.equal(again.changes[0].status, 'pending')
    assert.equal(memoryContext(cwd, 'analysis'), '')
    assert.equal(save(cwd, fresh).duplicates, 1)
    assert.equal(save(cwd, pref('始终结论优先', 'task/s#user:12')).duplicates, 1)
    act(cwd, again, 'apply')
    assert.ok(memoryContext(cwd, 'analysis').includes(text))
  }
})

test('旧账本中并存的相反人工偏好只注入一条，未删除其余记录', () => {
  const cwd = temporary('legacy-conflict')
  const r = save(cwd, pref('先说明证据，最后再列结论'), pref('先列结论，再说证据'))
  mkdirSync(join(cwd, '.workbench/preferences'))
  const db = JSON.parse(readFileSync(ledger(cwd), 'utf8'))
  for (const c of db.reviews[0].changes) {
    Object.assign(c, { status: 'applied', approved: true })
    const path = join(cwd, `.workbench/preferences/${c.id}.json`)
    const body = { id: c.id, type: c.type, text: c.text, evidence: c.evidence }
    writeFileSync(path, JSON.stringify(body, null, 2) + '\n')
  }
  writeFileSync(ledger(cwd), JSON.stringify(db))
  const text = memoryContext(cwd, 'analysis')
  assert.equal(r.changes.filter(c => text.includes(c.text)).length, 1)
  assert.equal(history(cwd)[0].changes.length, 2)
})
