import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { approved, archiveName, blocked as wasBlocked, decisionFingerprint, evidenceFreshness, legacyGrounded, preferenceText, reusable, safeFactText as line, supportedScope } from './verification.js'
import { sanitizePath } from './redact.js'
export { safeFactText } from './verification.js'

const categories = new Set(['business', 'architecture', 'api', 'data', 'troubleshooting', 'delivery', 'preference'])
const contextual = new Set(['business', 'architecture', 'troubleshooting', 'delivery'])
const MAX_BYTES = 32 * 1024 * 1024
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fold = s => s.normalize('NFKC').toLowerCase().trim()
const same = (a, b) => fold(a) === fold(b)
const number = n => Number.isSafeInteger(n) && n >= 0
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const invalid = () => { throw Error('知识库损坏、存在人工修改或格式不兼容，未覆盖') }

// Sources are private coordinates, never fields in a fact or part of recall output.
const coord = s => typeof s === 'string' && s.length > 0 && s.length <= 512 && !/[\p{C}\u2028\u2029]/u.test(s) &&
  (!/\s/u.test(s) || s.startsWith('archive:'))
const sourceOK = s => s && coord(s.id) && (number(s.cursor) || coord(s.cursor)) && number(s.updatedAt)
const digest = s => typeof s === 'string' && /^[0-9a-f]{64}$/u.test(s)
const evidenceOK = rows => Array.isArray(rows) && rows.length && rows.length <= 32 && rows.every(coord)
function linked(verification, source, evidence) {
  if (!sourceOK(source) || !evidenceOK(evidence)) return false
  const refs = evidence.filter(ref => ref.startsWith(source.id + '#')).map(ref => ref.slice(source.id.length + 1))
  if (refs.length !== evidence.length) return false
  if (verification.basis === 'archive') {
    const [p] = verification.proofs
    return p.id === source.id && p.at === source.updatedAt && refs.every(r => /^L[1-9]\d*:\d+$/u.test(r))
  }
  if (!/^[\w-]{1,160}$/u.test(source.id)) return false
  if (verification.basis === 'confirmed') return source.id.startsWith('clue-') && refs.length === 1 && refs[0] === 'confirmed'
  if (!refs.every(r => /^(?:user|answer|observation):seq-\d+(?::\d+)?$/u.test(r))) return false
  return verification.basis === 'user' ? refs.some(r => /^user:seq-\d+$/u.test(r)) :
    refs.some(r => /^answer:seq-\d+(?::\d+)?$/u.test(r)) &&
    new Set(refs.filter(r => /^observation:seq-\d+$/u.test(r))).size >= verification.proofs.length
}

// Store bounded coordinates, not tool requests, responses or connector names.
function proof(value) {
  if (!value || !number(value.at) || !value.at) return null
  const { kind, scope, at, path, line: start, end, hash, slot, connectorHash } = value
  if (kind === 'code') {
    const label = value.label
    if (scope !== 'workspace' || !sanitizePath(path) || label !== `${path}:${start}` || !number(start) || !start ||
        !number(end) || end < start || end - start >= 16 || end > 1000000 || !digest(hash)) return null
    return { kind, label, scope, at, path, line: start, end, hash }
  }
  const label = line(value.label, 160)
  if (!label) return null
  if (kind === 'archive') {
    const { id } = value
    if (scope !== 'archive' || !digest(hash) || !coord(id) || !archiveName.test(id) || id.includes('\\') ||
        ['.', '..'].includes(id.split('/')[1]) || label !== id.split('/')[2]) return null
    return { kind, label, scope, at, id, hash }
  }
  if (kind !== 'schema' || !['prod','test'].includes(scope) || slot !== `${scope}.db` || !digest(connectorHash)) return null
  return { kind, label, scope, at, slot, connectorHash }
}

