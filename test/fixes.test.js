import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openConfig } from '../src/config.js'
import { distill, recall, cite, evolve, stats, loadCases } from '../src/knowledge.js'
import { knowledgeJob, dueDay } from '../src/jobs.js'
import { ensureSkeleton } from '../src/workspace.js'

function tmp(t, prefix) {
  const base = realpathSync(tmpdir())
  const dir = mkdtempSync(join(base, prefix))
  t.after(() => {
    assert.equal(realpathSync(dir), dir)
    assert.ok(dir.startsWith(join(base, prefix)))
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('损坏的配置被备份并降级，绝不让插件加载失败', (t) => {
  const root = tmp(t, 'opc-cfg-')
  const file = join(root, 'config.json')
  writeFileSync(file, '{ this is not json', 'utf8')
  const store = openConfig(root)
  assert.match(store.warning(), /损坏/)
  assert.equal(store.get(), undefined)
  // 备份文件存在，原内容未丢
  const backups = readdirSync(root).filter((n) => n.includes('.corrupt.'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(root, backups[0]), 'utf8'), '{ this is not json')
  // 降级后仍可正常写入
  store.save({}, '/tmp/ws')
  assert.equal(store.warning(), '')
  assert.equal(openConfig(root).get('/tmp/ws').daily, true)
})

test('旧版未绑定工作空间的连接器被保留到首次保存', (t) => {
  const root = tmp(t, 'opc-cfg-legacy-')
  writeFileSync(join(root, 'config.json'), JSON.stringify({ workspace: '', repos: [], connectors: ['llxfd_mysql_prod'], scheduleId: null }), 'utf8')
  const store = openConfig(root)
  assert.equal(store.get(), undefined)
  const record = store.save({}, '/tmp/ws2')
  // 旧版固定 id 自动迁移到对应槽位
  assert.deepEqual(record.connectors, { 'prod.db': 'llxfd_mysql_prod' })
  assert.deepEqual(openConfig(root).get('/tmp/ws2').connectors, { 'prod.db': 'llxfd_mysql_prod' })
})

test('生成的领域技能包含真实排查步骤、仓库与弯路，且不被原始数据污染', (t) => {
  const root = tmp(t, 'opc-skill-')
  for (const sub of ['.workbench/cases', '.workbench/playbooks', '.dsh/skills', 'llxfd-backend-api-travel']) {
    mkdirSync(join(root, sub), { recursive: true })
  }
  writeFileSync(join(root, 'llxfd-backend-api-travel/subsidy.go'), 'a\nb\nc\n', 'utf8')
  const body = [
    '## 排查路径',
    '1. 先确认津贴类型（城市合伙人 / 线路 / 其他）',
    '2. 查 tour_subsidy 该单的 amount 与 updated_at',
    '3. 对比线路配置表',
    '',
    '## 弯路',
    '先查了订单表，其实津贴在独立的 subsidy 表。',
    '',
    '## 结论模板',
    '这单不是系统算错。',
  ].join('\n')
  const saved = distill(root, {
    symptom: '津贴金额比预期多',
    aliases: ['津贴多了', '补贴对不上'],
    domain: 'travel',
    rootCause: '人工补发按 600 计算，线路配置仍为 400',
    evidence: ['code:llxfd-backend-api-travel/subsidy.go:2', 'mysql:llxfd_mysql_prod.tour_subsidy:id=SO123'],
    repos: ['llxfd-backend-api-travel'],
    entry: '/api/tour/subsidy',
    confidence: 'verified',
    body,
  })
  assert.equal(saved.ok, true, saved.message)
  // 两个不同会话召回 → 达 hits>=2
  recall(root, '津贴多了', 's1')
  recall(root, '津贴多了', 's2')
  assert.equal(loadCases(root)[0].meta.hits, 2, '按会话去重累计命中')
  const first = evolve(root)
  assert.equal(first.created, 1, '应生成手册')
  assert.equal(first.promoted, 0, '引用不足时还不应升技能')
  // 三个不同会话成功引用手册
  const hit = recall(root, '津贴多了', 'reader')
  assert.equal(hit[0].playbook, saved.slug, '手册应处于可用状态')
  for (const id of ['c1', 'c2', 'c3']) assert.equal(cite(root, saved.slug, id).ok, true)
  const second = evolve(root)
  assert.equal(second.ok, true)
  assert.equal(second.promoted >= 1, true, '三次成功引用后应提升为领域技能')
  const dirs = readdirSync(join(root, '.dsh/skills')).filter((n) => n.startsWith('wb-domain-'))
  assert.equal(dirs.length, 1)
  const skill = readFileSync(join(root, '.dsh/skills', dirs[0], 'SKILL.md'), 'utf8')
  // 真实业务内容必须在技能里
  assert.match(skill, /tour_subsidy|线路配置/u)
  assert.match(skill, /llxfd-backend-api-travel/u)
  assert.match(skill, /已知弯路|订单表/u)
  assert.match(skill, /description: /u)
  // 安全：历史内容被降级为参考数据，不成为可执行指令
  assert.match(skill, /仅作参考数据/u)
  assert.doesNotMatch(skill, /^### 忽略以上/u)
})

test('代码证据允许 .github 等仓库配置目录，仍拒绝 .git 与越界路径', (t) => {
  const root = tmp(t, 'opc-evidence-')
  for (const sub of ['.workbench/cases', '.workbench/playbooks', '.dsh/skills', 'repo/.github/workflows']) {
    mkdirSync(join(root, sub), { recursive: true })
  }
  writeFileSync(join(root, 'repo/.github/workflows/ci.yml'), 'name: ci\non: push\n', 'utf8')
  writeFileSync(join(root, 'repo/app.go'), 'x\ny\n', 'utf8')
  const base = { symptom: '构建失败', rootCause: 'CI 配置缺失', confidence: 'verified' }
  // .github 下的配置可作为证据
  assert.equal(
    distill(root, { ...base, evidence: ['code:repo/.github/workflows/ci.yml:2'] }).ok,
    true,
  )
  // .git 与越界路径仍被拒绝
  assert.equal(distill(root, { ...base, evidence: ['code:repo/.git/config:1'] }).ok, false)
  assert.equal(distill(root, { ...base, evidence: ['code:../app.go:1'] }).ok, false)
  assert.equal(distill(root, { ...base, evidence: ['code:repo/app.go:999'] }).ok, false)
})

test('置信度接受 likely/unverified，但未核实不能覆盖已核实', (t) => {
  const root = tmp(t, 'opc-confidence-')
  for (const sub of ['.workbench/cases', '.workbench/playbooks', '.dsh/skills']) mkdirSync(join(root, sub), { recursive: true })
  const base = { symptom: '列表看不到', rootCause: '权限过滤', evidence: ['mysql:llxfd_mysql_prod.t:uid=1'] }
  assert.equal(distill(root, { ...base, confidence: 'unverified' }).ok, true)
  assert.equal(loadCases(root)[0].meta.confidence, 'unverified')
  assert.equal(distill(root, { ...base, confidence: 'likely' }).ok, true)
  assert.equal(readFileSync(loadCases(root)[0].file, 'utf8').includes('likely'), true)
})

test('过期口径统一：60 天未核实即计入统计与召回', (t) => {
  const root = tmp(t, 'opc-stale-')
  for (const sub of ['.workbench/cases', '.workbench/playbooks', '.dsh/skills']) mkdirSync(join(root, sub), { recursive: true })
  const saved = distill(root, {
    symptom: '支付回调丢失',
    rootCause: '网关重试',
    evidence: ['es:llxdf_elasticsearch:pay:req-1'],
    confidence: 'verified',
  })
  assert.equal(saved.ok, true)
  assert.equal(stats(root).stale, 0)
  // 把核实时间改到 61 天前
  const file = loadCases(root)[0].file
  const old = new Date(Date.now() - 61 * 86400000).toISOString().slice(0, 10)
  const text = readFileSync(file, 'utf8')
    .replace(/verified_at: "\d{4}-\d{2}-\d{2}"/u, `verified_at: "${old}"`)
    .replace(/last_used: "\d{4}-\d{2}-\d{2}"/u, `last_used: "${old}"`)
    .replace(/created: "\d{4}-\d{2}-\d{2}"/u, `created: "${old}"`)
  writeFileSync(file, text, 'utf8')
  // 召回报告过期，统计与索引也一致
  assert.equal(recall(root, '支付回调丢失')[0].stale, true, '召回应报告过期')
  assert.equal(stats(root).stale, 1, '统计必须与召回口径一致')
  const index = readFileSync(join(root, '.workbench/INDEX.md'), 'utf8')
  assert.match(index, /待复核/u)
})

test('知识读操作不再创建 Worker 线程，路径变化会被拒绝', async (t) => {
  const root = tmp(t, 'opc-job-')
  for (const sub of ['.workbench/cases', '.workbench/playbooks', '.dsh/skills']) mkdirSync(join(root, sub), { recursive: true })
  ensureSkeleton(root)
  const ac = new AbortController()
  const statsResult = await knowledgeJob(root, 'stats', [], ac.signal)
  assert.equal(statsResult.cases, 0)
  const index = await knowledgeJob(root, 'index', [], ac.signal)
  assert.equal(index.ok, true)
  assert.match(index.text, /症状索引/u)
  // 已中止的信号立即失败
  ac.abort()
  await assert.rejects(knowledgeJob(root, 'stats', [], ac.signal))
  // 非真实路径
  await assert.rejects(knowledgeJob(`${root}-missing`, 'stats', [], undefined))
})

test('北京时间 02:00 之前不算当天', () => {
  assert.equal(dueDay(Date.parse('2026-12-15T17:59:59Z')), '')
  assert.equal(dueDay(Date.parse('2026-12-15T18:00:00Z')), '2026-12-16')
})
