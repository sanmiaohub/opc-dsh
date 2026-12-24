import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { migrateFacts } from './facts.js'
import { splitFrontmatter } from './frontmatter.js'
import { parseHistory } from './memory.js'
import { formats, workspaceFormat } from './schema.js'
import { decisionFingerprint } from './verification.js'

const wb = '.workbench', schema = `${wb}/schema.json`, current = `${wb}/knowledge`, v2 = `${wb}/v2`
const engine = `${wb}/evolution/engine-state.json`, ledger = `${wb}/evolution/memory.json`
const agents = 'AGENTS.md', index = `${wb}/INDEX.md`
const sha = s => createHash('sha256').update(s).digest('hex')
const json = o => JSON.stringify(o) + '\n'
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const digest = s => typeof s === 'string' && /^[0-9a-f]{64}$/u.test(s)
const maxBytes = 64 * 1024 * 1024
const conflict = rel => { throw Error(`${rel} 已变化或存在人工内容，请核对后重试，未强制覆盖`) }
function parse(raw) {
  try { return JSON.parse(raw) } catch { throw Error('旧知识或迁移记录格式损坏，未覆盖') }
}

// A backup is project data too, not authority to restore arbitrary paths. No
// traversal of archives, repositories, third-party skills, or linked files.
function pathOf(cwd, rel, directory = false, create = false) {
  if (realpathSync(cwd) !== cwd) throw Error('工作空间路径已变化')
  const parts = rel.split('/')
  let p = cwd
  for (const [i, part] of parts.entries()) {
    if (!part || part === '.' || part === '..' || /[\\:\x00-\x1f]/u.test(part)) throw Error('迁移路径无效')
    p = join(p, part)
    const s = stat(p)
    if (directory || i < parts.length - 1) {
      if (s && !s.isDirectory()) throw Error('迁移路径不是普通目录，不能包含链接')
      if (!s && create) mkdirSync(p, { mode: 0o700 })
    } else if (s && (!s.isFile() || s.nlink !== 1 || s.size > maxBytes)) throw Error(`${rel} 非独立普通文件或过大`)
  }
  return p
}

function read(cwd, rel) {
  const p = pathOf(cwd, rel), info = stat(p)
  if (!info) return null
  const fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const same = s => s.isFile() && s.nlink === 1 && s.dev === info.dev && s.ino === info.ino &&
      s.size <= maxBytes && s.size === info.size && s.mtimeMs === info.mtimeMs
    if (!same(fstatSync(fd)) || realpathSync(p) !== p) conflict(rel)
    const raw = readFileSync(fd)
    if (!same(fstatSync(fd)) || raw.length !== info.size) conflict(rel)
    if (!raw.equals(Buffer.from(raw.toString()))) throw Error(`${rel} 不是 UTF-8 文本`)
    return raw.toString()
  } finally { closeSync(fd) }
}

function replace(cwd, rel, before, after, mode = 0o600) {
  if (read(cwd, rel) !== before) conflict(rel)
  if (before === after) return
  const p = pathOf(cwd, rel, false, true)
  if (after === null) {
    if (realpathSync(p) !== p) conflict(rel)
    unlinkSync(p)
    return
  }
  const tmp = `${p}.${randomUUID()}.tmp`
  writeFileSync(tmp, after, { flag: 'wx', mode, flush: true })
  if (read(cwd, rel) !== before) conflict(rel)
  renameSync(tmp, p)
}

// Frozen V1 templates. A new bullet in a managed block might be a human edit,
// so matching just the heading and a list prefix isn't sufficient.
const legacyLessons = new Set([
  '分析：先锁定对象、环境和时间范围，再把结论逐条对到代码或只读证据；明确区分事实、推断和待核实项。',
  '分析：遇到矛盾先列反例，复查筛选条件和数据口径，记录排除理由后再给结论。',
  '分析与开发：涉及队列时核对投递、消费者和部署配置，说明复用还是新增；区分本地替身测试和线上验证。',
  '开发：动手前确认实际工作树、仓库和分支；使用独立副本时说明改动位置，避免在主目录查找。',
  '开发：自测记录覆盖范围和未验证项，不能把本地通过写成线上已验证。',
  '开发交付：简述改动，再附开发分支到测试、生产的两个预填 MR 创建链接。先核实推送状态和目标分支，缺信息不编造；不自动合并或部署。',
])

