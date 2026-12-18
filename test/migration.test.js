import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { temporary } from './temp.js'
import { ensureSkeleton } from '../src/workspace.js'
import { workspaceFormat } from '../src/schema.js'
import { reviewAction, saveReview } from '../src/memory.js'
import { distill, evolve, skillName } from '../src/knowledge.js'
import { blockedDecisions, legacyBudget, migrateWorkspace, migrationStatus, preservedFacts, restoreWorkspace } from '../src/migration.js'

const schema = '.workbench/schema.json', ledger = '.workbench/evolution/memory.json'
const engine = '.workbench/evolution/engine-state.json', current = '.workbench/v2'
const read = (cwd, rel) => readFileSync(join(cwd, rel), 'utf8')
function write(cwd, rel, text) {
  const path = join(cwd, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof text === 'string' ? text : JSON.stringify(text))
}
function setup() {
  const cwd = temporary('migrate')
  ensureSkeleton(cwd)
  return cwd
}
const backup = cwd => `.workbench/backups/v1-${JSON.parse(read(cwd, schema)).migration.id}`
const usage = { day: '2026-12-18', calls: 12, inputTokens: 110, outputTokens: 22 }

test('只读预览、确认后迁移、重复确认与回退：保护人工区域和原始档案，仅隔离托管资料', () => {
  const cwd = setup(), folder = '.workbench/iterations/session-test'
  const manual = '人工说明\n<!-- opc-workbench:managed:start -->\n仓库配置\n<!-- opc-workbench:managed:end -->\n'
  write(cwd, 'AGENTS.md', manual)
  write(cwd, `${folder}/dev-log.md`, '# 支付异常\n根因：队列消费失败。')
  write(cwd, `${folder}/repos/service/source`, 'work in progress')
  write(cwd, '.workbench/analyses/a/conclusion.md', '原始分析')
  write(cwd, '.workbench/playbooks/notes.md', '人工手册')
  write(cwd, '.workbench/playbooks/topic.md', '---\ngenerator: opc-workbench\ncase_id: topic\n---\n托管手册')
  const skill = skillName('topic'), generated = `.dsh/skills/${skill}/SKILL.md`
  write(cwd, generated, `---\nname: ${skill}\n---\n<!-- opc-workbench:${skill} -->\n技能`)
  write(cwd, '.dsh/skills/wb-domain-manual/SKILL.md', '人工技能')
  const task = { folder, id: 'session-test', kind: 'iteration', sessions: [{ id: 's', users: ['验证队列'], answers: [] }] }
  assert.equal(evolve(cwd, { tasks: [task], skipped: 0 }).added, 1)
  write(cwd, engine, { version: 1, ...usage, marks: { old: 1 } })
  const changes = ['project','preference','iteration','knowledge','knowledge','knowledge'].map((type, i) => ({
    type, title: `建议${i}`, text: `已知结论${i}`, evidence: [`user:${i}`], taskId: task.id,
  }))
  const r = saveReview(cwd, { summary: '历史复盘', changes })
  const apply = (i, action) => reviewAction(cwd, { reviewId: r.id, id: r.changes[i].id, action })
  for (let i = 0; i < 5; i++) apply(i, 'apply')
  apply(4, 'rollback'); apply(5, 'ignore')
  const source = read(cwd, 'AGENTS.md') + '\n用户补充\n'
  write(cwd, 'AGENTS.md', source)
  const original = [schema, ledger, engine, generated, 'AGENTS.md', '.workbench/INDEX.md', '.workbench/playbooks/topic.md',
    ...readdirSync(join(cwd, '.workbench/cases')).map(s => `.workbench/cases/${s}`),
    `.workbench/preferences/${r.changes[1].id}.json`, `.workbench/workflows/${r.changes[2].id}.json`]
  const snapshot = original.map(f => read(cwd, f))
  assert.deepEqual(migrationStatus(cwd), { version: 1, ready: false, canRestore: false,
    counts: { cases: 2, reviews: 1, preferences: 1, workflows: 1, skills: 1, playbooks: 2 } })
  assert.equal(existsSync(join(cwd, '.workbench/backups')), false)
  assert.deepEqual(original.map(f => read(cwd, f)), snapshot)
  assert.equal(migrateWorkspace(cwd).ok, true)
  assert.equal(workspaceFormat(cwd), 2)
  assert.ok(migrationStatus(cwd).ready && migrationStatus(cwd).canRestore)
  assert.deepEqual(blockedDecisions(cwd).map(c => c.text), ['已知结论4', '已知结论5'])
  assert.deepEqual(preservedFacts(cwd).map(c => c.text).sort(), ['已知结论0','已知结论1','已知结论2','已知结论3'])
  assert.deepEqual(legacyBudget(cwd), usage)
  assert.ok(read(cwd, 'AGENTS.md').startsWith(manual))
  assert.ok(read(cwd, 'AGENTS.md').endsWith('用户补充\n'))
  assert.doesNotMatch(read(cwd, 'AGENTS.md'), /learning|project-facts|已知结论/)
  for (const f of original.filter(f => f !== schema && f !== 'AGENTS.md')) assert.equal(existsSync(join(cwd, f)), false, f)
  assert.equal(read(cwd, '.workbench/playbooks/notes.md'), '人工手册')
  assert.equal(read(cwd, '.dsh/skills/wb-domain-manual/SKILL.md'), '人工技能')
  assert.equal(read(cwd, `${folder}/repos/service/source`), 'work in progress')
  assert.equal(read(cwd, '.workbench/analyses/a/conclusion.md'), '原始分析')
  const dir = backup(cwd)
  write(cwd, `${current}/facts.json`, '新资料')
  assert.ok(migrateWorkspace(cwd).ok)
  assert.equal(dir, backup(cwd))
  assert.ok(restoreWorkspace(cwd).ok)
  assert.deepEqual(original.map(f => read(cwd, f)), snapshot)
  assert.equal(read(cwd, `${dir}/v2/facts.json`), '新资料')
  assert.equal(migrationStatus(cwd).version, 1)
  assert.ok(migrateWorkspace(cwd).ok)
  assert.notEqual(dir, backup(cwd))
})