function checkedVerification(item) {
  const value = item?.verification
  if (!value || !number(value.at) || !value.at || !Array.isArray(value.proofs) || value.proofs.length > 6) return null
  const { at, basis } = value, summary = line(value.summary, 300)
  if (!summary || !['user','evidence','archive','confirmed'].includes(basis)) return null
  const proofs = Array.from(value.proofs, proof)
  if (!proofs.every(p => p && p.at <= at)) return null
  if (basis === 'user') {
    if (proofs.length || item.category !== 'preference' || item.title !== '用户长期偏好' || !preferenceText(item.text) ||
        (item.scope && !item.text.includes(item.scope))) return null
  } else if (basis === 'archive' || basis === 'confirmed') {
    if (!contextual.has(item.category) || !reusable(item)) return null
    if (basis === 'archive' ? item.scope !== '项目归档' || proofs.length !== 1 || proofs[0].kind !== 'archive'
      : item.scope !== '人工确认' || proofs.length) return null
  } else if (item.category === 'preference' || !supportedScope(item, proofs)) return null
  return { at, basis, summary, proofs }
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

function confirmed(f) {
  return f?.status === 'active' && !f.userEdited && !f.alternative && !f.supersededBy && fields(f) && checkedVerification(f)
}
export function factFreshness(cwd, fact, policy) {
  const verification = confirmed(fact)
  if (!verification) return 'unavailable'
  const live = evidenceFreshness(cwd, verification, policy)
  return live === 'current' && fact.freshness === 'stale' ? 'stale' : live
}
export function usableFact(cwd, fact, policy) {
  return factFreshness(cwd, fact, policy) !== 'unavailable'
}

// Migration owns the directory. Listing an empty/uninitialized workspace never creates files.
function file(cwd, writing = false) {
  if (!isAbsolute(cwd) || realpathSync(cwd) !== cwd) throw Error('工作空间路径已变化')
  const wb = join(cwd, '.workbench'), dir = join(wb, 'knowledge')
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

const empty = () => ({ schemaVersion: 4, facts: [], sources: [], retired: [] })
function encode(db) {
  const data = JSON.stringify({ ...db, checksum: hash(db) }) + '\n'
  if (Buffer.byteLength(data) > MAX_BYTES) throw Error('知识库已达到大小限制，未写入')
  return data
}
function decode(input, legacy = false) {
  if (input === null) return empty()
  if (typeof input !== 'string' || Buffer.byteLength(input) > MAX_BYTES) invalid()
  let db
  try { db = JSON.parse(input) } catch { invalid() }
  if (!Array.isArray(db?.facts) || !Array.isArray(db.sources)) invalid()
  const { checksum } = db
  delete db.checksum
  if (hash(db) !== checksum) invalid()
  if (legacy && db.schemaVersion === 2 && Array.isArray(db.history) && Object.keys(db).length === 4) return db
  if (![3,4].includes(db.schemaVersion) || !Array.isArray(db.retired) || db.retired.some(t => !digest(t?.key) || !digest(t.text) ||
      !number(t.at) || !digest(t.proof)) || Object.keys(db).length !== 4) invalid()
  const ids = new Map()
  for (const f of db.facts) {
    if (db.schemaVersion === 3) {
      if (!['user','evidence'].includes(f?.verification?.basis)) invalid()
      f.freshness = 'current'
    }
    if (!confirmed(f) || !coord(f.id) || ids.has(f.id) || !number(f.updatedAt) || !number(f.createdAt) ||
        !['current','stale'].includes(f.freshness) ||
        !number(f.version) || !f.version || f.sources !== undefined || !Array.isArray(f.aliases)) invalid()
    ids.set(f.id, f)
  }
  const linkedIds = new Set()
  for (const s of db.sources) {
    const f = ids.get(s?.factId)
    if (!f || !sourceOK(s) || !digest(s.signature) || !evidenceOK(s.evidence)) invalid()
    if (s.version === f.version && linked(f.verification, s, s.evidence)) linkedIds.add(f.id)
  }
  if (linkedIds.size !== ids.size) invalid()
  db.schemaVersion = 4 // Lazy migration: read-only access never rewrites the store.
  return db
}
function load(cwd) {
  const before = raw(cwd)
  return { before, db: decode(before) }
}

// The host serializes writers. Check previous bytes again before publication.
function save(cwd, { before, db }) {
  const data = encode(db), path = file(cwd, true), tmp = `${path}.${randomUUID()}.tmp`
  writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' })
  try {
    if (raw(cwd) !== before || file(cwd, true) !== path) invalid()
    renameSync(tmp, path)
  } catch (error) {
    if (stat(tmp)?.isFile() && realpathSync(tmp) === tmp) unlinkSync(tmp)
    throw error
  }
}

// The maintenance pass needs all records, including newly stale ones. All user
// and model-facing paths additionally check usableFact against live policy.
export function listFacts(cwd, policy) {
  const rows = load(cwd).db.facts.sort((a, b) => b.updatedAt - a.updatedAt)
  if (policy) for (const f of rows) f.freshness = factFreshness(cwd, f, policy)
  return rows
}

// Backfill must not count user preferences, superseded proofs or archives as
// successful evidence extraction for a session. Never expose this set to recall.
export function provenSessions(cwd, policy) {
  const { facts, sources } = load(cwd).db
  const versions = new Map(facts.filter(f => f.verification.basis === 'evidence' && f.freshness === 'current' &&
    (!policy || factFreshness(cwd, f, policy) === 'current')).map(f => [f.id, f.version]))
  return new Set(sources.filter(s => versions.has(s.factId) && versions.get(s.factId) === s.version &&
    /^[\w-]{1,160}$/u.test(s.id)).map(s => s.id))
}

function sourcesByFact(db) {
  const map = new Map()
  for (const s of db.sources) {
    if (!s?.factId) continue
    if (!map.has(s.factId)) map.set(s.factId, [])
    map.get(s.factId).push(s)
  }
  return map
}

export function expireFacts(cwd, isCurrent, onlyId) {
  const state = load(cwd), { db } = state, origins = sourcesByFact(db)
  const removed = new Set()
  let stale = 0
  for (const f of db.facts) {
    if (onlyId && f.id !== onlyId) continue
    const freshness = isCurrent(f.verification, f, origins.get(f.id))
    if (!freshness || freshness === 'unavailable') removed.add(f.id)
    else if (freshness === 'stale' && f.freshness !== 'stale') { f.freshness = 'stale'; stale++ }
  }
  if (removed.size || stale) {
    db.facts = db.facts.filter(f => !removed.has(f.id))
    db.sources = db.sources.filter(s => !removed.has(s.factId))
    save(cwd, state)
  }
  return removed.size + stale
}

// Only fingerprints survive a replacement or dispute. Re-running yesterday's
// evidence cannot resurrect a discarded claim; genuinely new evidence can.
function fingerprint(f, at) {
  const scope = [f.category, fold(f.scope)]
  const proof = f.verification.proofs.map(p => p.hash ?? [p.connectorHash, p.label, p.at])
  return { key: hash([...scope, f.key]), text: hash([...scope, fold(f.text)]), at, proof: hash(proof) }
}
function discard(db, f, at) {
  db.retired.push(fingerprint(f, at))
  db.facts = db.facts.filter(other => other !== f)
  db.sources = db.sources.filter(s => s.factId !== f.id)
}
function aliases(fact, other) {
  const names = [...fact.aliases, ...other.aliases, other.title, other.key]
  return [...new Set(names.filter(s => s.length <= 120 && !same(s, fact.title) && !same(s, fact.key)))].slice(0, 24)
}
function sourceRow(f, source, evidence, signature) {
  const { id, cursor, updatedAt } = source
  return { factId: f.id, version: f.version, id, cursor, updatedAt, evidence, signature }
}

// Only this host-side path can create a manual confirmation. A model-supplied
// basis, a copied item or a normal batch never has its in-memory ticket.
const confirmations = new WeakSet()
export function confirmFact(cwd, clue) {
  if (clue?.status !== 'pending' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(clue.id) ||
      !contextual.has(clue.category) || !line(clue.text, 300) || !line(clue.title, 160)) throw Error('不能确认此线索')
  const id = `clue-${clue.id}`, at = Date.now(), cursor = decisionFingerprint(clue.text)
  const item = { op: 'add', category: clue.category, key: `clue.${cursor.slice(0, 10)}.${cursor.slice(10, 20)}`, scope: '人工确认',
    title: clue.title, text: clue.text, status: 'active', evidence: [`${id}#confirmed`],
    verification: { basis: 'confirmed', at, summary: '用户确认的项目线索，未绑定实时代码。', proofs: [] } }
  confirmations.add(item)
  return applyFacts(cwd, [item], { id, cursor, updatedAt: at })
}

function applyOne(cwd, db, item, source, policy, seen, latest) {
  if (!(confirmations.has(item) || approved(item)) || factFreshness(cwd, item, policy) !== 'current' ||
      !linked(item.verification, source, item.evidence)) return 'skipped'
  const values = { ...fields(item), verification: checkedVerification(item), status: 'active' }
  const { targetId, op } = item, evidence = [...new Set(item.evidence)].sort()
  const { basis, proofs } = values.verification
  const signature = hash([source.id, source.cursor, { ...values, verification: { basis, proofs } }, op, evidence])
  values.freshness = 'current' // A later change in freshness must not affect the V3 replay signature.
  const incoming = fingerprint(values, source.updatedAt)
  if (db.retired.some(t => ((t.key === incoming.key || t.text === incoming.text) && t.at >= source.updatedAt) ||
      (t.text === incoming.text && t.proof === incoming.proof && basis !== 'user'))) return 'skipped'
  const scoped = db.facts.filter(f => same(f.scope, values.scope) && f.category === values.category)
  const keyed = scoped.find(f => f.key === values.key), exact = scoped.find(f => same(f.text, values.text))
  let fact = targetId ? scoped.find(f => f.id === targetId) : keyed ?? exact
  if (seen.has(signature) && fact?.freshness !== 'stale') return 'skipped'
  if (targetId && (!fact || fact.version !== item.targetVersion || fact.text !== item.previous || fact !== keyed)) return 'skipped'
  if (!targetId && op !== 'add') return 'skipped'
  if (fact && (latest.get(fact.id) > source.updatedAt || fact.verification.at > values.verification.at)) return 'skipped'
  const now = Date.now()
  let result
  if (!fact) {
    fact = { ...values, id: randomUUID(), version: 1, createdAt: now, updatedAt: now }
    db.facts.push(fact)
    result = 'added'
  } else if (same(fact.text, values.text) || item.relation === 'equivalent') {
    // Never transplant a verification onto a paraphrase. A merge preserves the
    // original proof and version. Identical text may refresh the proof itself.
    fact.aliases = aliases(fact, values)
    if (fact.text === values.text && fact.title === values.title &&
        (fact.freshness === 'stale' || hash(fact.verification.proofs) !== hash(proofs))) {
      fact.verification = values.verification
      fact.freshness = 'current'
      fact.version++
      fact.updatedAt = now
    }
    result = 'merged'
  } else if (item.relation === 'contradicts' || !targetId) {
    discard(db, fact, source.updatedAt)
    if (exact && exact !== fact) discard(db, exact, source.updatedAt)
    db.retired.push(incoming)
    return 'conflicts'
  } else if (item.relation === 'replaces' || item.relation === 'extends' || basis === 'user') {
    if (op === 'invalidate') {
      discard(db, fact, source.updatedAt)
      return 'invalidated'
    }
    if (exact && exact !== fact) return 'skipped'
    db.retired.push(fingerprint(fact, source.updatedAt))
    Object.assign(fact, values, { version: fact.version + 1, updatedAt: now })
    result = 'updated'
  } else return 'skipped'
  seen.add(signature)
  latest.set(fact.id, source.updatedAt)
  db.sources.push(sourceRow(fact, source, evidence, signature))
  return result
}

export function applyFacts(cwd, items, source, policy) {
  if (!Array.isArray(items) || !sourceOK(source)) throw Error('知识批次或来源无效')
  const state = load(cwd), { db } = state
  const counts = { added: 0, updated: 0, merged: 0, conflicts: 0, skipped: 0, invalidated: 0, verified: 0 }
  const seen = new Set(), latest = new Map()
  for (const s of db.sources) {
    seen.add(s.signature)
    latest.set(s.factId, Math.max(latest.get(s.factId) ?? 0, s.updatedAt))
  }
  const initiallyPresent = new Set(db.facts.map(f => f.id))
  for (const item of items) {
    const result = applyOne(cwd, db, item, source, policy, seen, latest)
    counts[result]++
  }
  if (counts.skipped < items.length) save(cwd, state)
  // A disagreement may drop an earlier proposal from this same batch. Do not
  // report an addition or an invalidation for something never published.
  counts.added = db.facts.filter(f => !initiallyPresent.has(f.id)).length
  counts.conflicts = Math.max(0, initiallyPresent.size + counts.added - db.facts.length - counts.invalidated)
  counts.verified = counts.added + counts.updated
  return counts
}

// Pure conversion for the migration owner's staging transaction. Never open
// the V2 directory here, and never make a V3 read depend on a backup manifest.
export function migrateFacts(input, cwd, policy) {
  const old = decode(input, true), db = empty(), origins = sourcesByFact(old)
  const replay = new Set(), blocked = []
  if (old.schemaVersion === 4) return { raw: encode(old), replay: [], blocked }
  const retired = new Set(), ids = new Set(), created = new Map()
  for (const h of old.history) if (coord(h?.id) && number(h.updatedAt)) {
    created.set(h.id, Math.min(created.get(h.id) ?? Infinity, h.updatedAt))
  }
  for (const f of old.facts) {
    if (!coord(f?.id)) continue
    if (ids.has(f.id)) invalid()
    ids.add(f.id)
    if (!['invalid','superseded'].includes(f.status) || !line(f.text)) continue
    retired.add(fold(f.text))
    blocked.push({ title: '', text: f.text, evidence: [] })
  }
  const disputed = new Set()
  for (const f of old.facts) {
    if (!coord(f?.id) || ['invalid','superseded'].includes(f.status) || !fields(f) || retired.has(fold(f.text))) continue
    const sources = (origins.get(f.id) ?? []).filter(s => sourceOK(s) && evidenceOK(s.evidence))
    if (wasBlocked(f, policy?.blocked ?? [], sources.flatMap(s => s.evidence))) continue
    const verified = factFreshness(cwd, f, policy) === 'current' && legacyGrounded(cwd, f, policy?.repos) ?
      sources.filter(s => s.version === f.version && linked(f.verification, s, s.evidence)) : []
    if (!verified.length || !number(f.updatedAt) || !number(f.version) || !f.version) {
      for (const s of sources) if (/^[\w-]{1,160}$/u.test(s.id) && s.id !== 'legacy') replay.add(s.id)
      continue
    }
    const scope = f.scope ?? ''
    const topic = hash([f.category, fold(scope), fold(f.key)])
    if (disputed.has(topic)) continue
    const scoped = db.facts.filter(a => a.category === f.category && same(a.scope, scope))
    const keyed = scoped.find(a => a.key === fold(f.key))
    if (keyed && !same(keyed.text, f.text)) {
      discard(db, keyed, f.updatedAt)
      disputed.add(topic)
      continue
    }
    const exact = scoped.find(a => same(a.text, f.text))
    if (exact) { exact.aliases = aliases(exact, fields(f)); continue }
    const createdAt = Math.min(created.get(f.id) ?? Infinity, f.updatedAt)
    const fact = { ...fields(f), id: f.id, version: f.version, createdAt, updatedAt: f.updatedAt,
      status: 'active', freshness: 'current', verification: checkedVerification(f) }
    db.facts.push(fact)
    for (const s of verified) db.sources.push(sourceRow(fact, s, s.evidence, digest(s.signature) ? s.signature : hash(s)))
  }
  return { raw: encode(db), replay: [...replay], blocked }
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

export function searchFacts(cwd, query, limit = 5, policy) {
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
    return weight
  }
  const ranked = listFacts(cwd).map(f => ({ f, score: score(f) })).filter(r => r.score > 0)
    .sort((a, b) => b.score - a.score || b.f.updatedAt - a.f.updatedAt)
  const result = [], stale = [], max = Math.min(limit, 100)
  for (const { f } of ranked) {
    f.freshness = factFreshness(cwd, f, policy)
    if (f.freshness === 'current') result.push(f)
    else if (f.freshness === 'stale' && stale.length < max) stale.push(f)
    if (result.length >= max) break
  }
  return result.concat(stale.slice(0, max - result.length))
}
