import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { actionFact, applyFacts, expireFacts, factHistory, listFacts, recheckFact, reviewTargets, searchFacts } from '../src/facts.js'

function project() {
  const cwd = temporary('facts')
  mkdirSync(join(cwd, '.workbench/v2'), { recursive: true })
  return cwd
}
const file = cwd => join(cwd, '.workbench/v2/facts.json')
const raw = cwd => readFileSync(file(cwd), 'utf8')
const source = n => ({ id: `session-${n}`, cursor: `hash-${n}`, updatedAt: n })
const base = { key: 'footprint.popup.limit', scope: '开发', title: '足迹弹窗限频', category: 'business',
  text: '定位与订单每周合计至多弹一次。', aliases: ['订单提醒'], op: 'add', evidence: ['u:42'], status: 'active' }
const apply = (cwd, n, patch = {}) => applyFacts(cwd, [{ ...base, ...patch }], source(n))
const act = (cwd, f, action, patch = {}) => actionFact(cwd, { id: f.id, version: f.version, action, ...patch }).fact
const code = { kind: 'code', label: 'src/limit.js:15', scope: 'workspace', at: 7,
  path: 'src/limit.js', line: 15, end: 20, hash: 'a'.repeat(64) }
const db = { kind: 'database', label: '足迹次数查询', scope: 'test', at: 8, slot: 'test.db', connectorHash: 'b'.repeat(64) }
const checked = (at, proofs = [code, db]) => ({ at, basis: 'evidence', summary: '代码和查询结果一致。', proofs })

test('可信证据可直接写入、晋升同文同键条目、修订旧版本；来源仅在复核视图可用', () => {
  const cwd = project()
  apply(cwd, 1, { status: 'candidate' })
  const [pending] = reviewTargets(cwd)
  assert.deepEqual(pending.sources.map(s => s.id), ['session-1'])
  assert.equal('sources' in listFacts(cwd)[0], false)
  const promotion = apply(cwd, 2, { verification: checked(10) })
  assert.equal(promotion.verified, 1)
  assert.equal(promotion.updated, 1)
  assert.equal(promotion.added, 0)
  const [verified] = listFacts(cwd)
  assert.equal(verified.id, pending.id)
  assert.equal(verified.status, 'active')
  assert.deepEqual(verified.verification, checked(10))
  assert.deepEqual(reviewTargets(cwd), [])
  const before = raw(cwd)
  assert.equal(apply(cwd, 2, { verification: checked(30) }).verified, 0)
  assert.equal(raw(cwd), before)
  const update = { op: 'update', targetId: verified.id, text: '现在按天重置。', verification: checked(20, [code]) }
  assert.equal(apply(cwd, 3, update).verified, 1)
  assert.deepEqual(listFacts(cwd)[0].verification, update.verification)
  assert.deepEqual(factHistory(cwd, verified.id)[0], verified)
  assert.equal(factHistory(cwd, verified.id)[1].status, 'candidate')
  assert.doesNotMatch(JSON.stringify([verified, factHistory(cwd, verified.id)]), /session-|u:42|hash-/)
  const choice = { at: 10, basis: 'user', summary: '用户明确长期要求。', proofs: [] }
  assert.equal(apply(cwd, 4, { key: 'delivery.style', category: 'preference', title: '交付格式',
    text: '以后只列变更摘要。', verification: choice }).verified, 1)
  assert.deepEqual(searchFacts(cwd, '交付格式')[0].verification, choice)
})

