import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { history } from './memory.js'
import { formats } from './schema.js'
import { splitFrontmatter, toFrontmatter } from './frontmatter.js'
import {
  caseStatus, knowledgePath, loadCases, loadPlaybooks, readKnowledge, rebuildIndex, skillName, storeKnowledge,
} from './knowledge.js'

const ledger = '.workbench/evolution/feedback.json'
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0
const text = v => typeof v === 'string' ? v.trim() : ''
const evidenceOf = a => [...new Set(Array.isArray(a) ? a.map(text).filter(Boolean) : [])]
const document = (meta, body) => `---\n${toFrontmatter(meta)}\n---\n\n${body}\n`
const empty = () => ({ used: 0, valid: 0, wrong: 0 })
const stat = path => lstatSync(path, { throwIfNoEntry: false })

function checkRoot(cwd) {
  if (typeof cwd !== 'string' || realpathSync(cwd) !== cwd || !stat(cwd).isDirectory()) throw Error('工作空间路径已变化')
}

function readFeedback(cwd) {
  const raw = readKnowledge(knowledgePath(cwd, ledger))
  if (raw === null) return { raw, entries: {} }
  try {
    const data = JSON.parse(raw)
    const { generator, version, entries } = data
    if (generator === 'opc-workbench' && version === formats.feedback && Object.keys(data).length === 3 &&
        entries && typeof entries === 'object' && !Array.isArray(entries) &&
        Object.values(entries).every(v => v && Object.keys(v).length === 3 &&
          Object.keys(empty()).every(k => count(v[k]) === v[k]))) return { raw, entries }
  } catch { /* Never replace an unreadable ledger with empty counters. */ }
  throw Error('知识反馈记录损坏或不兼容，未覆盖')
}

function editable({ slug, meta: m }) {
  return m.id === slug && !!text(m.symptom) && !!text(m.root_cause) && !!evidenceOf(m.evidence).length &&
    ['verified', 'likely', 'unverified'].includes(m.confidence) && !m.archived && !m.superseded_by
}

function caseRow(c) {
  const { slug, meta: m, body } = c
  return { id: `case:${slug}`, type: 'case', title: text(m.symptom) || slug, status: caseStatus(m),
    domain: text(m.domain), repos: evidenceOf(m.repos), entry: text(m.entry), rootCause: text(m.root_cause),
    updatedAt: text(m.updated_at) || text(m.last_used) || text(m.created),
    body, evidence: evidenceOf(m.evidence), hits: count(m.hits), editable: editable(c) }
}

// The same AI case appears in both history and cases/. The file is authoritative;
// never resurrect deleted, ignored or rolled-back items from an old review.
function rows(cwd, entries) {
  const items = new Map(), skills = new Map(), books = new Map()
  function add(row) {
    if (!items.has(row.id)) items.set(row.id, { hits: 0, editable: false, ...row, feedback: entries[row.id] ?? empty() })
  }
  for (const c of loadCases(cwd)) {
    add(caseRow(c))
    skills.set(skillName(c.slug), c.slug)
  }
  for (const { slug, meta: m, body } of loadPlaybooks(cwd)) {
    const source = items.get(`case:${slug}`)
    const generated = m.generator === 'opc-workbench' && m.case_id === slug
    const active = generated ? m.active === true && source?.status === 'verified' : m.active !== false
    const book = { id: `playbook:${slug}`, type: 'playbook', title: text(m.title) || source?.title || slug,
      status: active ? 'active' : 'inactive', body, hits: count(m.citations),
      evidence: generated && source ? source.evidence : evidenceOf(m.evidence) }
    add(book)
    if (generated) books.set(slug, book)
  }
  const dir = knowledgePath(cwd, '.dsh/skills')
  for (const d of stat(dir)?.isDirectory() ? readdirSync(dir, { withFileTypes: true }) : []) {
    if (!d.isDirectory() || !/^wb-domain-[a-z0-9-]+$/u.test(d.name)) continue
    const raw = readKnowledge(knowledgePath(cwd, `.dsh/skills/${d.name}/SKILL.md`))
    if (!raw?.includes(`<!-- opc-workbench:${d.name} -->`)) continue
    const { meta, body } = splitFrontmatter(raw)
    const book = books.get(skills.get(d.name))
    add({ id: `skill:${d.name}`, type: 'skill', title: book?.title || text(meta.description) || d.name,
      status: book?.status ?? 'inactive', body, evidence: book?.evidence ?? [] })
  }
  const seen = new Set()
  for (const review of history(cwd)) {
    for (const c of review.changes) {
      if (c.status !== 'applied' || c.type === 'knowledge') continue
      const body = text(c.approved ? c.text : c.appliedText)
      const key = `${c.type}:${body}`
      if (!body || seen.has(key)) continue
      seen.add(key)
      add({ id: `${c.type}:${c.id}`, type: c.type, title: c.title, status: 'applied', body, evidence: evidenceOf(c.evidence) })
    }
  }
  return items
}