test('旧格式、人工核实或编辑的案例、失效决策与预算跨版本保留', () => {
  const cwd = temporary('unregistered')
  assert.equal(migrationStatus(cwd).version, 0)
  assert.deepEqual(readdirSync(cwd), [])
  migrateWorkspace(cwd)
  restoreWorkspace(cwd)
  assert.equal(workspaceFormat(cwd), 0)
  ensureSkeleton(cwd)
  assert.ok(distill(cwd, { id: 'manual', symptom: '支付超时', rootCause: '队列未启动', confidence: 'verified', evidence: ['mysql:orders'] }).ok)
  const path = '.workbench/cases/manual.md', original = read(cwd, path)
  write(cwd, '.workbench/cases/edited.md', '---\nid: edited\ngenerator: opc-review\nsymptom: 业务规则\nuser_edited: true\n---\n人工修订')
  write(cwd, '.workbench/cases/drop.md', '---\nid: drop\narchived: true\nsymptom: 旧结论\n---\n过时')
  write(cwd, engine, { version: 1, ...usage, marks: { old: 1 } })
  migrateWorkspace(cwd)
  assert.equal(read(cwd, path), original)
  assert.deepEqual(preservedFacts(cwd).map(c => c.text).sort(), ['人工修订','队列未启动'])
  assert.equal(blockedDecisions(cwd)[0].text, '过时')
  write(cwd, `${current}/runtime.json`, { version: 2, ...usage, calls: 16, inputTokens: 50 })
  restoreWorkspace(cwd)
  assert.deepEqual(JSON.parse(read(cwd, engine)), { version: 1, ...usage, calls: 16, marks: { old: 1 } })
})

