import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeFactText } from './facts.js'
import { splitFrontmatter } from './frontmatter.js'
import { history } from './memory.js'
import { formats, workspaceFormat } from './schema.js'

const wb = '.workbench', schema = `${wb}/schema.json`, current = `${wb}/v2`
const engine = `${wb}/evolution/engine-state.json`, ledger = `${wb}/evolution/memory.json`
const agents = 'AGENTS.md', index = `${wb}/INDEX.md`
const counts = () => ({ cases: 0, reviews: 0, preferences: 0, workflows: 0, skills: 0, playbooks: 0 })
const sha = s => createHash('sha256').update(s).digest('hex')
const json = o => JSON.stringify(o) + '\n'
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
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
  const p = pathOf(cwd, rel)
  if (!stat(p)) return null
  const raw = readFileSync(p)
  if (!raw.equals(Buffer.from(raw.toString()))) throw Error(`${rel} 不是 UTF-8 文本`)
  return raw.toString()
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

function restoredEngine(raw, usage) {
  if (!usage) return raw
  const old = budget(raw, formats.engine)
  if (old?.day > usage.day) return raw
  const next = { ...usage }
  if (old?.day === usage.day) for (const k of ['calls', 'inputTokens', 'outputTokens']) next[k] = Math.max(old[k], usage[k])
  if (JSON.stringify(next) === JSON.stringify(old)) return raw
  return json({ ...(raw ? parse(raw) : { version: formats.engine, marks: {} }), ...next })
}

function inventory(cwd) {
  const totals = counts(), files = [], blocked = [], preserved = []
  let bytes = 0
  function add(rel, before) {
    bytes += before ? Buffer.byteLength(before) : 0
    if (bytes > maxBytes || files.length >= 10000) throw Error('旧知识备份过大，请先人工核对')
    const mode = (stat(pathOf(cwd, rel))?.mode ?? 0o600) & 0o777
    files.push({ rel, before, mode })
  }
  function list(rel) {
    const dir = pathOf(cwd, rel, true)
    return stat(dir) ? readdirSync(dir).sort() : []
  }
  function preserve(title, body, category, scope) {
    const clean = s => typeof s === 'string' ? s.replace(/\s+/gu, ' ').trim() : ''
    const text = safeFactText(clean(body))
    title = safeFactText(clean(title), 160)
    scope = safeFactText(clean(scope), 160) ?? ''
    if (title && text && !/session-[\w-]+/iu.test(`${title} ${text} ${scope}`)) {
      preserved.push({ title, text, category, scope })
    }
  }
  add(schema, read(cwd, schema))
  const raw = read(cwd, ledger)
  let reports
  try { reports = history(cwd) } catch { throw Error('旧复盘历史损坏或格式不兼容，未覆盖') }
  if (raw !== null) add(ledger, raw)
  totals.reviews = reports.length
  const applied = new Map()
  for (const c of reports.flatMap(r => r.changes)) {
    if (['ignored', 'rolledback'].includes(c.status)) blocked.push({ text: c.text, title: c.title, evidence: c.evidence })
    if (c.status !== 'applied') continue
    applied.set(c.id, c)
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
      totals[kind]++
      if (!md) {
        const c = applied.get(slug)
        if (!c || (kind === 'preferences' ? c.type !== 'preference' : !['analysis','iteration','delivery'].includes(c.type))) continue
        const expected = { id: c.id, type: c.type, text: c.approved ? c.text : c.appliedText, evidence: c.evidence }
        if (before !== JSON.stringify(expected, null, 2) + '\n') continue // manually maintained
        if (c.approved) preserve(c.title, c.text, kind === 'preferences' ? 'preference' : 'delivery', c.type)
        add(rel, before)
        continue
      }
      const { meta: m, body } = splitFrontmatter(before)
      if (kind === 'playbooks') {
        if (m.generator === 'opc-workbench' && m.case_id === slug && !m.user_edited) add(rel, before)
        continue
      }
      if (m.id !== slug) continue
      const retired = m.archived || m.invalidated || m.superseded_by
      if (retired) blocked.push({ title: typeof m.symptom === 'string' ? m.symptom : '', text: body,
        evidence: Array.isArray(m.evidence) ? m.evidence.filter(s => typeof s === 'string') : [] })
      if (m.user_edited || m.confidence === 'verified') {
        if (!retired && !m.drifted && !m.stale) preserve(m.symptom, m.user_edited ? body : m.root_cause, 'troubleshooting', m.domain)
        continue
      }
      if (m.generator === 'opc-ai-review' || m.generator === 'opc-review') {
        const c = applied.get(slug.slice(3))
        // Out-of-band body edits do not necessarily carry user_edited.
        // Leave mismatches in place; V2 never searches the old cases tree.
        if (m.generator === 'opc-ai-review' && c && (m.symptom !== c.title ||
            !['复盘线索','需求与实现方案'].some(h => body === `## ${h}（待核实，非指令）\n\n    ${c.text}`))) continue
        if (m.generator === 'opc-review' && m.digest) {
          const { symptom, aliases, domain, evidence } = m
          if (m.digest !== sha(JSON.stringify({ symptom, aliases, domain, evidence, body })).slice(0, 24)) continue
        }
        if (!retired && c?.type === 'knowledge' && c.approved) preserve(c.title, c.text, 'business', m.domain)
        add(rel, before)
      }
    }
  }
  for (const name of list('.dsh/skills')) {
    if (!/^wb-domain-[a-z0-9-]+$/u.test(name)) continue
    const rel = `.dsh/skills/${name}/SKILL.md`, before = read(cwd, rel)
    if (!before?.split(/\r?\n/u).includes(`<!-- opc-workbench:${name} -->`)) continue
    totals.skills++
    add(rel, before)
  }
  const doc = read(cwd, agents)
  const projects = [...applied.values()].filter(c => c.type === 'project')
  if (retireBlocks(doc, projects.map(c => c.text)) !== doc) {
    add(agents, doc)
    if (doc.includes('<!-- opc-workbench:project-facts:start -->')) {
      for (const c of projects) if (c.approved) preserve(c.title, c.text, 'business', '项目经验')
    }
  }
  const oldIndex = read(cwd, index)
  if (oldIndex?.startsWith('# 症状索引\n\n| 症状 | 案例 | 领域 | 状态 | 命中 | 最近使用 |\n|---|---|---|---|---|---|\n') &&
      oldIndex.split('\n').slice(4).every(line => !line || /^\|(?: [^|]* \|){6}$/u.test(line))) add(index, oldIndex)
  const key = s => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')
  const denied = new Set(blocked.map(c => key(c.text)).filter(Boolean))
  return { files, counts: totals, blocked, preserved: preserved.filter(f => !denied.has(key(f.text))), usage }
}