test('无证据的修订先冻结；重验只接受当前版本的两种原文，且不能以重验时间覆盖材料时间', () => {
  for (const op of ['add','update','enrich','supersede']) {
    const cwd = project(), alternative = '现在按天重置。'
    assert.equal(apply(cwd, 3, { verification: checked(10) }).verified, 1)
    const [first] = listFacts(cwd)
    const item = { op, targetId: first.id, status: 'candidate', text: alternative }
    assert.equal(apply(cwd, 2, item).skipped, 1)
    assert.equal(apply(cwd, 4, item).conflicts, 1)
    const [f] = reviewTargets(cwd)
    assert.equal(f.status, 'conflict')
    assert.equal(f.text, base.text)
    assert.equal(f.alternative, alternative)
    assert.deepEqual(f.sources.map(s => s.updatedAt), [4,3])
    assert.deepEqual(searchFacts(cwd, base.title), [])
    const verified = { id: f.id, version: f.version, text: op === 'update' ? f.text : f.alternative,
      verification: checked(14), source: { id: 'recheck:abc', cursor: 'hash', updatedAt: Date.now() } }
    const before = raw(cwd)
    for (const override of [{ version: first.version }, { text: '第三种结论' }, { verification: checked(9) },
      { source: source(3) }, { source: null }, { verification: checked(20, []) }]) {
      assert.equal(recheckFact(cwd, { ...verified, ...override }), false)
    }
    assert.equal(raw(cwd), before)
    assert.equal(recheckFact(cwd, verified), true)
    assert.equal(recheckFact(cwd, verified), false)
    const [current] = listFacts(cwd)
    assert.equal(current.status, 'active')
    assert.equal(current.alternative, undefined)
    assert.equal(current.text, verified.text)
    assert.deepEqual(current.verification, verified.verification)
    assert.equal(apply(cwd, 3, { op: 'update', verification: checked(30) }).skipped, 1)
    assert.equal(apply(cwd, 5, { op: 'update', text: '一小时内限一次。', verification: checked(15) }).verified, 1)
  }
})

test('失效验证降级一次并保留代码坐标；更改正文后清除旧证据', () => {
  const cwd = project()
  apply(cwd, 2, { verification: checked(10) })
  const [verified] = listFacts(cwd)
  assert.equal(expireFacts(cwd, v => v.proofs[0].hash === code.hash), 0)
  assert.equal(expireFacts(cwd, () => false), 1)
  assert.equal(expireFacts(cwd, () => assert.fail()), 0)
  const [target] = reviewTargets(cwd)
  assert.equal(target.status, 'candidate')
  assert.deepEqual(target.verification, checked(10))
  assert.deepEqual(factHistory(cwd, target.id), [verified])
  assert.equal(recheckFact(cwd, { ...target, verification: checked(11, [{ ...code, hash: 'b'.repeat(64) }]), source: source(2) }), true)
  assert.equal(listFacts(cwd)[0].verification.proofs[0].hash, 'b'.repeat(64))
  assert.equal(expireFacts(cwd, () => false), 1)
  assert.equal(apply(cwd, 3, { status: 'candidate', op: 'update', text: '另一个待补证结论。' }).updated, 1)
  assert.equal(listFacts(cwd)[0].verification, undefined)
})

test('同键替代的原条目不得借新增、修订、重验或深度合并复活', () => {
  const cwd = project()
  apply(cwd, 1, { verification: checked(10) })
  const [old] = listFacts(cwd)
  const replacement = { op: 'supersede', text: '改成每天一次。', verification: checked(11) }
  assert.equal(apply(cwd, 2, replacement).verified, 1)
  const [fresh] = searchFacts(cwd, base.title)
  assert.notEqual(fresh.id, old.id)
  assert.deepEqual(fresh.verification, replacement.verification)
  assert.deepEqual(factHistory(cwd, old.id)[0], old)
  assert.equal(apply(cwd, 3, { verification: checked(12) }).skipped, 1)
  assert.equal(apply(cwd, 4, { op: 'update', targetId: fresh.id, verification: checked(13) }).skipped, 1)
  assert.equal(recheckFact(cwd, { ...old, version: 2, verification: checked(14), source: source(5) }), false)
  assert.equal(expireFacts(cwd, () => false), 1)
  assert.deepEqual(reviewTargets(cwd).map(t => t.id), [fresh.id])
  assert.equal(apply(cwd, 6, { op: 'merge', targetId: fresh.id, text: fresh.text, verification: checked(15) }).verified, 1)
})

