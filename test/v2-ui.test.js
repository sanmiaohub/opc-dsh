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

test('清空重建确认绑定知识版本、模型、日程和费用，明确包含人工知识', () => {
  const { rebuildPlan } = client(), t = zh => zh
  const settings = { model: 'M', provider: 'P', limit: 2 }
  const snap = { daily: true, evolution: { settings }, v2: { rebuildRevision: 'rev', evidence: true,
    facts: [item, { ...target, userEdited: true }], runtime: { calls: 1, runs: [{}] } } }
  const plan = rebuildPlan(snap, 0, t)
  assert.match(plan.scope, /2 条知识（含 1 条人工编辑）/); assert.match(plan.cost, /P \/ M.*1\/2/)
  assert.match(plan.evidence, /代码/)
  assert.deepEqual({ ...plan.args }, { confirm: true, revision: 'rev', expectedSettings: settings, expectedDaily: true })
  assert.equal(rebuildPlan(snap, 1, t).args, undefined)
  snap.v2.runtime.calls = 2; assert.match(rebuildPlan(snap, 0, t).reason, /额度/)
  snap.evolution.job = { running: true }; assert.equal(rebuildPlan(snap, 0, t).args, undefined)
})

test('编辑绑定草稿原版本，空白、超长、原文变更或停用后不可保存', () => {
  const edit = { original: item.text, version: 2, text: '  确认\n共享  ' }
  assert.deepEqual({ ...factArgs(item, 'edit', edit) }, { id: item.id, action: 'edit', version: 2, text: '确认 共享' })
  for (const patch of [{ text: '   ' }, { text: item.text }, { text: 'X'.repeat(2001) }, { version: 1 }, { original: '过时' }])
    assert.equal(factArgs(item, 'edit', { ...edit, ...patch }), null)
  for (const status of ['invalid', 'superseded']) assert.equal(factArgs({ ...item, status }, 'edit', edit), null)
  assert.deepEqual({ ...factArgs(item, 'invalidate') }, { action: 'invalidate', id: item.id, version: 2 })
  assert.equal(factArgs(item, 'verify'), null)
  assert.doesNotMatch(source, /核实正文|Verify text|action\('verify'/)
})

test('V2 按公开字段展示和检索验证依据，不把人工纠正、旧版条目或缺少证明的结论称为自动验证', () => {
  const { verificationInfo } = client()
  const zh = text => text, en = (_, text) => text
  const proofs = ['code', 'schema', 'database', 'redis', 'log'].map((kind, i) => ({
    kind, at: 80 + i, label: `来源${i}`, scope: i === 0 ? 'workspace' : i % 2 ? 'prod' : 'test', hash: 'private', path: 'private',
  }))
  const verification = { at: 100, basis: 'evidence', summary: '规则与记录一致', proofs }
  const fact = { ...target, verification }
  const info = verificationInfo(fact, zh)
  assert.equal(info.basis, '已自动验证')
  assert.equal(info.at, 100)
  assert.equal(info.summary, verification.summary)
  assert.deepEqual(Array.from(info.proofs, p => p.label), ['代码 · 工作区 · 来源0','表结构 · 生产环境 · 来源1','数据库 · 测试环境 · 来源2','Redis · 生产环境 · 来源3','日志 · 测试环境 · 来源4'])
  assert.deepEqual(Array.from(info.proofs, p => p.at), [80, 81, 82, 83, 84])
  assert.match(info.proofs[0].freshness, /代码/)
  assert.match(info.proofs[1].freshness, /7 天/)
  for (const proof of info.proofs.slice(2)) assert.match(proof.freshness, /24 小时/)
  const english = verificationInfo(fact, en)
  assert.match(english.proofs[0].label, /Code · Workspace/)
  assert.match(english.proofs[1].freshness, /7 days/)
  assert.match(english.proofs[2].freshness, /24 hours/)
  assert.match(source, /验证时间.*date\(info.at\)/)
  assert.match(source, /历史观测时间.*date\(p.at\)/)
  assert.doesNotMatch(JSON.stringify(info), /private/)
  assert.deepEqual(filterFacts([fact, item], { query: '来源1 一致' }), [fact])
  assert.deepEqual(filterFacts([fact], { query: 'private' }), [])
  assert.equal(verificationInfo(target, zh), null)
  assert.equal(verificationInfo({ ...fact, userEdited: true }, zh), null)
  assert.equal(verificationInfo({ ...fact, status: 'candidate' }, zh).basis, '历史证据')
  assert.equal(verificationInfo({ ...fact, stale: true }, zh).basis, '历史证据')
  assert.match(source, /item\.stale \?\s+pill\(snap\.v2\.evidence .*原证据已失效.*证据验证已关闭/)
  assert.equal(verificationInfo({ ...target, verification: { ...verification, proofs: [] } }, zh), null)
  assert.match(verificationInfo({ ...target, verification: { ...verification, proofs: [], basis: 'user' } }, zh).basis, /长期偏好/)
  assert.match(source, /r\.verified.*r\.expired/)
  assert.match(source, /r\.single \? t\('单条重新分析'.*r\.deep \? t\('深度复盘'/)
})

test('证据验证单独开启，双语授权列明范围、模型、历史处理及费用；关闭不要求再次授权', () => {
  const { evidenceConsent, reviewArgs } = client()
  const snap = { workspace: '/project', daily: true, evolution: { settings: { provider: 'P', model: 'M', limit: 5 } } }
  const zh = evidenceConsent(snap, text => text), en = evidenceConsent(snap, (_, text) => text)
  for (const label of ['/project', 'P / M', '最多 5 次', '重新分片处理已有历史', '消耗复盘额度', '代码片段', '只读工具调用', '脱敏结构与统计', '不会主动访问数据库']) assert.ok(zh.includes(label))
  for (const label of ['/project', 'P / M', 'history in chunks', 'charges', 'read-only tool calls', 'do not query databases']) assert.ok(en.includes(label))
  assert.match(zh, /额外占用 1 次模型调用额度.*不会清除历史/s)
  assert.match(en, /one additional model call.*does not delete history/s)
  assert.match(source, /关闭后恢复原有范围，保留历史和处理进度.*再次开启会重新处理历史/)
  assert.match(source, /keeps history and progress.*Re-enabling reprocesses history/)
  for (const enabled of [true, false]) for (const daily of [true, false]) {
    assert.deepEqual({ ...reviewArgs({ ...snap, daily }, 'setEvidence', { enabled }) }, { enabled, expectedSettings: snap.evolution.settings, expectedDaily: daily })
  }
  assert.match(source, /if \(checked && !window\.confirm\(evidenceConsent\(snap, t\)\)\) return\s+run\(label, 'setEvidence', reviewArgs\(snap, 'setEvidence', \{ enabled: checked \}\)/)
  assert.match(source, /const warning = .*snap\.v2\?\.evidence.*evidenceNotice\(t\)/)
  assert.match(source, /migrationPlan\(args, snap\.daily, t\).*\s+if \(args\.model .*warning/)
  assert.match(source, /checked && current\.model.*current\.provider.*current\.model.*warning/)
})

test('证据复盘期间连接器不可更改，保存前提示唯一绑定及旧证据失效', () => {
  assert.match(source, /连接器必须唯一绑定.*旧证据失效/)
  assert.match(source, /uniquely bound.*invalidates its prior evidence/)
  assert.match(source, /value: chosen, disabled: .*snap\.v2\?\.evidence && job\.running/)
})

test('单条重新分析只提交已授权、非人工待补证或冲突条目的编号、版本及已保存模型设置', async () => {
  const requests = []
  const { reviewFactArgs, call } = client(async (_, req) => {
    requests.push(JSON.parse(req.body))
    return Response.json({ ok: true, result: { running: true } })
  })
  const settings = { provider: 'P', model: 'M', limit: 5 }
  const snap = { v2: { evidence: true }, evolution: { settings } }
  const args = { deep: true, factId: item.id, factVersion: item.version, expectedSettings: settings }
  for (const status of ['candidate', 'conflict']) assert.deepEqual({ ...reviewFactArgs(snap, { ...item, status }) }, args)
  const stale = { ...item, status: 'candidate', stale: true }
  assert.deepEqual({ ...reviewFactArgs(snap, stale) }, args)
  assert.equal(reviewFactArgs({ ...snap, v2: { evidence: false } }, stale), null)
  for (const patch of [{ userEdited: true }, { status: 'active' }, { status: 'invalid' }, { status: 'superseded' }, { version: 0 }, { id: '' }])
    assert.equal(reviewFactArgs(snap, { ...item, ...patch }), null)
  for (const patch of [{ v2: {} }, { v2: { evidence: false } }, { evolution: { settings: {} } }, { evolution: { settings, job: { running: true } } }])
    assert.equal(reviewFactArgs({ ...snap, ...patch }, item), null)
  await call('reviewNow', reviewFactArgs(snap, item), '/saved')
  assert.deepEqual(requests, [{ method: 'reviewNow', workspace: '/saved', args }])
  assert.match(source, /run\(reanalyze, 'reviewNow', recheck, onStarted\)/)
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