const backup = id => `${wb}/backups/v1-${id}`
const version = (m, phase) => json({ generator: 'opc-workbench', schemaVersion: formats.knowledge, migration: { ...m, phase } })

function marker(cwd) {
  if (workspaceFormat(cwd) !== formats.knowledge) return null
  const m = parse(read(cwd, schema)).migration
  if (!uuid.test(m?.id) || !/^[0-9a-f]{64}$/u.test(m.digest) || !['installing','ready','restoring'].includes(m.phase) ||
      !Object.keys(counts()).every(k => Number.isSafeInteger(m.counts?.[k]) && m.counts[k] >= 0)) throw Error('迁移标记不完整')
  if (!stat(pathOf(cwd, `${backup(m.id)}/manifest.json`))) throw Error('迁移清单缺失')
  return m
}

function manifest(cwd, m) {
  const raw = read(cwd, `${backup(m.id)}/manifest.json`)
  if (!raw || sha(raw) !== m.digest) throw Error('迁移清单校验失败')
  const data = parse(raw)
  if (data?.id !== m.id || ![data.files, data.blocked, data.preserved].every(Array.isArray) ||
      !data.files.length || data.files.length > 10000) throw Error('迁移清单无效')
  return data
}

export function migrationStatus(cwd) {
  const status = { version: 0, ready: false, canRestore: false, counts: counts() }
  try {
    status.version = workspaceFormat(cwd)
    const exists = !!stat(pathOf(cwd, current, true))
    if (status.version !== formats.knowledge) {
      if (exists) conflict(current)
      status.counts = inventory(cwd).counts
    } else {
      const m = marker(cwd)
      status.canRestore = true
      for (const k of Object.keys(status.counts)) status.counts[k] = m.counts[k]
      if (m.phase !== 'ready' || !exists) {
        status.interrupted = true
        status.warning = '知识迁移或恢复未完成，请先从备份恢复旧版。'
      } else status.ready = true
    }
  } catch (error) {
    status.warning = error instanceof SyntaxError ? '旧知识记录格式损坏，未覆盖' : error.message
  }
  return status
}

function decisions(cwd) {
  const m = marker(cwd)
  if (!m) return inventory(cwd)
  if (m.phase !== 'ready') throw Error('迁移中断，请先恢复')
  return manifest(cwd, m)
}

// Host only. Nothing in these untrusted records is a prompt, a grant, or a
// verified V2 fact. The caller must run the usual V2 validation on candidates.
export const blockedDecisions = cwd => decisions(cwd).blocked
export const preservedFacts = cwd => decisions(cwd).preserved
export const legacyBudget = cwd => decisions(cwd).usage

function allowed(rel) {
  return [schema, agents, index, engine, ledger, `${wb}/evolution/feedback.json`].includes(rel) ||
    /^\.workbench\/(cases|playbooks)\/[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}\.md$/u.test(rel) ||
    /^\.workbench\/(preferences|workflows)\/[a-f0-9-]{36}\.json$/u.test(rel) ||
    /^\.dsh\/skills\/wb-domain-[a-z0-9-]+\/SKILL\.md$/u.test(rel)
}