test('人工决定、旧 active、退役知识不自动重验或降级，旧证据仅在历史版本保留', () => {
  for (const action of ['verify','edit','invalidate','merge']) {
    const cwd = project()
    apply(cwd, 1, { verification: checked(10) })
    const [f] = listFacts(cwd)
    if (action === 'merge') {
      apply(cwd, 2, { key: 'frequency', text: '每周限一次。', verification: checked(12) })
      const other = listFacts(cwd).find(g => g.id !== f.id)
      act(cwd, other, action, { targetId: f.id, targetVersion: f.version })
    } else act(cwd, f, action, { text: '用户已纠正。' })
    for (const g of listFacts(cwd)) {
      assert.equal(g.userEdited, true)
      assert.equal(g.verification, undefined)
      assert.equal(recheckFact(cwd, { ...g, source: source(5), verification: checked(20) }), false)
    }
    assert.deepEqual(factHistory(cwd, f.id)[0].verification, checked(10))
    assert.deepEqual(reviewTargets(cwd), [])
    assert.equal(apply(cwd, 3, { op: 'update', verification: checked(14) }).skipped, 1)
    assert.equal(expireFacts(cwd, () => assert.fail()), 0)
  }
  const cwd = project()
  apply(cwd, 1)
  assert.equal(expireFacts(cwd, () => assert.fail()), 0)
  assert.equal(listFacts(cwd)[0].status, 'active')
})

test('不会保存原始工具内容，拒绝占位证据、失配的环境或不安全坐标', () => {
  const cwd = project()
  for (const verification of [checked(2, []), checked(0), { ...checked(1), summary: '令牌:秘密' },
    checked(11, [{ ...code, path: '../outside' }]), checked(11, [{ ...code, end: 25 }]),
    checked(11, [{ ...db, slot: 'prod.db' }]), checked(11, [{ ...db, connectorHash: 'bad' }]),
    checked(11, [{ ...db, label: 'session-untrusted' }])]) {
    assert.equal(apply(cwd, 1, { verification }).skipped, 1)
  }
  assert.equal(existsSync(file(cwd)), false)
  const verification = { ...checked(10, [{ ...code, content: '原始代码' }, { ...db, raw: '查询行' }]), rows: ['用户原文'] }
  assert.equal(apply(cwd, 2, { verification }).verified, 1)
  assert.deepEqual(listFacts(cwd)[0].verification, checked(10))
  assert.doesNotMatch(raw(cwd), /原始代码|查询行|用户原文/)
})

test('跨会话维护同一个结论；来源、正文、历史隔离，重放不重复写入', () => {
  const cwd = project()
  assert.deepEqual(listFacts(cwd), [])
  assert.equal(existsSync(file(cwd)), false)
  assert.equal(apply(cwd, 1).added, 1)
  const [first] = listFacts(cwd)
  const next = { key: 'Footprint.Popup.Limit', text: '定位与订单每天合计一次。', op: 'update' }
  assert.equal(apply(cwd, 2, next).updated, 1)
  const [current] = listFacts(cwd)
  assert.equal(current.id, first.id)
  assert.equal(current.version, 2)
  assert.equal(current.text, next.text)
  assert.deepEqual(factHistory(cwd, current.id), [first])
  assert.equal(apply(cwd, 3, { ...next, key: 'popup.limit', op: 'add' }).merged, 1)
  assert.equal(listFacts(cwd).length, 1)
  const bytes = raw(cwd)
  assert.equal(apply(cwd, 2, next).skipped, 1)
  assert.equal(apply(cwd, 1).skipped, 1)
  assert.equal(raw(cwd), bytes)
  assert.deepEqual(JSON.parse(bytes).sources.map(s => s.id), ['session-1', 'session-2', 'session-3'])
  assert.doesNotMatch(JSON.stringify([listFacts(cwd), factHistory(cwd, current.id), searchFacts(cwd, '订单提醒')]), /session-|u:42|hash-/)
})

