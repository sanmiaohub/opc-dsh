import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const client = runInNewContext(`${source}\nopcClient`, { AbortController })
const { knowledgeMode, filterFacts, factArgs } = client()
const item = { id: 'fact-A', title: '点亮弹窗', category: 'business', scope: 'App', key: 'footprint.popup',
  status: 'candidate', version: 2, text: '首页与总览共享频率', aliases: ['订单点亮'] }
const target = { ...item, id: 'fact-B', status: 'active', version: 3, scope: 'app' }

test('旧版保持任务复盘，只有 V2 就绪才展示工作区，异常状态不回落旧版', () => {
  for (const version of [0, 1]) assert.equal(knowledgeMode({ version, ready: false }), 'legacy')
  assert.equal(knowledgeMode({ version: 2, ready: true }), 'workspace')
  assert.equal(knowledgeMode({ version: 2, ready: false, canRestore: true, needsConsent: true }), 'consent')
  assert.equal(knowledgeMode({ version: 2, ready: false, warning: 'corrupt', needsConsent: true }), 'blocked')
  for (const migration of [{ version: 2, ready: false, interrupted: true }, { version: 0, warning: 'bad schema' },
    { version: 2 }, { version: 3, ready: true }, { version: 1, ready: true }]) assert.equal(knowledgeMode(migration), 'blocked')
})

test('项目知识按正文、键、范围及别名组合筛选，允许专门查看冲突或历史失效项', () => {
  const conflict = { ...item, status: 'conflict', alternative: '冲突方案' }
  const archived = [{ ...item, status: 'superseded' }, { ...item, status: 'invalid' }]
  const facts = [item, target, conflict, ...archived]
  assert.deepEqual(filterFacts(facts, {}), [item, target, conflict])
  assert.deepEqual(filterFacts(facts, { query: '总览 FOOTPRINT  app 订单', status: 'candidate', category: 'business' }), [item])
  assert.deepEqual(filterFacts(facts, { query: '方案' }), [conflict])
  assert.deepEqual(filterFacts(facts, { category: 'api' }), [])
  assert.deepEqual(filterFacts(facts, { status: 'invalid' }), [archived[1]])
  assert.deepEqual(filterFacts(facts, { status: '' }), facts)
})

test('迁移说明区分未选模型、手动、自动增量和每日深度策略，重跑历史另行确认', () => {
  const { migrationPlan } = client()
  const t = zh => zh, settings = { model: 'M', provider: 'P', limit: 3 }
  assert.match(migrationPlan({}, true, t), /等待配置模型/)
  assert.match(migrationPlan(settings, false, t), /手动发起增量/)
  assert.match(migrationPlan(settings, true, t), /每日深度复盘/)
  const plan = migrationPlan({ ...settings, incremental: true }, true, t)
  for (const label of ['P / M', '最多 3 次', '自动增量复盘', '每日深度复盘']) assert.ok(plan.includes(label))
  assert.match(source, /if \(full && !window\.confirm\([^\n]+return\s+const args = reviewArgs[^\n]+\s+if \(full\) args\.full = true/)
})

test('编辑绑定草稿原版本，空白、超长、原文变更或停用后不可保存', () => {
  const edit = { original: item.text, version: 2, text: '  确认\n共享  ' }
  assert.deepEqual({ ...factArgs(item, 'edit', edit) }, { id: item.id, action: 'edit', version: 2, text: '确认 共享' })
  for (const patch of [{ text: '   ' }, { text: item.text }, { text: 'X'.repeat(2001) }, { version: 1 }, { original: '过时' }])
    assert.equal(factArgs(item, 'edit', { ...edit, ...patch }), null)
  for (const status of ['invalid', 'superseded']) assert.equal(factArgs({ ...item, status }, 'edit', edit), null)
  for (const action of ['verify', 'invalidate']) assert.deepEqual({ ...factArgs(item, action, edit) }, { action, id: item.id, version: 2 })
})

test('合并提交两端版本，拒绝跨范围、跨分类、冲突目标和自合并', () => {
  assert.deepEqual({ ...factArgs(item, 'merge', null, target) }, { id: item.id, version: 2, action: 'merge', targetId: target.id, targetVersion: 3 })
  for (const patch of [{ scope: 'web' }, { category: 'api' }, { status: 'conflict' }, { status: 'invalid' }, { id: item.id }])
    assert.equal(factArgs(item, 'merge', null, { ...target, ...patch }), null)
})

test('迁移携带确认、项目和设置校验，回退单独确认；本地扫描不发送复盘参数', async () => {
  const methods = []
  const { reviewArgs, call } = client(async (_, req) => {
    methods.push(JSON.parse(req.body))
    return Response.json({ ok: true, result: { ok: true } })
  })
  const settings = { model: 'model', provider: 'provider', limit: 7 }
  const snap = { daily: true, evolution: { settings } }
  await call('migrateKnowledge', reviewArgs(snap, 'migrateKnowledge', { confirm: true }), '/saved')
  await call('consolidateNow', undefined, '/saved')
  await call('restoreKnowledge', { confirm: true }, '/saved')
  assert.deepEqual(methods, [
    { workspace: '/saved', method: 'migrateKnowledge', args: { confirm: true, expectedSettings: settings, expectedDaily: true } },
    { workspace: '/saved', method: 'consolidateNow' },
    { workspace: '/saved', method: 'restoreKnowledge', args: { confirm: true } },
  ])
  assert.match(source, /if \(!window\.confirm\(\[root, backup, plan, modelNotice\(t\)[^\n]+return\s+run\(migrate, 'migrateKnowledge'/)
  assert.match(source, /Charges cannot be reversed\.[^\n]+return\s+run\(restore, 'restoreKnowledge'/)
  for (const label of ['本项目所有会话', '按模型计费', '扫描待办（不调用模型）', '仅本次运行', '不代表模型已引用或验证']) assert.ok(source.includes(label))
})
