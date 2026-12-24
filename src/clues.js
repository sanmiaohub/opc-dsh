import { createHash, randomUUID } from 'node:crypto'
import { confirmFact, listFacts } from './facts.js'
import { blockedDecisions, clueFile, ignoreClaim } from './migration.js'
import { sanitizePath } from './redact.js'
import { blocked, decisionFingerprint, reusable, safeFactText } from './verification.js'

const limit = 500, maxSources = 32
const categories = ['business', 'architecture', 'delivery', 'troubleshooting', 'api', 'data']
const hints = ['repoHints', 'fileHints', 'tableHints']
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const checksum = clues => createHash('sha256').update(JSON.stringify(clues)).digest('hex')
const invalid = () => { throw Error('线索队列损坏或格式不兼容，未覆盖') }
const natural = n => Number.isSafeInteger(n) && n >= 0
const archive = source => source.id.startsWith('archive:')
const authorized = record => source => !archive(source) || (record.reviewArchives === true && !record.taskOnly)
const rank = (a, b) => b.seenCount - a.seenCount || b.lastSeenAt - a.lastSeenAt

function validSource(s) {
  if (!natural(s?.at) || typeof s.id !== 'string' || typeof s.ref !== 'string' || !s.ref.startsWith(s.id + '#')) return false
  const ref = s.ref.slice(s.id.length + 1)
  if (ref === 'legacy') return s.id === 'legacy' || s.id === 'archive:legacy'
  return archive(s) ? /^archive:(?:iterations|analyses)\/[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,159}\/[a-z-]+\.md$/u.test(s.id) && /^L\d+:\d+$/u.test(ref)
    : /^[\w-]{1,160}$/u.test(s.id) && /^answer:seq-\d+(?::\d+)?$/u.test(ref)
}

function validClaim(c) {
  return categories.includes(c?.category) && typeof c.text === 'string' && c.text.length >= 8 && !/[?？]/u.test(c.text) &&
    safeFactText(c.text, 300) === c.text && typeof c.title === 'string' && safeFactText(c.title, 160) === c.title && reusable(c)
}
const validHint = (key, v) => sanitizePath(v) && (key === 'fileHints' || !v.includes('/')) && safeFactText(v, 260) === v

function decode(raw) {
  if (raw === null) return []
  let db
  try { db = JSON.parse(raw) } catch { invalid() }
  if (db?.schemaVersion !== 1 || !Array.isArray(db.clues) || db.clues.length > limit || checksum(db.clues) !== db.checksum) invalid()
  const ids = new Set(), claims = new Set()
  for (const c of db.clues) {
    if (!validClaim(c) || !uuid.test(c.id) || ids.has(c.id) || c.status !== 'pending' ||
        !natural(c.firstSeenAt) || !natural(c.lastSeenAt) || c.lastSeenAt < c.firstSeenAt ||
        !Array.isArray(c.sources) || !c.sources.length || c.sources.length > maxSources || !c.sources.every(validSource) ||
        !natural(c.seenCount) || c.seenCount < c.sources.length ||
        !hints.every(k => Array.isArray(c[k]) && c[k].length <= 6 && c[k].every(v => validHint(k, v)))) invalid()
    const fingerprint = decisionFingerprint(c.text)
    if (claims.has(fingerprint)) invalid()
    claims.add(fingerprint); ids.add(c.id)
  }
  return db.clues
}

// The old runtime holds no id. Give a read-only preview the same id as a later
// migration or click, without writing project files from the snapshot path.
function legacyId(hash) {
  return `${hash.slice(0,8)}-${hash.slice(8,12)}-4${hash.slice(13,16)}-8${hash.slice(17,20)}-${hash.slice(20,32)}`
}