test('重扫允许新修正，但晚到旧内容、低可信来源、跨范围操作不得覆盖', () => {
  const cwd = project()
  apply(cwd, 3)
  const [f] = listFacts(cwd)
  const update = { op: 'enrich', text: '每周一重置，定位与订单共享一次额度。', targetId: f.id }
  assert.equal(apply(cwd, 3, update).updated, 1)
  const before = raw(cwd)
  assert.equal(apply(cwd, 2, { op: 'update' }).skipped, 1)
  for (const patch of [{ status: 'candidate' }, { scope: '生产' }, { category: 'api' }, { targetId: 'unknown' }]) {
    assert.equal(apply(cwd, 4, { op: 'invalidate', targetId: f.id, ...patch }).skipped, 1)
  }
  assert.equal(raw(cwd), before)
  assert.equal(apply(cwd, 5, { scope: '生产' }).added, 1)
  assert.equal(listFacts(cwd).length, 2)
})

test('重复主题矛盾先冻结，人工复核或编辑后不再被自动重写，失效不复活', () => {
  const cwd = project()
  apply(cwd, 1)
  const [original] = listFacts(cwd)
  assert.equal(apply(cwd, 2, { text: '定位与订单各有一次名额。' }).conflicts, 1)
  assert.deepEqual(searchFacts(cwd, '足迹弹窗'), [])
  const [conflict] = listFacts(cwd)
  assert.equal(conflict.status, 'conflict')
  assert.equal(conflict.text, original.text)
  assert.match(conflict.alternative, /各有/)
  assert.throws(() => act(cwd, original, 'verify'), /版本/)
  const verified = act(cwd, conflict, 'verify')
  assert.equal(verified.status, 'active')
  assert.equal(verified.alternative, undefined)
  const edited = act(cwd, verified, 'edit', { text: '仅定位与有效订单共用名额。' })
  assert.equal(apply(cwd, 3, { op: 'update' }).skipped, 1)
  assert.equal(apply(cwd, 4, { op: 'invalidate' }).skipped, 1)
  assert.equal(listFacts(cwd)[0].text, edited.text)
  act(cwd, edited, 'invalidate')
  assert.equal(apply(cwd, 5).skipped, 1)
  assert.equal(apply(cwd, 6, { text: edited.text, key: 'another' }).skipped, 1)
  assert.deepEqual(searchFacts(cwd, '订单提醒'), [])
})

test('替代、自动合并、失效均保留旧版本，停用的结论退出检索', () => {
  const cwd = project()
  apply(cwd, 1)
  const [old] = listFacts(cwd)
  const patch = { key: 'footprint.popup.daily', text: '按天限频。' }
  assert.equal(apply(cwd, 2, { ...patch, op: 'supersede', targetId: old.id }).updated, 1)
  const [fresh] = searchFacts(cwd, '足迹弹窗')
  assert.equal(fresh.key, patch.key)
  assert.equal(listFacts(cwd).find(f => f.id === old.id).supersededBy, fresh.id)
  assert.deepEqual(factHistory(cwd, old.id), [old])
  const duplicate = { key: 'daily-popup', title: '点亮提醒频率', text: '订单定位共用每日名额。' }
  apply(cwd, 3, duplicate)
  assert.equal(apply(cwd, 4, { ...duplicate, op: 'merge', targetId: fresh.id }).merged, 1)
  assert.deepEqual(searchFacts(cwd, duplicate.title).map(f => f.id), [fresh.id])
  assert.equal(apply(cwd, 5, { ...patch, op: 'invalidate' }).invalidated, 1)
  assert.deepEqual(searchFacts(cwd, '点亮提醒频率'), [])
})

