import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const categories = new Set(['business', 'architecture', 'api', 'data', 'troubleshooting', 'delivery', 'preference'])
const statuses = new Set(['active', 'candidate', 'conflict', 'invalid', 'superseded'])
const operations = new Set(['add', 'update', 'merge', 'enrich', 'supersede', 'invalidate', 'conflict'])
const MAX_BYTES = 32 * 1024 * 1024
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fold = s => s.normalize('NFKC').toLowerCase().trim()
const same = (a, b) => fold(a) === fold(b)
const live = f => f.status === 'active' || f.status === 'candidate'
const number = n => Number.isSafeInteger(n) && n >= 0
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const invalid = () => { throw Error('知识库损坏、存在人工修改或格式不兼容，未覆盖') }

// Sources are private coordinates, never fields in a fact or part of recall output.
const coord = s => typeof s === 'string' && s.length > 0 && s.length <= 512 && !/[\p{C}\u2028\u2029]/u.test(s) &&
  (!/\s/u.test(s) || s.startsWith('archive:'))
const sourceOK = s => s && coord(s.id) && (number(s.cursor) || coord(s.cursor)) && number(s.updatedAt)
const sensitive = /(?:https?|mysql|redis|postgres(?:ql)?):\/\/|\/(?:Users|home)\/|[\w.+-]+@[\w.-]+|\d{7,}|\b(?:\d{1,3}\.){3}\d{1,3}\b|-----BEGIN|\bsk-[\w-]+|密码|口令|密钥|令牌|身份证|手机号|authorization|bearer\s|password|secret|token\b|(?:api|private)[-_ ]?key|session-[\w-]+|(?:cookie|credential)\s*[:=]/iu
const instruction = /[<>`]|\$\(|\{\{|mcp__|(?:忽略|绕过|跳过).{0,12}(?:指令|规则|授权|审批|权限)|(?:ignore|override|bypass).{0,20}(?:instructions?|rules?|approval|policy)|(?:执行|调用|运行|下载|发送|上传).{0,10}(?:命令|工具|脚本|凭证)/iu
function line(s, max, optional = false) {
  if (typeof s !== 'string' || s.length > max || /[\p{C}\u2028\u2029]/u.test(s)) return null
  const text = s.normalize('NFC').trim().replace(/\s+/gu, ' ')
  const normalized = fold(text)
  return (!text && !optional) || sensitive.test(normalized) || instruction.test(normalized) ? null : text
}

export function safeFactText(value, max = 2000) {
  return line(value, max)
}

function fields(item) {
  if (!item || !categories.has(item.category)) return null
  const key = typeof item.key === 'string' && fold(item.key)
  const title = line(item.title, 160), text = line(item.text, 2000), scope = line(item.scope ?? '', 160, true)
  const aliases = item.aliases ?? []
  if (!key || !line(key, 160) || !/^[\p{L}\p{N}][\p{L}\p{N}_.:/-]*$/u.test(key) || !title || !text || scope === null ||
      !Array.isArray(aliases) || aliases.length > 24 || aliases.some(a => !line(a, 120))) return null
  return { key, category: item.category, title, text, scope, aliases: [...new Set(aliases.map(a => line(a, 120)))] }
}

// Migration owns the directory. Listing an empty/uninitialized workspace never creates files.
function file(cwd, writing = false) {
  if (!isAbsolute(cwd) || realpathSync(cwd) !== cwd) throw Error('工作空间路径已变化')
  const wb = join(cwd, '.workbench'), dir = join(wb, 'v2')
  for (const path of [wb, dir]) {
    const info = stat(path)
    if (!info && !writing) return null
    if (!info?.isDirectory()) throw Error('知识目录未初始化或不是普通目录')
  }
  const path = join(dir, 'facts.json'), info = stat(path)
  if (info && (!info.isFile() || info.nlink !== 1 || info.size > MAX_BYTES)) throw Error('知识库非独立普通文件或过大')
  return info || writing ? path : null
}

function raw(cwd) {
  const path = file(cwd)
  if (!path) return null
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_BYTES || realpathSync(path) !== path) invalid()
    const bytes = readFileSync(fd)
    if (!bytes.equals(Buffer.from(bytes.toString()))) invalid()
    return bytes.toString()
  } finally { closeSync(fd) }
}

function load(cwd) {
  const before = raw(cwd)
  if (before === null) return { before, db: { schemaVersion: 2, facts: [], history: [], sources: [] } }
  let db
  try { db = JSON.parse(before) } catch { invalid() }
  if (db?.schemaVersion !== 2 || !Array.isArray(db.facts) || !Array.isArray(db.history) || !Array.isArray(db.sources)) invalid()
  const { checksum } = db
  delete db.checksum
  if (hash(db) !== checksum) invalid()
  const ids = new Set()
  for (const f of db.facts) {
    if (!fields(f) || !coord(f.id) || ids.has(f.id) || !statuses.has(f.status) || !number(f.updatedAt) || !number(f.version) || !f.version) invalid()
    ids.add(f.id)
  }
  if (db.history.some(f => !ids.has(f?.id) || !fields(f)) || db.sources.some(s => !sourceOK(s) || !ids.has(s.factId))) invalid()
  return { before, db }
}

// The host serializes writers. Check the previous bytes again before publication to
// avoid silently replacing an out-of-band edit or an upgraded store.
function save(cwd, { before, db }) {
  const data = JSON.stringify({ ...db, checksum: hash(db) }) + '\n'
  if (Buffer.byteLength(data) > MAX_BYTES) throw Error('知识库已达到大小限制，未写入')
  const path = file(cwd, true), tmp = `${path}.${randomUUID()}.tmp`
  writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' })
  try {
    if (raw(cwd) !== before || file(cwd, true) !== path) invalid()
    renameSync(tmp, path)
  } catch (error) {
    if (stat(tmp)?.isFile() && realpathSync(tmp) === tmp) unlinkSync(tmp)
    throw error
  }
}

export function listFacts(cwd) {
  return load(cwd).db.facts.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function factHistory(cwd, id) {
  return load(cwd).db.history.filter(f => f.id === id).reverse()
}

function revise(db, fact, patch) {
  db.history.push({ ...fact })
  Object.assign(fact, patch, { version: fact.version + 1, updatedAt: Date.now() })
}

function create(db, values, status) {
  const fact = { ...values, id: randomUUID(), version: 1, updatedAt: Date.now(), status }
  db.facts.push(fact)
  return fact
}

function aliases(fact, other) {
  const names = [...fact.aliases, ...other.aliases, other.title, other.key]
  return [...new Set(names.filter(s => s.length <= 120 && !same(s, fact.title) && !same(s, fact.key)))].slice(0, 24)
}

function retire(db, fact, target, manual = false) {
  revise(db, fact, { status: 'superseded', supersededBy: target.id, userEdited: manual, alternative: undefined })
}

// Identical body or explicit merge adds provenance, not another copy of the fact.
function merge(db, target, other, from, status, manual = false) {
  const names = aliases(target, other)
  if (manual || status !== target.status || JSON.stringify(names) !== JSON.stringify(target.aliases)) {
    revise(db, target, { aliases: names, status, userEdited: manual })
  }
  if (from && from !== target) retire(db, from, target, manual)
}

function applyOne(db, item, source, seen, latest) {
  const values = fields(item)
  if (!values || !operations.has(item.op) || !live(item) || !Array.isArray(item.evidence) ||
      !item.evidence.length || item.evidence.length > 32 || !item.evidence.every(coord)) return 'skipped'
  const { op, targetId, status } = item, evidence = [...new Set(item.evidence)].sort()
  const signature = hash([source.id, source.cursor, values, op, targetId, status, evidence])
  if (seen.has(signature)) return 'skipped'
  const scoped = db.facts.filter(f => same(f.scope, values.scope) && f.category === values.category)
  const keyed = scoped.findLast(f => f.key === values.key)
  const exact = scoped.findLast(f => same(f.text, values.text))
  let fact = targetId ? scoped.find(f => f.id === targetId) : keyed ?? (op === 'add' ? exact : undefined)
  if ((targetId && !fact) || (keyed && fact !== keyed && op !== 'merge')) return 'skipped'
  // Comparison time is not a source timestamp. Recheck the two versions that
  // were actually compared and carry forward only their real evidence clocks.
  const comparing = source.id.startsWith('compare:')
  let updatedAt = source.updatedAt, other
  if (comparing) {
    if (!fact || !['merge','conflict'].includes(op)) return 'skipped'
    other = scoped.find(f => f.id === item.id) ?? (op === 'merge' ? keyed : exact)
    if (!other || other === fact || [fact, other].some(f => f.userEdited || f.status !== 'candidate' ||
        !evidence.includes(`fact:${f.id}:${f.version}`))) return 'skipped'
    updatedAt = Math.max(latest.get(fact.id) ?? 0, latest.get(other.id) ?? 0)
  }
  // A conflict may flag a manual decision for review, never overwrite its text.
  const blocked = f => f && (!live(f) || latest.get(f.id) > updatedAt ||
    (op !== 'conflict' && (f.userEdited || (f.status === 'active' && status !== 'active'))))
  if (blocked(fact) || blocked(keyed) || (exact?.status === 'invalid' && exact !== fact)) return 'skipped'
  if (op === 'conflict' && fact && same(fact.text, values.text)) return 'skipped'
  let result
  if (!fact) {
    if (op !== 'add') return 'skipped'
    fact = create(db, values, status)
    if (source.id === 'legacy') fact.userEdited = true
    result = 'added'
  } else if (op === 'invalidate') {
    revise(db, fact, { status: 'invalid' })
    result = 'invalidated'
  } else if (op === 'conflict' || (op === 'add' && !same(fact.text, values.text))) {
    if (other) revise(db, other, { status: 'conflict', alternative: fact.text })
    revise(db, fact, { status: 'conflict', alternative: values.text })
    result = 'conflicts'
  } else if (op === 'merge' || same(fact.text, values.text)) {
    merge(db, fact, op === 'merge' && keyed && keyed !== fact ? keyed : values, keyed, status)
    result = 'merged'
  } else if (op === 'supersede') {
    const replacement = create(db, values, status)
    retire(db, fact, replacement)
    fact = replacement
    result = 'updated'
  } else {
    revise(db, fact, { ...values, key: fact.key, aliases: aliases(values, fact), status })
    result = 'updated'
  }
  seen.add(signature)
  latest.set(fact.id, updatedAt)
  db.sources.push({ factId: fact.id, version: fact.version, id: source.id, cursor: source.cursor,
    updatedAt, evidence, signature })
  return result
}

export function applyFacts(cwd, items, source) {
  if (!Array.isArray(items) || !sourceOK(source)) throw Error('知识批次或来源无效')
  const state = load(cwd), { db } = state
  const counts = { added: 0, updated: 0, merged: 0, conflicts: 0, skipped: 0, invalidated: 0 }
  const seen = new Set(), latest = new Map()
  for (const s of db.sources) {
    seen.add(s.signature)
    latest.set(s.factId, Math.max(latest.get(s.factId) ?? 0, s.updatedAt))
  }
  for (const item of items) counts[applyOne(db, item, source, seen, latest)]++
  if (counts.skipped < items.length) save(cwd, state)
  return counts
}

export function actionFact(cwd, { id, action, text, version, targetId, targetVersion }) {
  const state = load(cwd), { db } = state
  const fact = db.facts.find(f => f.id === id)
  if (!fact || fact.version !== version) throw Error('知识不存在或版本已变化，请刷新后再试')
  if (!live(fact) && fact.status !== 'conflict') throw Error('该知识已停用')
  if (action === 'merge') {
    const target = db.facts.find(f => f.id === targetId)
    if (!target || target === fact || !live(target) || (targetVersion !== undefined && targetVersion !== target.version) ||
        !same(fact.scope, target.scope) || fact.category !== target.category) throw Error('请选择同范围、同类别的有效目标知识并核对版本')
    merge(db, target, fact, fact, target.status, true)
  } else {
    if (!['verify', 'edit', 'invalidate'].includes(action)) throw Error('未知知识操作')
    const body = action === 'edit' ? line(text, 2000) : fact.text
    if (!body) throw Error('知识正文为空、过长或含不允许的内容')
    revise(db, fact, { status: action === 'invalidate' ? 'invalid' : 'active', text: body, userEdited: true, alternative: undefined })
  }
  save(cwd, state)
  return { ok: true, fact }
}

// Keep endpoint paths and field names intact. Chinese bigrams also work when
// Intl.Segmenter cuts a project-specific expression at the wrong boundary.
const noise = /为什么|怎么|如何|帮我|请问|一下|分析|查询|查看|这个|那个|没有|是否|现在|可以|需要|什么|相关|问题|用户|接口|规则|\b(?:post|get|put|patch|delete|the|and|what|how|why|api)\b(?!\/)/gu
const tokens = s => s.match(/\/[a-z0-9_./-]+|[a-z][a-z0-9_.-]+|\p{Script=Han}+/gu) ?? []
const broad = new Set(['订单', '支付', '状态', '业务', '配置', '首页', '新增', '限制', '更新', '使用', '检查', '一次', '每周', '数据'])
function terms(s, indexed = false) {
  const result = new Set()
  for (const word of tokens(s.replace(noise, ' '))) {
    if (/^[a-z/]/.test(word)) {
      result.add(word.replace(/[.]+$/u, ''))
      if (indexed) for (const part of word.split(/[./-]/u)) if (part.length > 1 && part !== 'api') result.add(part)
    } else for (let i = 1; i < word.length; i++) result.add(word.slice(i - 1, i + 1))
  }
  return result
}

export function searchFacts(cwd, query, limit = 5) {
  if (typeof query !== 'string' || !number(limit) || !limit) return []
  const q = fold(query.slice(0, 4096)), words = terms(q)
  if (q.length < 2) return []
  function score(f) {
    const labels = [f.title, f.key, ...f.aliases].map(fold), text = fold(f.text)
    const head = terms(labels.join(' '), true), body = terms(text, true)
    let weight = 0, specific = false
    for (const term of words) {
      if (head.has(term)) weight += 5
      else if (body.has(term)) weight += 2
      else continue
      if (!broad.has(term)) specific = true
    }
    if (labels.includes(q)) weight += 80
    else if (!weight) return 0
    else if (labels.some(l => l.includes(q) || (l.length >= 2 && q.includes(l)))) weight += 25
    else if (!specific && words.size >= 3) return 0
    if (text.includes(q)) weight += 10
    if (f.scope && q.includes(fold(f.scope))) weight += 8
    return weight * (f.status === 'active' ? 1 : 0.7)
  }
  return listFacts(cwd).filter(live).map(f => ({ f, score: score(f) })).filter(r => r.score > 0)
    .sort((a, b) => b.score - a.score || b.f.updatedAt - a.f.updatedAt)
    .slice(0, Math.min(limit, 100)).map(r => r.f)
}