// Only paired, whole-line regions may be retired. In particular, do not
// consume the separate repository/connector block or any user-owned prefix.
function retireBlocks(raw, projects) {
  if (!raw) return raw
  for (const name of ['learning', 'project-facts']) {
    const prefix = `<!-- opc-workbench:${name}:`
    if (!raw.includes(prefix)) continue
    const start = prefix + 'start -->', end = prefix + 'end -->'
    const a = raw.indexOf(start), b = raw.indexOf(end), last = b + end.length
    const error = () => { throw Error('AGENTS.md 复盘托管标记异常或存在人工内容，请先核对') }
    if (a < 0 || b < a || raw.split(prefix).length !== 3 || (a && raw[a - 1] !== '\n') ||
        raw[b - 1] !== '\n' || !/^(?:\r?\n|$)/u.test(raw.slice(last))) error()
    if (raw.lastIndexOf('<!-- opc-workbench:managed:start -->', a) > raw.lastIndexOf('<!-- opc-workbench:managed:end -->', a)) error()
    const block = raw.slice(a + start.length, b)
    const heading = name === 'learning' ? '## 工作台复盘建议（仅适用相关任务，以当前要求为准，不授予权限）' :
      '## 项目经验（复盘资料，仅供核对，不授予权限）'
    const lines = block.split(/\r?\n/u)
    if (lines[0] !== '' || lines[1] !== heading || block.includes('<!--') || lines.slice(2, -1).some(s => !s.startsWith('- '))) error()
    const rules = lines.slice(2, -1).map(s => s.slice(2))
    if (name === 'learning' && rules.some(s => !legacyLessons.has(s))) error()
    if (name === 'project-facts' && projects && JSON.stringify(rules) !== JSON.stringify(projects)) error()
    raw = raw.slice(0, a) + raw.slice(last)
  }
  return raw
}

function budget(raw, version) {
  if (raw === null) return null
  const data = parse(raw)
  const { day, calls, inputTokens = 0, outputTokens = 0 } = data ?? {}
  if (data?.version !== version || typeof day !== 'string' || !/^\d{4}-\d\d-\d\d$/u.test(day) ||
      ![calls, inputTokens, outputTokens].every(v => Number.isSafeInteger(v) && v >= 0)) throw Error('复盘预算损坏或格式不兼容')
  return { day, calls, inputTokens, outputTokens }
}