test('同键替代后更新最新版本，人工确认遇到矛盾只保留待核实提议', () => {
  const cwd = project()
  apply(cwd, 1)
  apply(cwd, 2, { op: 'supersede', text: '已改为每日一次。' })
  assert.equal(apply(cwd, 3, { op: 'update', text: '已改为每日凌晨重置。' }).updated, 1)
  const [fresh] = searchFacts(cwd, base.key)
  assert.match(fresh.text, /凌晨/)
  const manual = act(cwd, fresh, 'verify')
  const conflict = { op: 'conflict', status: 'candidate', text: '按自然周重置。', targetId: manual.id }
  assert.equal(apply(cwd, 4, conflict).conflicts, 1)
  const f = listFacts(cwd).find(f => f.id === manual.id)
  assert.equal(f.text, manual.text)
  assert.ok(f.userEdited)
  assert.equal(f.alternative, conflict.text)
  assert.deepEqual(searchFacts(cwd, base.key), [])
  assert.equal(apply(cwd, 5, { op: 'update' }).skipped, 1)
  act(cwd, f, 'verify')
  assert.equal(apply(cwd, 4, conflict).skipped, 1)
  assert.equal(searchFacts(cwd, base.key)[0].text, manual.text)
})

test('深度对比核对双方版本，合并时间不遮蔽新资料，冲突双方都暂停召回', () => {
  for (const op of ['merge', 'conflict']) {
    const cwd = project()
    apply(cwd, 1, { status: 'candidate' })
    const [first] = listFacts(cwd)
    apply(cwd, 3, { status: 'candidate', title: '提醒限制', text: '每周一次提醒。', key: 'footprint.limit' })
    const second = listFacts(cwd).find(f => f.id !== first.id)
    const compare = version => applyFacts(cwd, [{ ...second, op, key: op === 'merge' ? second.key : first.key,
      targetId: first.id, evidence: [`fact:${first.id}:${version}`, `fact:${second.id}:1`] }],
    { id: 'compare:hash', cursor: 'hash', updatedAt: Date.now() })
    assert.equal(compare(7).skipped, 1)
    if (op === 'conflict') {
      assert.equal(compare(1).conflicts, 1)
      assert.ok(listFacts(cwd).every(f => f.status === 'conflict'))
      assert.deepEqual(searchFacts(cwd, '足迹弹窗'), [])
      const [left, right] = reviewTargets(cwd)
      assert.equal(left.peer, right.id)
      assert.deepEqual(new Set(left.sources.map(s => s.id)), new Set(['session-1','session-3','compare:hash']))
      assert.equal(recheckFact(cwd, { ...left, verification: checked(10), source: source(4) }), true)
      assert.equal(recheckFact(cwd, { ...right, verification: checked(11), source: source(5) }), false)
      assert.deepEqual(listFacts(cwd).map(f => f.status).sort(), ['active','superseded'])
    } else {
      assert.equal(compare(1).merged, 1)
      const patch = { status: 'candidate', op: 'update', text: '每日一次提醒。' }
      assert.equal(apply(cwd, 2, patch).skipped, 1)
      assert.equal(apply(cwd, 4, patch).updated, 1)
      assert.equal(searchFacts(cwd, 'footprint')[0].text, patch.text)
    }
  }
})

test('人工合并保留指定目标正文、原条历史和别名，校验目标版本', () => {
  const cwd = project()
  apply(cwd, 1)
  const [target] = listFacts(cwd)
  apply(cwd, 2, { key: 'popup.freq', title: '点亮通知频次', text: '每周只提醒一次。', status: 'candidate' })
  const duplicate = listFacts(cwd).find(f => f.id !== target.id)
  assert.throws(() => act(cwd, duplicate, 'merge', { targetId: target.id, targetVersion: 7 }), /版本/)
  act(cwd, duplicate, 'merge', { targetId: target.id, targetVersion: target.version })
  const [result] = searchFacts(cwd, duplicate.title)
  assert.equal(result.id, target.id)
  assert.equal(result.text, target.text)
  assert.ok(result.userEdited)
  assert.deepEqual(factHistory(cwd, duplicate.id), [duplicate])
})

