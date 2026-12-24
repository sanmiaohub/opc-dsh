import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs, { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { temporary } from './temp.js'
import { registerWorkspace, workspaceFormat } from '../src/schema.js'
import { listFacts } from '../src/facts.js'
import { projectReviews, runtimeInfo } from '../src/project-reviews.js'
import { blocked } from '../src/verification.js'
import { blockedDecisions, ensureKnowledge, legacyBudget, migrationStatus } from '../src/migration.js'

const schema = '.workbench/schema.json', ledger = '.workbench/evolution/memory.json'
const engine = '.workbench/evolution/engine-state.json', current = '.workbench/knowledge', old = '.workbench/v2'
const read = (cwd, rel) => readFileSync(join(cwd, rel), 'utf8')
const sha = raw => createHash('sha256').update(raw).digest('hex')
const json = JSON.stringify
function write(cwd, rel, text) {
  const path = join(cwd, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof text === 'string' ? text : json(text))
}
function setup() {
  const cwd = temporary('migrate')
  mkdirSync(join(cwd, '.workbench'))
  registerWorkspace(cwd)
  return cwd
}
const usage = { day: '2026-12-18', calls: 12, inputTokens: 110, outputTokens: 22 }
const at = Date.now() - 1000
const allowed = { id: 'a', key: 'delivery.style', title: '用户长期偏好', text: '以后默认先说结论', category: 'preference', scope: '',
  version: 1, status: 'active', updatedAt: at, verification: { at, basis: 'user', summary: '用户原话', proofs: [] } }
function fixture(cwd) {
  const id = randomUUID(), dir = `.workbench/backups/v1-${id}`
  const originals = [[schema, read(cwd, schema)], [engine, json({ version: 1, ...usage, marks: {} })]]
  const files = originals.map(([rel, raw], i) => {
    write(cwd, `${dir}/${i}.bak`, raw)
    return { rel, hash: sha(raw), mode: 0o600 }
  })
  const manifest = json({ id, files, usage, blocked: [{ title: '不采纳', text: '已忽略', evidence: ['ignored#user:seq-1'] }],
    preserved: [{ title: '已编辑', text: '用户维护的旧资料', category: 'business', scope: '' }] })
  write(cwd, `${dir}/manifest.json`, manifest)
  write(cwd, schema, { generator: 'opc-workbench', schemaVersion: 2, migration: { id, phase: 'ready', digest: sha(manifest) } })
  const db = { schemaVersion: 2, facts: [allowed, { ...allowed, id: 'dup' },
    { ...allowed, id: 'b', key: 'todo', text: '待补证正文', status: 'candidate', verification: undefined },
    { ...allowed, id: 'c', key: 'rejected', text: '撤销过的旧资料', status: 'invalid' },
    { ...allowed, id: 'd', key: 'claim', text: '无证据但旧状态生效', verification: undefined },
    { ...allowed, id: 'e', key: 'edit', text: '手动编写的旧知识', userEdited: true },
    { ...allowed, id: 'broken', category: 'unknown' }], history: [], sources: ['a','dup','b','c','d','e'].map(factId => ({
      id: factId, factId, updatedAt: at, version: 1, cursor: 1, evidence: [`${factId}#user:seq-1`],
    })) }
  write(cwd, `${old}/facts.json`, { ...db, checksum: sha(json(db)) })
  const cursor = { seq: 3, cut: 3, offset: 0 }
  write(cwd, `${old}/runtime.json`, { version: 2, ...usage, calls: 15, inputTokens: 30, evidenceScope: sha('read'),
    cursors: { a: cursor, b: cursor, d: cursor, other: cursor }, comparisons: [], runs: [] })
  write(cwd, `${old}/usage.json`, { schemaVersion: 1, automatic: 4, searches: 3, reads: 2, feedback: 0, useful: 0, outdated: 0, incorrect: 0 })
  return dir
}

test('V2 直升空库：选定模型不自动重扫，授权后仅显式回补一次', async () => {
  const cwd = setup(), profile = temporary('direct-upgrade')
  fixture(cwd)
  const db = { schemaVersion: 2, facts: [], history: [], sources: [] }
  write(cwd, `${old}/facts.json`, { ...db, checksum: sha(json(db)) })
  const record = { workspace: cwd, knowledgeV2: true, evidence: false }
  ensureKnowledge(cwd, record)
  const reads = [], calls = []
  const ctx = { sessionController: {
    list: () => ({ items: [{ sessionId: 'other', cwd, updatedAt: 1, projections: { kind: 'sequenced', asOfSeq: 3 } }] }),
    events({ address }) {
      reads.push(address.sessionId)
      return { cursor: 3, records: [{ event: { seq: 3, type: 'user/message', data: {
        source: { kind: 'user' }, content: [{ type: 'text', text: '以后默认先说结论。' }] } } }] }
    },
  }, get: () => ({ async *stream() {
    calls.push(1)
    yield { type: 'text-delta', text: '{"changes":[]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }) }
  const reviews = projectReviews(ctx, { get: () => record }, new AbortController().signal, profile)
  const run = async options => { reviews.start(record, options); assert.equal((await reviews.wait(cwd)).failed, false) }
  await run()
  assert.deepEqual(reads, []); assert.equal(calls.length, 0)
  record.review = { provider: 'local', model: 'mock', limit: 30 }
  await run(); assert.equal(runtimeInfo(record).lastRun.unchanged, 1)
  assert.throws(() => reviews.start(record, { backfill: true }), /没有可回补/)
  record.evidence = true
  await run(); assert.equal(runtimeInfo(record).backfillAvailable, true)
  assert.deepEqual(reads, []); assert.equal(calls.length, 0)
  await run({ backfill: true }); assert.equal(runtimeInfo(record).lastRun.processed, 1)
  assert.equal(runtimeInfo(record).backfillAvailable, false)
  await run(); assert.equal(runtimeInfo(record).lastRun.unchanged, 1)
  assert.equal(calls.length, 1); assert.deepEqual([...new Set(reads)], ['other'])
})

test('无标记和旧骨架都直接启用；只读状态不新建文件，兼容升级不改数据', () => {
  for (const [version, cwd] of [temporary('empty'), setup()].entries()) {
    assert.deepEqual(migrationStatus(cwd), { version, ready: false })
    if (!version) assert.deepEqual(readdirSync(cwd), [])
    assert.equal(ensureKnowledge(cwd).ready, true)
    assert.equal(workspaceFormat(cwd), 3)
    assert.deepEqual(listFacts(cwd), [])
    const files = [schema, ...readdirSync(join(cwd, current)).map(name => `${current}/${name}`)]
    const bytes = files.map(name => read(cwd, name))
    assert.deepEqual(blockedDecisions(cwd), [])
    assert.equal(ensureKnowledge(cwd).ok, true)
    assert.deepEqual(files.map(name => read(cwd, name)), bytes)
    assert.deepEqual(readdirSync(join(cwd, '.workbench')).sort(), ['backups', 'knowledge', 'schema.json'])
  }
})

test('V1 清除已核对的旧派生材料和托管段，原始资料、拒绝记录、额度保留，不自动信任人工标注', () => {
  const cwd = setup(), originals = {
    '.workbench/iterations/feature/repos/service/source': '开发副本', '.workbench/analyses/bug/conclusion.md': '原始分析',
    '.workbench/playbooks/notes.md': '人工手册', '.dsh/skills/wb-domain-manual/SKILL.md': '手动技能',
    '.workbench/cases/edited.md': '---\nid: edited\ngenerator: opc-review\nuser_edited: true\nsymptom: 业务规则\n---\n人工修订',
    '.workbench/cases/verified.md': '---\nid: verified\nconfidence: verified\nsymptom: 用户核实\nroot_cause: 尚无依据\n---\n内容',
    '.workbench/cases/drop.md': '---\nid: drop\narchived: true\nsymptom: 旧结论\n---\n过时',
    '.workbench/cases/custom.md': '---\nid: custom\ngenerator: opc-review\ndigest: mismatch\n---\n补充说明',
    '.workbench/playbooks/custom.md': '---\ngenerator: opc-workbench\ncase_id: custom\n---\n手动补充',
  }
  for (const [rel, raw] of Object.entries(originals)) write(cwd, rel, raw)
  write(cwd, engine, { version: 1, ...usage, marks: {} })
  const change = { id: randomUUID(), type: 'knowledge', taskId: 's', explicit: false, status: 'ignored', title: '提示', text: '忽略内容',
    evidence: ['task/s#user:seq-1'], key: sha('knowledge:提示:忽略内容') }
  write(cwd, ledger, { version: 1, reviews: [{ id: randomUUID(), changes: [change] }] })
  const manual = '人工说明\n<!-- opc-workbench:managed:start -->\n仓库配置\n<!-- opc-workbench:managed:end -->\n'
  write(cwd, 'AGENTS.md', manual + '<!-- opc-workbench:learning:start -->\n## 工作台复盘建议（仅适用相关任务，以当前要求为准，不授予权限）\n- 开发：自测记录覆盖范围和未验证项，不能把本地通过写成线上已验证。\n<!-- opc-workbench:learning:end -->\n用户补充')
  ensureKnowledge(cwd)
  assert.deepEqual(legacyBudget(cwd), usage)
  const decisions = blockedDecisions(cwd)
  assert.equal(decisions.length, 2)
  assert.ok(blocked({ text: '忽略内容！' }, decisions, []))
  assert.ok(blocked({ title: '旧结论' }, decisions, []))
  assert.ok(blocked({ category: 'preference' }, decisions, ['s#user:seq-1']))
  assert.ok(!blocked({ category: 'preference' }, decisions, ['s#user:seq-2']))
  assert.doesNotMatch(json(decisions), /忽略内容|过时|user:seq/)
  assert.deepEqual(listFacts(cwd), [])
  assert.equal(read(cwd, 'AGENTS.md'), manual + '\n用户补充')
  for (const [rel, raw] of Object.entries(originals)) assert.equal(read(cwd, rel), raw)
  for (const rel of [ledger, engine]) assert.equal(existsSync(join(cwd, rel)), false)
})

test('V2 仅保留可验证结论，不重置额度、无关来源游标和使用统计；清理对应迁移备份，不依赖旧目录', () => {
  const cwd = setup(), dir = fixture(cwd)
  assert.equal(workspaceFormat(cwd), 2)
  const counter = read(cwd, `${old}/usage.json`)
  const rebuild = '.workbench/backups/rebuild-123456/v2/facts.json'
  write(cwd, rebuild, '保留原件')
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const record = Object.freeze({ lastDay: today, daily: false, evidence: false })
  ensureKnowledge(cwd, record)
  assert.deepEqual(listFacts(cwd).map(f => f.id), ['a'])
  const decisions = blockedDecisions(cwd)
  assert.ok(blocked({ text: '已忽略' }, decisions, []))
  assert.ok(blocked({ text: '撤销过的旧资料' }, decisions, []))
  assert.deepEqual(legacyBudget(cwd), { ...usage, calls: 15 })
  assert.equal(read(cwd, `${current}/usage.json`), counter)
  const state = JSON.parse(read(cwd, `${current}/runtime.json`))
  assert.equal(state.version, 3)
  assert.equal(state.lastAutoDay, today)
  assert.equal(state.evidenceScope, sha('read'))
  assert.deepEqual(Object.keys(state.cursors), ['a', 'other'])
  for (const name of readdirSync(join(cwd, current))) assert.doesNotMatch(read(cwd, `${current}/${name}`), /待补证正文|手动编写|无证据但旧状态生效|已忽略|撤销过的旧资料/)
  assert.equal(existsSync(join(cwd, old)), false)
  assert.equal(existsSync(join(cwd, dir)), false)
  assert.equal(read(cwd, rebuild), '保留原件')
  const manual = readdirSync(join(cwd, '.workbench/backups')).find(n => n.startsWith('manual-'))
  assert.match(read(cwd, `.workbench/backups/${manual}`), /用户维护的旧资料.*手动编写的旧知识/)
  assert.deepEqual(JSON.parse(read(cwd, schema)), { generator: 'opc-workbench', schemaVersion: 3 })
  write(cwd, `${dir}/manifest.json`, '另一份目录不再依赖')
  assert.ok(ensureKnowledge(cwd).ready)
  assert.equal(read(cwd, `${dir}/manifest.json`), '另一份目录不再依赖')
  assert.deepEqual(blockedDecisions(cwd), decisions)
})

test('只清理已核对的托管文件，旧目录及备份目录中的未知文件保留', () => {
  const cwd = setup(), dir = fixture(cwd)
  for (const root of [old, dir]) write(cwd, `${root}/manual.md`, '人工补充')
  ensureKnowledge(cwd)
  for (const root of [old, dir]) assert.deepEqual(readdirSync(join(cwd, root)), ['manual.md'])
})

test('旧自动案例按内容摘要清理，无摘要的托管技能退出加载目录并保留夹杂的人工改动', () => {
  const cwd = setup(), name = `wb-domain-${'a'.repeat(24)}`
  const rel = `.dsh/skills/${name}/SKILL.md`, generated = '.workbench/cases/old.md'
  write(cwd, rel, `---\nname: ${name}\ndescription: 自动资料\n---\n<!-- opc-workbench:${name} -->\n人工记录\n` +
    '- 若本次根因与历史不同，请调用 `wb_distill` 新建案例并按需标注 `supersedes`。\n')
  const digest = sha(json({ symptom: '症状', aliases: [], domain: '用户', evidence: [], body: '内容' })).slice(0, 24)
  write(cwd, generated, `---\nid: old\ngenerator: opc-review\nsymptom: 症状\naliases: []\ndomain: 用户\nevidence: []\ndigest: ${digest}\n---\n内容`)
  ensureKnowledge(cwd)
  for (const path of [rel, generated]) assert.equal(existsSync(join(cwd, path)), false)
  const [archive] = readdirSync(join(cwd, '.workbench/backups'))
  assert.match(read(cwd, `.workbench/backups/${archive}`), /人工记录/)
  assert.deepEqual(listFacts(cwd), [])
})

test('未来版本、损坏、链接、目的地冲突均停止转换，绝不删除旧知识', () => {
  const outside = temporary('outside')
  write(outside, 'source', '不可修改')
  for (const change of [
    d => write(d, schema, { schemaVersion: 9, generator: 'opc-workbench' }),
    d => write(d, `${current}/notes`, '已有资料'),
    d => write(d, `${old}/facts.json`, { ...JSON.parse(read(d, `${old}/facts.json`)), checksum: sha('invalid') }),
    d => write(d, `${old}/runtime.json`, '{'),
    (d, dir) => write(d, `${dir}/manifest.json`, '坏清单'),
    (d, dir) => write(d, `${dir}/0.bak`, '坏备份'),
    d => symlinkSync(outside, join(d, current)),
    d => linkSync(join(d, old, 'facts.json'), join(d, 'duplicate')),
  ]) {
    const cwd = setup(), dir = fixture(cwd)
    change(cwd, dir)
    const before = [schema, `${old}/facts.json`, `${old}/runtime.json`, `${dir}/manifest.json`].map(rel => [rel, read(cwd, rel)])
    assert.throws(() => ensureKnowledge(cwd))
    for (const [rel, raw] of before) assert.equal(read(cwd, rel), raw)
    assert.equal(read(outside, 'source'), '不可修改')
    assert.equal(migrationStatus(cwd).ready, false)
  }
  for (const change of [
    d => write(d, ledger, '{'),
    d => write(d, 'AGENTS.md', '<!-- opc-workbench:learning:start -->'),
    d => symlinkSync(outside, join(d, '.workbench/evolution')),
    d => linkSync(join(outside, 'source'), join(d, 'AGENTS.md')),
  ]) {
    const cwd = setup()
    change(cwd)
    assert.throws(() => ensureKnowledge(cwd))
    assert.equal(workspaceFormat(cwd), 1)
  }
})

// Simulate power loss around the directory switch, without production hooks.
function interrupt(cwd, method, shouldFail) {
  const original = fs[method]
  fs[method] = (...args) => {
    if (shouldFail(...args)) throw Error('模拟中断')
    return original(...args)
  }
  syncBuiltinESMExports()
  try { assert.throws(() => ensureKnowledge(cwd), /模拟中断/) }
  finally { fs[method] = original; syncBuiltinESMExports() }
  assert.equal(migrationStatus(cwd).ready, false)
}

test('目录切换前和清理途中中断可重入，恢复后仍保护人工修改', () => {
  for (const step of ['switch', 'clean', 'backup']) {
    const cwd = setup(), dir = fixture(cwd)
    if (step === 'switch') interrupt(cwd, 'renameSync', (_, dest) => dest === join(cwd, current))
    else interrupt(cwd, 'unlinkSync', file => file === join(cwd, step === 'clean' ? `${old}/runtime.json` : `${dir}/1.bak`))
    if (step === 'clean') write(cwd, `${old}/facts.json`, '用户新建文件')
    assert.equal(ensureKnowledge(cwd).ready, true)
    assert.deepEqual(listFacts(cwd).map(f => f.id), ['a'])
    assert.equal(legacyBudget(cwd).calls, 15)
    if (step === 'clean') assert.equal(read(cwd, `${old}/facts.json`), '用户新建文件')
    assert.equal(existsSync(join(cwd, dir)), false)
  }
})

test('暂存库遭修改时拒绝切换，不删除任何旧文件', () => {
  const cwd = setup(), dir = fixture(cwd)
  interrupt(cwd, 'renameSync', (_, dest) => dest === join(cwd, current))
  const id = JSON.parse(read(cwd, schema)).upgrade.id
  write(cwd, `.workbench/.knowledge-${id}/facts.json`, '{}')
  assert.throws(() => ensureKnowledge(cwd), /已变化/)
  assert.equal(existsSync(join(cwd, current)), false)
  assert.ok(read(cwd, `${old}/facts.json`))
  assert.ok(read(cwd, `${dir}/manifest.json`))
})