function queue(record, legacy = [], known) {
  const cwd = record.workspace, file = clueFile(cwd), entries = new Map()
  const stored = decode(file.before)
  const decisions = stored.length || legacy.length || known ? blockedDecisions(cwd) : []
  const facts = known ?? (stored.length || legacy.length ? listFacts(cwd).map(f => f.text) : [])
  const active = new Set(Array.from(facts, decisionFingerprint))
  const excluded = (c, key) => active.has(key) || blocked(c, decisions, [])
  for (const c of stored) {
    const key = decisionFingerprint(c.text)
    if (!excluded(c, key)) entries.set(key, c)
  }
  function add(candidate, source, row, old = false) {
    const { category, text } = candidate
    const title = candidate.title ?? Array.from(text).slice(0, 80).join('').trim()
    const claim = { category, title, text }
    if (!validClaim(claim) || !validSource(source)) return false
    const key = decisionFingerprint(text)
    if (excluded(claim, key)) return false
    for (const k of hints) {
      const values = Array.isArray(candidate[k]) ? candidate[k] : []
      claim[k] = [...new Set(values.filter(v => validHint(k, v) && row?.text.includes(v)))].slice(0, 6)
    }
    const c = entries.get(key), now = Date.now()
    if (!c) {
      entries.set(key, { id: old ? legacyId(key) : randomUUID(), ...claim, status: 'pending',
        sources: [source], seenCount: 1, firstSeenAt: now, lastSeenAt: now })
      return true
    }
    // A later category guess must not make a technical claim confirmable.
    const restricted = ['api', 'data'].find(category => category === c.category || category === claim.category)
    if (restricted) c.category = claim.category = restricted
    if (c.sources.some(s => s.ref === source.ref)) return false
    // Prefer session wording and hints so revoking archive consent never leaves
    // archive-only metadata on a claim also found in a session.
    const archiveOnly = c.sources.every(archive)
    if (archiveOnly && !archive(source)) Object.assign(c, claim)
    else if (archiveOnly === archive(source)) {
      for (const k of hints) c[k] = [...new Set([...c[k], ...claim[k]])].slice(0, 6)
    }
    if (c.sources.length === maxSources) {
      const index = c.sources.findIndex(s => archive(s) === archive(source))
      c.sources.splice(index < 0 ? 0 : index, 1)
    }
    c.sources.push(source); c.seenCount++; c.lastSeenAt = Math.max(now, c.lastSeenAt)
    return false
  }
  for (const c of legacy) {
    const id = c.archive ? 'archive:legacy' : 'legacy'
    add({ category: c.category, text: c.text }, { id, ref: `${id}#legacy`, at: 0 }, null, true)
  }
  function sorted() { return [...entries.values()].sort(rank).slice(0, limit) }
  function commit() {
    const clues = sorted()
    if (!clues.length && file.before === null) return
    file.commit(JSON.stringify({ schemaVersion: 1, clues, checksum: checksum(clues) }) + '\n')
  }
  return { entries, add, sorted, commit }
}

// Call under the project lock, after source/policy checks and before advancing
// the cursor. Never accept a model-supplied source id, timestamp or coordinate.
export function syncClues(record, legacy, candidates = [], source, input, known) {
  const q = queue(record, legacy, known ?? listFacts(record.workspace).map(f => f.text))
  const before = new Set(q.entries.keys())
  for (const c of candidates) {
    const row = input.refs.get(c.ref)
    if (!authorized(record)(source) || row?.role !== (archive(source) ? 'archive' : 'answer') || !row.text.includes(c.text)) continue
    q.add(c, { id: source.id, ref: row.ref, at: source.updatedAt }, row)
  }
  q.commit()
  return q.sorted().filter(c => !before.has(decisionFingerprint(c.text))).length
}

function publicSource({ id, ref, at }, i) {
  if (ref.endsWith('#legacy')) return { kind: 'legacy', label: '旧版线索', at }
  const line = ref.slice(id.length + 1).match(/\d+/u)[0]
  return archive({ id }) ? { kind: 'archive', label: `归档 ${i + 1} · 第 ${line} 行`, at }
    : { kind: 'session', label: `会话 ${i + 1} · 消息 ${line}`, at }
}

export function listClues(record, legacy) {
  const out = []
  for (const c of queue(record, legacy).sorted()) {
    const sources = c.sources.filter(authorized(record)).map(publicSource)
    if (!sources.length) continue
    const { id, category, title, text, status, repoHints, fileHints, tableHints, firstSeenAt, lastSeenAt } = c
    const seenCount = sources.length === c.sources.length ? c.seenCount : sources.length
    out.push({ id, category, title, text, status, repoHints, fileHints, tableHints, firstSeenAt, lastSeenAt,
      sources, sourceCount: sources.length, seenCount })
  }
  return out.sort(rank)
}

export function decideClue(record, id, action, legacy) {
  const q = queue(record, legacy)
  const clue = q.sorted().find(c => c.id === id && c.sources.some(authorized(record)))
  if (!clue) throw Error('线索已变化或不可见，请刷新')
  // Persist the decision first: after interruption the queue also filters
  // against active facts and exclusions, so a completed decision cannot recur.
  if (action === 'ignore') ignoreClaim(record.workspace, clue.text)
  else if (action === 'confirm') {
    if (['api', 'data', 'preference'].includes(clue.category)) throw Error('此类线索需要直接证据，不可人工确认')
    const counts = confirmFact(record.workspace, clue)
    if (!(counts.added || counts.updated || counts.merged)) throw Error('未能确认线索，请刷新后核对')
  } else throw Error('无效的线索操作')
  q.entries.delete(decisionFingerprint(clue.text))
  q.commit()
  return { ok: true }
}