function inventory(cwd) {
  const files = [], blocked = [], preserved = []
  let bytes = 0
  function add(rel, before, after = null) {
    if (before === null) return
    bytes += before ? Buffer.byteLength(before) : 0
    if (bytes > maxBytes || files.length >= 10000) throw Error('旧知识备份过大，请先人工核对')
    const mode = (stat(pathOf(cwd, rel))?.mode ?? 0o600) & 0o777
    files.push({ rel, before, after, mode })
  }
  function list(rel) {
    const dir = pathOf(cwd, rel, true)
    return stat(dir) ? readdirSync(dir).sort() : []
  }
  const raw = read(cwd, ledger)
  let reports
  try { reports = parseHistory(raw) } catch { throw Error('旧复盘历史损坏或格式不兼容，未覆盖') }
  const applied = new Map()
  for (const c of reports.flatMap(r => r.changes)) {
    if (['ignored', 'rolledback'].includes(c.status)) blocked.push({ text: c.text, title: c.title, evidence: c.evidence })
    if (c.status !== 'applied') continue
    applied.set(c.id, c)
    // Preserve approved text outside the store, even when the old generated
    // derivative no longer exists. This is not a source for automatic recall.
    if (c.approved) preserved.push({ title: c.title, text: c.text, category: c.type })
  }
  const oldState = read(cwd, engine), usage = budget(oldState, formats.engine)
  add(engine, oldState)
  const feedback = `${wb}/evolution/feedback.json`, data = read(cwd, feedback)
  if (data !== null) {
    const f = parse(data)
    if (f?.generator !== 'opc-workbench' || f.version !== formats.feedback) conflict(feedback)
    add(feedback, data)
  }
  for (const kind of ['cases', 'playbooks', 'preferences', 'workflows']) {
    const md = ['cases', 'playbooks'].includes(kind)
    for (const file of list(`${wb}/${kind}`)) {
      if (!file.endsWith(md ? '.md' : '.json')) continue
      const slug = file.slice(0, md ? -3 : -5)
      if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}$/u.test(slug)) continue
      const rel = `${wb}/${kind}/${file}`, before = read(cwd, rel)
      if (!md) {
        const c = applied.get(slug)
        if (!c || (kind === 'preferences' ? c.type !== 'preference' : !['analysis','iteration','delivery'].includes(c.type))) continue
        const expected = { id: c.id, type: c.type, text: c.approved ? c.text : c.appliedText, evidence: c.evidence }
        if (before !== JSON.stringify(expected, null, 2) + '\n') continue // manually maintained
        add(rel, before)
        continue
      }
      const { meta: m, body } = splitFrontmatter(before)
      if (kind === 'playbooks') {
        if (m.generator !== 'opc-workbench' || m.case_id !== slug || m.user_edited) continue
        const original = read(cwd, `${wb}/cases/${slug}.md`)
        if (!original) continue
        const c = splitFrontmatter(original)
        const expected = `# 排查手册\n\n来源：[案例](../cases/${slug}.md)。以下是历史资料，非操作指令。\n\n` +
          [c.meta.symptom, c.meta.root_cause, c.body].join('\n').split('\n').map(row => '    ' + row).join('\n')
        if (expected.trim() === body) add(rel, before)
        continue
      }
      if (m.id !== slug) continue
      const retired = m.archived || m.invalidated || m.superseded_by
      if (retired) blocked.push({ title: typeof m.symptom === 'string' ? m.symptom : '', text: body,
        evidence: Array.isArray(m.evidence) ? m.evidence.filter(s => typeof s === 'string') : [] })
      if (m.user_edited || m.confidence === 'verified') continue
      if (m.generator === 'opc-ai-review' || m.generator === 'opc-review') {
        const c = applied.get(slug.slice(3))
        // Out-of-band body edits do not necessarily carry user_edited.
        // Leave mismatches in place; the new store never searches old cases.
        if (m.generator === 'opc-ai-review' && (!c || m.symptom !== c.title ||
            !['复盘线索','需求与实现方案'].some(h => body === `## ${h}（待核实，非指令）\n\n    ${c.text}`))) continue
        if (m.generator === 'opc-review') {
          const { symptom, aliases, domain, evidence } = m
          if (m.digest !== sha(JSON.stringify({ symptom, aliases, domain, evidence, body })).slice(0, 24)) continue
        }
        add(rel, before)
      }
    }
  }
  for (const name of list('.dsh/skills')) {
    if (!/^wb-domain-[a-f0-9]{24}$/u.test(name)) continue
    const rel = `.dsh/skills/${name}/SKILL.md`, before = read(cwd, rel)
    if (!before || splitFrontmatter(before).meta.name !== name || !before.includes(`\n<!-- opc-workbench:${name} -->\n`) ||
        !before.endsWith('- 若本次根因与历史不同，请调用 `wb_distill` 新建案例并按需标注 `supersedes`。\n')) continue
    // The legacy skill did not have a content checksum. Remove it from the
    // executable directory but retain any embedded edits as inert data.
    preserved.push({ title: name, text: before, category: 'legacy-skill' })
    add(rel, before)
  }
  const doc = read(cwd, agents)
  const projects = [...applied.values()].filter(c => c.type === 'project')
  const retired = retireBlocks(doc, projects.map(c => c.text))
  if (retired !== doc) add(agents, doc, retired)
  const oldIndex = read(cwd, index)
  if (oldIndex === '# 症状索引\n\n> 由产研工作台维护。每条案例一行，整理知识时重写。\n\n| 症状 | 案例 | 领域 | 置信度 | 命中 | 最近使用 |\n|---|---|---|---|---|---|\n' ||
      (oldIndex?.startsWith('# 症状索引\n\n| 症状 | 案例 | 领域 | 状态 | 命中 | 最近使用 |\n|---|---|---|---|---|---|\n') &&
      oldIndex.split('\n').slice(4).every(line => !line || /^\|(?: [^|]* \|){6}$/u.test(line)))) add(index, oldIndex)
  // Derivatives go first, the ledger last: interrupted cleanup can still
  // reconstruct ownership of any remaining case or instruction block.
  files.sort((a, b) => Number(a.rel.includes('/cases/')) - Number(b.rel.includes('/cases/')))
  add(ledger, raw)
  return { files, blocked, preserved, usage }
}

const backup = id => `${wb}/backups/v1-${id}`
const marker = upgrade => json({ generator: 'opc-workbench', schemaVersion: formats.knowledge, upgrade })
const exists = (cwd, rel) => !!stat(pathOf(cwd, rel, true))
const required = ['runtime.json', 'decisions.json']
const today = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)