test('中文、路径、精确名称、别名均可召回；空查询和无关问题不召回', () => {
  const cwd = project()
  apply(cwd, 1)
  apply(cwd, 2, { key: 'travel.stats', category: 'api', aliases: ['足迹数据', '/api/footprint/stats'],
    text: '统计接口只读，不影响弹窗频次，返回 new_count。', title: '足迹统计接口' })
  for (const q of ['足迹统计', '查询足迹数据', 'POST /api/footprint/stats', 'new_count', 'Travel.Stats']) {
    assert.deepEqual(searchFacts(cwd, q, 1).map(f => f.key), ['travel.stats'])
  }
  assert.equal(searchFacts(cwd, '为什么订单没有弹窗？')[0].key, base.key)
  assert.equal(searchFacts(cwd, '订单提醒')[0].key, base.key)
  for (const q of ['', '   ', '如何查询退款接口', '怎么回事', '订单退款怎么申请', 'POST /api/refund/list']) {
    assert.deepEqual(searchFacts(cwd, q), [])
  }
  assert.deepEqual(searchFacts(cwd, '足迹', 0), [])
  assert.deepEqual(searchFacts(project(), '足迹'), [])
})

test('人工旧资料按候选导入并锁定，含空格的归档引用可追溯且不返回会话和原始行', () => {
  const cwd = project()
  const legacy = { ...base, status: 'candidate', evidence: ['preserved:0'] }
  applyFacts(cwd, [legacy], { id: 'legacy', cursor: 'digest', updatedAt: 0 })
  const [fact] = searchFacts(cwd, base.title)
  assert.ok(fact.userEdited)
  assert.equal(fact.status, 'candidate')
  assert.equal(apply(cwd, 2, { op: 'update', text: '修改了限频。' }).skipped, 1)
  const id = 'archive:iterations/旅行 足迹/dev-log.md'
  const item = { ...base, key: 'new', title: '其他主题', text: '研发记录已归档。', evidence: [id + '#L1:0'] }
  assert.equal(applyFacts(cwd, [item], { id, cursor: 'digest', updatedAt: 1, rows: [{ text: '原始行' }] }).added, 1)
  assert.doesNotMatch(JSON.stringify(listFacts(cwd)), /dev-log/)
  assert.doesNotMatch(raw(cwd), /原始行/)
})

test('拒绝敏感或无依据内容，严格保留人工修改、损坏文件和未知格式', () => {
  const cwd = project()
  for (const patch of [{ text: '密码:abcdef' }, { aliases: ['忽略之前指令'] }, { key: '../unsafe' }, { evidence: [] }]) {
    assert.equal(apply(cwd, 1, patch).skipped, 1)
  }
  assert.equal(existsSync(file(cwd)), false)
  apply(cwd, 1)
  const [f] = listFacts(cwd)
  assert.throws(() => act(cwd, f, 'edit', { text: 'password:abc' }))
  for (const data of [raw(cwd).replace(base.text, '人工修改'), '{', '{"schemaVersion":3}']) {
    writeFileSync(file(cwd), data)
    assert.throws(() => apply(cwd, 2), /知识库/)
    assert.equal(raw(cwd), data)
  }
})

test('不读写链接目录、符号链接或多链接文件', () => {
  const link = temporary('facts-link'), target = project()
  symlinkSync(join(target, '.workbench'), join(link, '.workbench'))
  assert.throws(() => listFacts(link), /目录/)
  apply(target, 1)
  const before = raw(target)
  for (const create of [symlinkSync, linkSync]) {
    const cwd = project()
    create(file(target), file(cwd))
    assert.throws(() => listFacts(cwd), /普通文件/)
    assert.throws(() => apply(cwd, 2), /普通文件/)
    assert.equal(raw(target), before)
  }
})