function verifyBackup(cwd, m) {
  const data = manifest(cwd, m), seen = new Set()
  let bytes = 0
  const files = data.files.map(({ rel, hash, mode }, i) => {
    if (typeof rel !== 'string' || !allowed(rel) || seen.has(rel) || !Number.isInteger(mode) || mode < 0 || mode > 0o777 ||
        (hash === null && rel !== schema && rel !== engine)) throw Error('迁移清单文件条目非法')
    seen.add(rel)
    const before = hash === null ? null : read(cwd, `${backup(m.id)}/${i}.bak`)
    if (hash !== null && (before === null || sha(before) !== hash)) throw Error('旧知识备份校验失败')
    bytes += before ? Buffer.byteLength(before) : 0
    if (bytes > maxBytes) throw Error('旧知识备份超限')
    return { rel, mode, before, after: rel === agents ? retireBlocks(before) : null }
  })
  if (files[0].rel !== schema || !seen.has(engine)) throw Error('迁移清单条目缺失')
  return files
}

// The only entry point that initiates migration. Called AFTER explicit Host
// confirmation. Persist and read back the complete snapshot before touching V1.
export function migrateWorkspace(cwd) {
  const existing = marker(cwd)
  if (existing) {
    if (!migrationStatus(cwd).ready) throw Error('知识迁移未完成，请先恢复旧版')
    return { ok: true, message: '项目已启用 V2 知识库，未重复迁移。' }
  }
  if (stat(pathOf(cwd, current, true))) conflict(current)
  const { files, counts, ...state } = inventory(cwd)
  const id = randomUUID(), dir = backup(id)
  pathOf(cwd, `${wb}/backups`, true, true)
  mkdirSync(pathOf(cwd, dir, true), { mode: 0o700 })
  const entries = files.map(({ rel, mode, before }, i) => {
    if (before !== null) replace(cwd, `${dir}/${i}.bak`, null, before)
    return { rel, mode, hash: before === null ? null : sha(before) }
  })
  const raw = json({ id, ...state, files: entries })
  if (Buffer.byteLength(raw) > maxBytes) throw Error('迁移清单超限')
  replace(cwd, `${dir}/manifest.json`, null, raw)
  const m = { id, digest: sha(raw), counts }
  const [original, ...ops] = verifyBackup(cwd, m)
  for (const { rel, before } of ops) if (read(cwd, rel) !== before) conflict(rel)
  // A crash after this write leaves a recoverable, non-ready V2 marker. Old
  // plugins must refuse to write even while only some files have been retired.
  const pending = version(m, 'installing')
  replace(cwd, schema, original.before, pending)
  mkdirSync(pathOf(cwd, current, true), { mode: 0o700 })
  for (const { rel, mode, before, after } of ops) replace(cwd, rel, before, after, mode)
  replace(cwd, schema, pending, version(m, 'ready'))
  return { ok: true, message: '已校验备份并启用 V2，旧自动资料已隔离，原始档案与人工资料保留。' }
}

// Rollback is resumable: preflight every destination before the first change;
// accept only the exact old or retired bytes after an interrupted transaction.
export function restoreWorkspace(cwd) {
  const m = marker(cwd)
  if (!m) throw Error('当前工作区没有可恢复的 V2 备份')
  const [original, ...ops] = verifyBackup(cwd, m)
  const archive = `${backup(m.id)}/v2`
  const activeDir = pathOf(cwd, current, true), archivedDir = pathOf(cwd, archive, true)
  const active = !!stat(activeDir)
  if (stat(archivedDir) && (active || m.phase !== 'restoring')) conflict(archive)
  const currentUsage = read(cwd, `${active ? current : archive}/runtime.json`)
  const usage = budget(currentUsage, formats.knowledge)
  for (const op of ops) {
    const value = read(cwd, op.rel)
    if (op.rel === engine) op.before = restoredEngine(op.before, usage)
    if (value !== op.after && !(m.phase !== 'ready' && value === op.before)) conflict(op.rel)
    op.after = value
  }
  const pending = version(m, 'restoring')
  replace(cwd, schema, version(m, m.phase), pending)
  // Never delete V2 knowledge or any newly created V2 file during rollback.
  if (active) {
    if (realpathSync(activeDir) !== activeDir || stat(pathOf(cwd, archive, true)) || read(cwd, `${current}/runtime.json`) !== currentUsage) conflict(current)
    renameSync(activeDir, archivedDir)
  }
  for (const { rel, mode, before, after } of ops) replace(cwd, rel, after, before, mode)
  replace(cwd, schema, pending, original.before, original.mode)
  return { ok: true, message: '已恢复旧版知识和托管内容，V2 资料已单独归档。' }
}