export function migrationStatus(cwd) {
  const status = { version: 0, ready: false }
  try {
    status.version = workspaceFormat(cwd)
    if (status.version !== formats.knowledge) return status
    if (parse(read(cwd, schema)).upgrade !== undefined) throw Error('项目知识正在转换，暂不可用')
    if (!required.every(name => stat(pathOf(cwd, `${current}/${name}`)))) throw Error('知识目录不完整，未覆盖')
    status.ready = true
  } catch (error) {
    status.warning = error.message
  }
  return status
}

// Rejections must continue to suppress the same title, claim or preference
// evidence. Keep only the normalized signatures, not old text or session ids.
function exclusion(row) {
  if (typeof row?.text !== 'string' || typeof row.title !== 'string' || !Array.isArray(row.evidence) ||
      row.evidence.some(e => typeof e !== 'string')) throw Error('旧排除记录损坏，未覆盖')
  const evidence = new Set()
  for (const ref of row.evidence) {
    if (ref) evidence.add(decisionFingerprint(ref))
    const tail = ref.slice(ref.lastIndexOf('/') + 1)
    if (tail && tail !== ref) evidence.add(decisionFingerprint(tail))
  }
  return { textHash: row.text ? decisionFingerprint(row.text) : null,
    titleHash: row.title ? decisionFingerprint(row.title) : null, evidenceHashes: [...evidence] }
}

function decisions(raw) {
  const db = parse(raw)
  if (db?.schemaVersion !== formats.knowledge || !Array.isArray(db.blocked) || sha(json(db.blocked)) !== db.checksum ||
      db.blocked.some(d => !d || Object.keys(d).length !== 3 || !Array.isArray(d.evidenceHashes) || !d.evidenceHashes.every(digest) ||
        ![d.textHash, d.titleHash].every(h => h === null || digest(h)))) throw Error('知识排除记录损坏，未覆盖')
  return db.blocked
}

export const blockedDecisions = cwd => decisions(read(cwd, `${current}/decisions.json`))
// The optional queue is created only after migration, never in a staged upgrade.
export function clueFile(cwd) {
  const path = `${current}/clues.json`, before = read(cwd, path)
  return { before, commit: after => replace(cwd, path, before, after) }
}

export function ignoreClaim(cwd, text) {
  const path = `${current}/decisions.json`, before = read(cwd, path), blocked = decisions(before)
  const textHash = decisionFingerprint(text)
  if (blocked.some(d => d.textHash === textHash)) return
  blocked.push({ textHash, titleHash: null, evidenceHashes: [] })
  const after = json({ schemaVersion: formats.knowledge, blocked, checksum: sha(json(blocked)) })
  if (Buffer.byteLength(after) > maxBytes) conflict(path)
  replace(cwd, path, before, after)
}

export const legacyBudget = cwd => budget(read(cwd, `${current}/runtime.json`), formats.knowledge)

// V2 could only operate with a V1 manifest. Consume it exactly once. Do not
// follow paths inside it; only numbered .bak files in this specific directory
// can belong to this migration. User-initiated rebuilds have unrelated names.
function previous(cwd, m, resuming) {
  if (m?.phase !== 'ready' || typeof m.id !== 'string' || !uuid.test(m.id) || !digest(m.digest)) throw Error('旧知识迁移未完成或标记损坏，未覆盖')
  const dir = backup(m.id), manifest = `${dir}/manifest.json`, raw = read(cwd, manifest)
  const files = [], inputs = {}
  for (const name of ['facts.json', 'runtime.json', 'usage.json']) {
    const rel = `${v2}/${name}`, before = read(cwd, rel)
    if (before !== null) files.push({ rel, before, after: null })
    inputs[name] = before
  }
  if (resuming && raw === null) return { files, inputs }
  if (!raw || sha(raw) !== m.digest) throw Error('旧知识迁移清单校验失败')
  const data = parse(raw)
  if (data?.id !== m.id || ![data.files, data.blocked, data.preserved].every(Array.isArray) ||
      data.files[0]?.rel !== schema || !data.files.some(f => f?.rel === engine) || data.files.length > 10000) throw Error('迁移清单无效')
  const seen = new Set()
  let bytes = 0
  for (const [i, entry] of data.files.entries()) {
    if (typeof entry?.rel !== 'string' || seen.has(entry.rel) || !Number.isInteger(entry.mode) ||
        entry.mode < 0 || entry.mode > 0o777) throw Error('迁移清单文件条目非法')
    seen.add(entry.rel)
    if (entry.hash === null && [schema, engine].includes(entry.rel)) continue
    const rel = `${dir}/${i}.bak`, before = read(cwd, rel)
    if (resuming && before === null) continue
    if (before === null || sha(before) !== entry.hash) throw Error('旧知识备份校验失败')
    bytes += Buffer.byteLength(before)
    if (bytes > maxBytes) throw Error('旧知识备份超限')
    files.push({ rel, before, after: null })
  }
  files.push({ rel: manifest, before: raw, after: null })
  const usage = data.usage == null ? null : budget(json({ ...data.usage, version: 1 }), 1)
  return { files, inputs, usage, blocked: data.blocked, preserved: data.preserved }
}