test('冲突、链接、未知版本或损坏托管段一律拒绝写入', () => {
  const outside = temporary('outside')
  write(outside, 'source', '不可修改')
  for (const change of [
    d => write(d, 'AGENTS.md', '<!-- opc-workbench:learning:start -->'),
    d => write(d, 'AGENTS.md', '<!-- opc-workbench:learning:start -->\n人工\n<!-- opc-workbench:learning:end -->'),
    d => write(d, 'AGENTS.md', '<!-- opc-workbench:learning:start -->\n## 工作台复盘建议（仅适用相关任务，以当前要求为准，不授予权限）\n- 个人补充\n<!-- opc-workbench:learning:end -->'),
    d => symlinkSync(outside, join(d, '.workbench/evolution')),
    d => linkSync(join(outside, 'source'), join(d, 'AGENTS.md')),
    d => write(d, ledger, '{'),
    d => write(d, `${current}/facts.json`, '已有资料'),
    d => write(d, schema, { schemaVersion: 9, generator: 'opc-workbench' }),
  ]) {
    const cwd = setup()
    change(cwd)
    const old = read(cwd, schema)
    assert.ok(migrationStatus(cwd).warning)
    assert.throws(() => migrateWorkspace(cwd))
    assert.equal(read(cwd, schema), old)
    assert.equal(read(outside, 'source'), '不可修改')
  }
})

test('直接在磁盘编辑的 AI 案例不被覆盖，敏感文本只留在原件，不泄露至预览或迁移候选', () => {
  const cwd = setup()
  const r = saveReview(cwd, { summary: '测试', changes: [{ type: 'knowledge', title: '登录', text: '原结论', evidence: ['user:1'] }] })
  const id = r.changes[0].id
  reviewAction(cwd, { reviewId: r.id, id, action: 'apply' })
  const rel = `.workbench/cases/ai-${id}.md`
  const edited = read(cwd, rel) + '补充说明'
  write(cwd, rel, edited)
  write(cwd, '.workbench/cases/custom.md', '---\nid: custom\nsymptom: 人工资料\nuser_edited: true\n---\n测试令牌 token=fake')
  assert.doesNotMatch(JSON.stringify(migrationStatus(cwd)), /token|补充说明|原结论/)
  migrateWorkspace(cwd)
  assert.equal(read(cwd, rel), edited)
  assert.deepEqual(preservedFacts(cwd), [])
  assert.match(read(cwd, '.workbench/cases/custom.md'), /token=fake/)
  restoreWorkspace(cwd)
  assert.equal(read(cwd, rel), edited)
})

test('中断只允许恢复，回退校验备份及并发人工变更后再写入', () => {
  const cwd = setup()
  const before = saveReview(cwd, { summary: '旧复盘', changes: [] })
  const oldLedger = read(cwd, ledger)
  migrateWorkspace(cwd)
  write(cwd, ledger, '新增人工内容')
  assert.throws(() => restoreWorkspace(cwd), /已变化/)
  assert.equal(read(cwd, ledger), '新增人工内容')
  assert.equal(migrationStatus(cwd).ready, true)
  const pending = JSON.parse(read(cwd, schema))
  pending.migration.phase = 'installing'
  write(cwd, schema, JSON.stringify(pending) + '\n')
  write(cwd, ledger, oldLedger)
  assert.equal(migrationStatus(cwd).interrupted, true)
  assert.equal(migrationStatus(cwd).canRestore, true)
  assert.throws(() => migrateWorkspace(cwd), /恢复/)
  const file = `${backup(cwd)}/1.bak`
  write(cwd, file, '破坏校验')
  assert.throws(() => restoreWorkspace(cwd), /备份校验/)
  assert.equal(workspaceFormat(cwd), 2)
  write(cwd, file, oldLedger)
  restoreWorkspace(cwd)
  assert.equal(workspaceFormat(cwd), 1)
  assert.equal(JSON.parse(read(cwd, ledger)).reviews[0].id, before.id)
})