export function library(cwd) {
  checkRoot(cwd)
  return [...rows(cwd, readFeedback(cwd).entries).values()]
}

// Feedback is independent of recall hits and successful citations. Clicking a button
// must not promote a record to verified, generate a skill, or break review rollback.
export function feedback(cwd, { id, action }) {
  checkRoot(cwd)
  if (!['used', 'valid', 'wrong'].includes(action)) throw Error('反馈操作无效')
  const { raw, entries } = readFeedback(cwd)
  const item = rows(cwd, entries).get(id)
  if (!item) throw Error('知识条目不存在')
  if (item.feedback[action] === Number.MAX_SAFE_INTEGER) throw Error('反馈次数已达上限')
  item.feedback[action]++
  entries[id] = item.feedback
  const next = JSON.stringify({ generator: 'opc-workbench', version: formats.feedback, entries }) + '\n'
  if (Buffer.byteLength(next) > 512 * 1024) throw Error('反馈记录超过大小限制')
  const dir = knowledgePath(cwd, '.workbench/evolution')
  if (!stat(dir)) mkdirSync(dir, { mode: 0o700 })
  const path = knowledgePath(cwd, ledger)
  if (readKnowledge(path) !== raw) throw Error('知识反馈记录已变化，未覆盖')
  storeKnowledge(path, next)
  return item
}

// Only an enumerated case is writable; neither the supplied id nor the evidence is a path.
export function knowledgeAction(cwd, { id, action, body, expectedBody }) {
  checkRoot(cwd)
  if (!['archive', 'stale', 'edit'].includes(action)) throw Error('知识操作无效')
  const c = loadCases(cwd).find(row => `case:${row.slug}` === id)
  if (!c || !editable(c)) throw Error('仅可操作尚未归档、未被替代的案例')
  if (expectedBody !== undefined && expectedBody !== c.body) throw Error('案例正文已变化，请刷新后重试，未覆盖')
  const feedback = readFeedback(cwd).entries[id] ?? empty()
  const before = document(c.meta, c.body)
  if (action === 'edit') {
    if (!text(body) || body.includes('\0')) throw Error('案例正文无效')
    if (text(body) === c.body) return { ...caseRow(c), feedback }
    c.body = text(body)
    Object.assign(c.meta, { user_edited: true, updated_at: new Date().toISOString().slice(0, 10), confidence: 'unverified', verified_at: null })
  } else if (action === 'archive') c.meta.archived = true
  else Object.assign(c.meta, { stale: true, invalidated: true })
  const next = document(c.meta, c.body)
  if (Buffer.byteLength(next) > 512 * 1024) throw Error('知识记录过大')

  // Deactivate only the derived files of this case. Do not run a global evolve,
  // re-promote other entries, rewrite a hand-authored manual or delete a skill.
  const book = knowledgePath(cwd, `.workbench/playbooks/${c.slug}.md`)
  const oldBook = readKnowledge(book)
  const { meta, body: bookBody } = splitFrontmatter(oldBook ?? '')
  let newBook = oldBook
  if (meta.generator === 'opc-workbench' && meta.case_id === c.slug && meta.active === true) {
    if (document(meta, bookBody) !== oldBook) throw Error('手册含有非托管内容，未覆盖')
    newBook = document({ ...meta, active: false, citations: 0, sessions: [] }, bookBody)
  }
  const name = skillName(c.slug), folder = `.dsh/skills/${name}`
  const skill = knowledgePath(cwd, `${folder}/SKILL.md`)
  const oldSkill = readKnowledge(skill)
  const retired = knowledgePath(cwd, `${folder}/retired-${randomUUID()}.md`)
  const undo = []
  function replace(path, oldValue, newValue) {
    if (oldValue === newValue) return
    if (readKnowledge(path) !== oldValue) throw Error('知识文件已变化或含有非托管内容，未覆盖')
    storeKnowledge(path, newValue)
    undo.push(() => { if (readKnowledge(path) === newValue) storeKnowledge(path, oldValue) })
  }
  try {
    replace(c.file, before, next)
    replace(book, oldBook, newBook)
    if (oldSkill?.includes(`<!-- opc-workbench:${name} -->`)) {
      if (stat(retired) || readKnowledge(skill) !== oldSkill) throw Error('技能文件已变化，未覆盖')
      renameSync(skill, retired)
      undo.push(() => { if (!stat(skill) && readKnowledge(retired) === oldSkill) renameSync(retired, skill) })
    }
    rebuildIndex(cwd)
  } catch (error) {
    for (const restore of undo.reverse()) restore()
    throw error
  }
  return { ...caseRow(c), feedback }
}