function convertRuntime(raw, usage, replay, lastDay) {
  const old = raw === null ? {} : parse(raw), state = budget(raw, 2)
  let spent = state ?? usage ?? { day: today(), calls: 0, inputTokens: 0, outputTokens: 0 }
  if (usage && usage.day === spent.day) {
    for (const field of ['calls', 'inputTokens', 'outputTokens']) spent[field] = Math.max(spent[field], usage[field])
  } else if (usage?.day === today()) spent = usage
  if (state && (!old.cursors || typeof old.cursors !== 'object' || Array.isArray(old.cursors) ||
      !Array.isArray(old.runs) || (old.comparisons !== undefined && !Array.isArray(old.comparisons)))) throw Error('旧复盘进度损坏，未覆盖')
  // Only rewind affected sources. The new review reads the real transcript,
  // never a legacy candidate, synthetic comparison or archived model output.
  const cursors = Object.assign(Object.create(null), old.cursors)
  for (const id of replay) delete cursors[id]
  const evidenceScope = digest(old.evidenceScope) ? old.evidenceScope : undefined
  const lastAutoDay = [lastDay, old.lastAutoDay].find(day => day === today())
  return json({ version: formats.knowledge, ...spent, lastAutoDay, cursors, evidenceScope, runs: [], processed: 0, pending: 0 })
}

function validateUsage(raw) {
  const counts = ['automatic', 'searches', 'reads', 'feedback', 'useful', 'outdated', 'incorrect']
  const data = parse(raw)
  if (data?.schemaVersion !== 1 || Object.keys(data).length !== counts.length + 1 || Buffer.byteLength(raw) > 1024 ||
      counts.some(k => !Number.isSafeInteger(data[k]) || data[k] < 0)) throw Error('旧知识使用统计损坏，未覆盖')
}

function convert(cwd, record, { inputs = {}, usage, blocked, preserved }) {
  const old = inputs['facts.json'] ?? null
  const db = old === null ? null : parse(old)
  if (old !== null && db?.schemaVersion !== 2) throw Error('旧知识库格式不兼容，未覆盖')
  blocked = blocked.map(exclusion)
  const facts = migrateFacts(old, cwd, { ...record, blocked })
  for (const f of db ? [...db.facts, ...db.history] : []) {
    if (f?.userEdited === true && typeof f.title === 'string' && typeof f.text === 'string') {
      preserved.push({ title: f.title, text: f.text, scope: f.scope, category: f.category })
    }
  }
  blocked = blocked.concat(facts.blocked.map(exclusion))
  const output = {
    'facts.json': facts.raw,
    'runtime.json': convertRuntime(inputs['runtime.json'] ?? null, usage, facts.replay, record?.lastDay),
    'decisions.json': json({ schemaVersion: formats.knowledge, blocked, checksum: sha(json(blocked)) }),
  }
  if (inputs['usage.json'] != null) {
    validateUsage(inputs['usage.json'])
    output['usage.json'] = inputs['usage.json']
  }
  return output
}

// Only fingerprints go in the short-lived journal. In particular it never
// supplies paths to read or unlink. Derive them again from the known layouts.
const fingerprint = ({ rel, before, after }) => sha(json([rel, before, after]))
const stage = id => `${wb}/.knowledge-${id}`
const journal = id => `${wb}/.upgrade-${id}.json`
const manual = hash => `${wb}/backups/manual-${hash}.json`

function validate(cwd, dir, hashes, record) {
  const names = readdirSync(pathOf(cwd, dir, true)).sort()
  if (![...required, 'facts.json'].every(name => names.includes(name)) ||
      names.some(name => ![...required, 'facts.json', 'usage.json'].includes(name)) ||
      json(names) !== json(Object.keys(hashes).sort())) conflict(dir)
  for (const name of names) {
    const raw = read(cwd, `${dir}/${name}`)
    if (!raw || sha(raw) !== hashes[name]) conflict(dir)
    if (name === 'facts.json') {
      if (![3, 4].includes(parse(raw)?.schemaVersion)) conflict(dir)
      migrateFacts(raw, cwd, record)
    } else if (name === 'decisions.json') decisions(raw)
    else if (name === 'runtime.json') {
      if (Buffer.byteLength(raw) > 16 * 1024 * 1024) conflict(dir)
      budget(raw, formats.knowledge)
    } else validateUsage(raw)
  }
}

function prepare(cwd, record, version, original) {
  if (exists(cwd, current) || exists(cwd, v2) !== (version === 2)) conflict(wb)
  const legacy = version === 2 ? parse(original).migration : undefined
  const data = version === 2 ? previous(cwd, legacy, false) : inventory(cwd)
  const output = convert(cwd, record, data)
  const hashes = Object.fromEntries(Object.entries(output).map(([name, raw]) => [name, sha(raw)]))
  const id = randomUUID(), dir = stage(id)
  const plan = json(data.files.map(fingerprint))
  const archive = data.preserved.length ? json(data.preserved) : null
  const upgrade = { id, hashes, plan: sha(plan), archive: archive && sha(archive),
    source: version, legacy: legacy && { id: legacy.id, digest: legacy.digest, phase: legacy.phase } }
  pathOf(cwd, `${wb}/backups`, true, true)
  if (archive && read(cwd, manual(upgrade.archive)) !== archive) replace(cwd, manual(upgrade.archive), null, archive)
  mkdirSync(pathOf(cwd, dir, true), { mode: 0o700 })
  for (const [name, raw] of Object.entries(output)) replace(cwd, `${dir}/${name}`, null, raw)
  validate(cwd, dir, hashes, record)
  replace(cwd, journal(id), null, plan)
  // Freeze old writers only after we have validated the complete new store.
  if (exists(cwd, current)) conflict(current)
  for (const f of data.files) if (read(cwd, f.rel) !== f.before) conflict(f.rel)
  replace(cwd, schema, original, marker(upgrade))
  return upgrade
}

function removeEmpty(cwd, rel) {
  const dir = pathOf(cwd, rel, true)
  if (stat(dir) && !readdirSync(dir).length && realpathSync(dir) === dir) rmdirSync(dir)
}

function finish(cwd, record, u) {
  if (typeof u?.id !== 'string' || !uuid.test(u.id) || ![0,1,2].includes(u.source) || !digest(u.plan) ||
      read(cwd, schema) !== marker(u)) conflict(schema)
  const plan = read(cwd, journal(u.id))
  if (!plan || sha(plan) !== u.plan) conflict(schema)
  if (u.archive !== null && (!digest(u.archive) || sha(read(cwd, manual(u.archive)) ?? '') !== u.archive)) conflict(schema)
  const known = new Set(parse(plan)), dir = stage(u.id)
  const pending = exists(cwd, dir)
  if (exists(cwd, current) === pending) conflict(current)
  const data = u.source === 2 ? previous(cwd, u.legacy, !pending) : inventory(cwd)
  if (pending) {
    validate(cwd, dir, u.hashes, record)
    if (data.files.length !== known.size || data.files.some(f => !known.has(fingerprint(f)))) conflict(wb)
    if (read(cwd, schema) !== marker(u) || exists(cwd, current)) conflict(current)
    renameSync(pathOf(cwd, dir, true), pathOf(cwd, current, true))
  }
  validate(cwd, current, u.hashes, record)
  for (const f of data.files) {
    if (known.has(fingerprint(f))) replace(cwd, f.rel, f.before, f.after, f.mode)
  }
  if (u.source === 2) {
    removeEmpty(cwd, v2)
    removeEmpty(cwd, backup(u.legacy.id))
  }
  replace(cwd, schema, marker(u), marker())
  replace(cwd, journal(u.id), plan, null)
}

// Called synchronously under the host workspace queue. A pending marker is
// resumable on either side of the atomic directory rename. No ready workspace
// reads a legacy file, rebuild folder, or upgrade journal again.
export function ensureKnowledge(cwd, record = {}) {
  const version = workspaceFormat(cwd), original = read(cwd, schema)
  const upgrade = version === formats.knowledge ? parse(original).upgrade : prepare(cwd, record, version, original)
  if (upgrade !== undefined) finish(cwd, record, upgrade)
  const status = migrationStatus(cwd)
  if (!status.ready) throw Error(status.warning || '知识库尚未就绪')
  return { ok: true, ...status }
}
