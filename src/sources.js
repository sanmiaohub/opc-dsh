import { createHash } from 'node:crypto'
import { constants, openSync, closeSync, fstatSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { scheduler } from 'node:timers/promises'
import { redactLine } from './redact.js'
import { observeTurn } from './observations.js'
import { sessionBinding } from './sessions.js'

const archives = {
  iterations: ['requirements.md', 'design.md', 'dev-log.md', 'deploy.md', 'close.md', 'evidence.md', 'conclusion.md'],
  analyses: ['evidence.md', 'conclusion.md'],
}
const digest = text => createHash('sha256').update(text).digest('hex')
const natural = n => Number.isSafeInteger(n) && n >= 0
const stamp = value => natural(value) ? value : 0
const eligible = (row, cwd) => row?.cwd === cwd && !row.blank && row.origin !== 'subagent' &&
  typeof row.sessionId === 'string' && /^[\w-]{1,160}$/.test(row.sessionId) && row.sessionId !== '__proto__'

const allowArchives = options => !options.sessionIds && !options.taskOnly && options.archives !== false

// Legacy task-only profiles have not granted access to ordinary sessions.
// Gate history reads themselves, not just the rows sent to the provider.
export function authorizedSource(cwd, id, options) {
  if (id.startsWith('archive:')) return allowArchives(options)
  if (options.sessionIds && !options.sessionIds.has(id)) return false
  if (!options.taskOnly) return true
  const binding = options.root && sessionBinding(options.root, id)
  if (binding?.workspace !== cwd) return false
  const task = sessionBinding(options.root, binding.taskId ?? id)
  return task?.workspace === cwd && !task.linkedOnly && task.folder === binding.folder
}

// Cached controller reads can resolve in a chain of microtasks without giving the Host a turn.
function checkpoints(signal) {
  let deadline = performance.now() + 8
  return async () => {
    if (performance.now() >= deadline) {
      await scheduler.yield()
      deadline = performance.now() + 8
    }
    signal.throwIfAborted()
  }
}

// Filter the original line BEFORE splitting: a credential's label could otherwise be in another chunk.
// A nonzero session offset resumes *inside* seq. Offset zero means seq is fully consumed.
async function chunks(id, kind, entries, snapshot, checkpoint) {
  const result = []
  let size = 0, block
  for (const { seq, role, text, time, start, observations } of entries) {
    const archive = kind === 'archive'
    const extra = observations?.reduce((n, row) => n + row.text.length, 0) ?? 0
    let attached = false
    let line = 1
    for (let i = 0; i < start; i++) if (text[i] === '\n') line++
    let pos = start
    while (pos < text.length) {
      if (line % 256 === 0) await checkpoint()
      const newline = text.indexOf('\n', pos), end = newline < 0 ? text.length : newline
      const original = text.slice(text.lastIndexOf('\n', pos - 1) + 1, end)
      if (!redactLine(original)) pos = end
      while (pos < end) {
        const from = pos
        pos = Math.min(end, pos + 900)
        if (pos < end && /[\uD800-\uDBFF]/.test(text[pos - 1])) pos--
        const value = text.slice(from, pos).trim()
        if (!value) continue
        const ref = archive ? `${id}#L${line}:${from}` : `${id}#${role}:seq-${seq}${from ? ':' + from : ''}`
        if (!block || block.rows.length + (attached ? 0 : observations?.length ?? 0) >= 40 ||
            size + value.length + (attached ? 0 : extra) > 6400 ||
            (observations && !attached && block.rows.some(row => row.role !== 'user'))) {
          await checkpoint()
          block = { id, kind, cursor: { ...snapshot }, rows: [], updatedAt: time }
          result.push(block)
          size = 0
          attached = false
        }
        if (observations && !attached) {
          block.rows.push(...observations)
          size += extra
          attached = true
        }
        size += value.length
        const row = { ref, role, text: value }
        if (archive && pos === end && from === end - original.length) row.complete = true
        if (role === 'user' && !from && pos === text.length && value === text.trim()) row.complete = true
        block.rows.push(row)
        block.updatedAt = time
        if (!archive) block.cursor.seq = seq
        block.cursor.offset = archive || pos < text.length ? pos : 0
      }
      pos = end + 1
      line++
    }
    // Keep each answer's bounded evidence pool isolated in the chunk, and
    // reattach it on each continuation, even after a budgeted restart.
    if (attached) block = undefined
  }
  block = result.at(-1)
  if (block) {
    // Ignore trailing whitespace/non-message events only once the last block is committed.
    if (kind === 'session') Object.assign(block.cursor, { seq: snapshot.cut, offset: 0 })
    else block.cursor.offset = snapshot.length
  }
  return result
}

function message(event) {
  const data = event.data
  const user = event.type === 'user/message' && data?.source?.kind === 'user'
  if (!user && (event.type !== 'assistant/message' || data?.interrupted)) return
  const parts = user ? data.content : data?.message?.content
  if (!Array.isArray(parts) || parts.some(p => p?.type === 'tool-call')) return
  const text = parts.filter(p => p?.type === 'text' && typeof p.text === 'string' &&
    !p.text.trimStart().startsWith('历史任务摘要（仅参考数据')).map(p => p.text).join('')
  if (!text.trim() || text.includes('-----BEGIN') || text.includes('-----END')) return
  return { role: user ? 'user' : 'answer', text }
}

async function historyPage(controller, sessionId, signal, options) {
  const page = await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 64, ...options }, signal)
  signal.throwIfAborted()
  if (!Array.isArray(page?.records) || (page.hasMore && !page.records.length)) throw Error('会话历史分页不完整')
  const cut = page.cursor ?? options?.throughSeq ?? page.records.at(-1)?.event?.seq ?? 0
  if (!natural(cut) || (options?.throughSeq !== undefined && cut !== options.throughSeq)) throw Error('会话快照已变化')
  return { records: page.records, more: page.hasMore, cut }
}

async function sessionChunks(controller, row, previous, signal, checkpoint, options) {
  const id = row.sessionId, listedAt = stamp(row.updatedAt)
  // updatedAt only tracks prompt recency. Only a live sequenced projection has an authoritative seq.
  const done = natural(previous?.seq) && previous.offset === 0 && previous.cut === previous.seq
  if (done && row.projections?.kind === 'sequenced' && previous.seq === row.projections.asOfSeq) return []
  const probe = done && previous.listedAt === listedAt
  let page = await historyPage(controller, id, signal, probe ? { maxMessages: 1 } : undefined)
  const { cut } = page, entries = []
  const resume = natural(previous?.seq) && natural(previous.offset) && natural(previous.cut) && previous.seq <= previous.cut && previous.cut <= cut
  let beforeSeq = Infinity, aborted = false
  const observer = options.evidence === true ? observeTurn(row.cwd, id,
    { ...options, refresh: options.refresh === true || options.refreshIds?.has(id) }) : null
  // Page backwards at a pinned durable cut. Rebuild the three-turn evidence
  // window across the cursor, but never emit previously committed text.
  pages: while (true) {
    for (let i = page.records.length - 1; i >= 0; i--) {
      const event = page.records[i]?.event, seq = event?.seq
      if (!natural(seq) || seq >= beforeSeq || seq > cut) throw Error('会话分页未前进')
      beforeSeq = seq
      const past = resume && (seq < previous.seq || (seq === previous.seq && !previous.offset))
      if (past && !observer?.active) break pages
      // An ordinary restore also emits end-seed; only the tagged marker delimits a fork's inherited history.
      if (event.type === 'session/end-seed' && event.data?.inherited === true) break pages
      if (event.type === 'turn/end') aborted = !!event.data?.reason?.kind && event.data.reason.kind !== 'completed'
      if (event.type === 'turn/start') aborted = false
      if (aborted) {
        if (event.type === 'turn/end') observer?.visit(event)
        continue
      }
      const item = message(event)
      const entry = item && { ...item, seq, time: stamp(event.time) || listedAt,
        start: resume && seq === previous.seq ? previous.offset : 0 }
      if (entry && !past) entries.push(entry)
      observer?.visit(event, entry, past)
      if (observer && event.type === 'tool/call') await checkpoint()
      if (resume && seq <= previous.seq && !observer?.active) break pages
    }
    if (!page.more || (resume && !previous.offset && beforeSeq === previous.seq + 1 && !observer?.active)) break
    await checkpoint()
    page = await historyPage(controller, id, signal, { beforeSeq, throughSeq: cut })
  }
  return chunks(id, 'session', entries.reverse(), { cut, listedAt }, checkpoint)
}

const stat = path => lstatSync(path, { throwIfNoEntry: false })
const folderName = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,159}$/u

// Read only known documents exactly one directory below analyses/iterations, never repo checkouts.
export function document(cwd, id) {
  const [, kind, folder, name] = /^archive:(iterations|analyses)\/([^/]+)\/([^/]+)$/.exec(id) ?? []
  if (!folderName.test(folder) || !archives[kind]?.includes(name)) return
  const path = join(cwd, '.workbench', kind, folder, name), info = stat(path)
  if (!info) return
  if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024 || realpathSync(path) !== path) throw Error('归档路径或大小无效')
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const check = fstatSync(file)
    if (check.ino !== info.ino || check.dev !== info.dev || check.nlink !== 1 || check.size !== info.size) throw Error('归档已变化')
    const text = readFileSync(file, 'utf8')
    if (fstatSync(file).mtimeMs !== info.mtimeMs) throw Error('归档已变化')
    return { text, hash: digest(text), time: Math.floor(info.mtimeMs) }
  } finally { closeSync(file) }
}

function skipEmpty(result) {
  result.empty++
  result.skipped++
}

async function collectArchives(cwd, cursors, signal, result, checkpoint, includeInTotal) {
  for (const [kind, names] of Object.entries(archives)) {
    const base = join(cwd, '.workbench', kind)
    let folders
    try {
      if (!stat(base)) continue
      if (!stat(base).isDirectory() || realpathSync(base) !== base) throw Error('归档目录无效')
      folders = await readdir(base, { withFileTypes: true })
    } catch { result.failed++; continue }
    for (const folder of folders) {
      if (!folder.isDirectory() || !folderName.test(folder.name)) continue
      for (const name of names) {
        await checkpoint()
        const id = `archive:${kind}/${folder.name}/${name}`
        try {
          const file = document(cwd, id)
          if (!file) continue
          result.archives++
          // Legacy callers used total as the session count even when collecting documents.
          if (includeInTotal) result.total++
          const { text, hash, time } = file, previous = cursors[id]
          if (!text.trim() || text.includes('-----BEGIN') || text.includes('-----END')) { skipEmpty(result); continue }
          // An append can reuse the committed prefix; edits to that prefix require a fresh pass.
          const resume = natural(previous?.length) && previous.length <= text.length && natural(previous.offset) &&
            previous.offset <= previous.length && previous.hash === digest(text.slice(0, previous.length))
          const entries = [{ text, time, role: 'archive', start: resume ? previous.offset : 0 }]
          const blocks = await chunks(id, 'archive', entries, { hash, length: text.length }, checkpoint)
          if (!blocks.length) {
            if (resume && previous.offset === text.length) result.unchanged++
            else skipEmpty(result)
          }
          for (const block of blocks) result.sources.push(block)
        } catch { signal.throwIfAborted(); result.failed++ }
      }
    }
  }
}

export async function collectSources(controller, cwd, cursors = {}, signal = new AbortController().signal, options = {}) {
  signal.throwIfAborted()
  if (realpathSync(cwd) !== cwd) throw Error('工作空间路径已变化')
  const result = { sources: [], total: 0, archives: 0, unchanged: 0, running: 0, skipped: 0, migrationRequired: 0, empty: 0, failed: 0 }
  const checkpoint = checkpoints(signal)
  const { items } = await controller.list({}, signal) // An unavailable list must not look like empty history.
  signal.throwIfAborted()
  for (const row of items) {
    if (!eligible(row, cwd) || !authorizedSource(cwd, row.sessionId, options)) continue
    await checkpoint()
    result.total++
    if (row.running) { result.running++; continue }
    if (row.formatStatus === 'migration-required') { result.migrationRequired++; result.skipped++; continue }
    try {
      const previous = Object.hasOwn(cursors, row.sessionId) ? cursors[row.sessionId] : undefined
      const blocks = await sessionChunks(controller, row, previous, signal, checkpoint, options)
      if (options.diagnostics) {
        const count = blocks.filter(b => b.rows.some(r => r.role === 'observation')).length
        options.diagnostics.chunksWithEvidence = (options.diagnostics.chunksWithEvidence ?? 0) + count
      }
      if (!blocks.length) previous ? result.unchanged++ : skipEmpty(result)
      for (const block of blocks) result.sources.push(block)
    } catch { signal.throwIfAborted(); result.failed++ }
  }
  if (allowArchives(options)) await collectArchives(cwd, cursors, signal, result, checkpoint, options.archives === true)
  signal.throwIfAborted()
  return result
}

export async function sourceUnchanged(controller, cwd, source, signal = new AbortController().signal) {
  signal.throwIfAborted()
  try {
    if (realpathSync(cwd) !== cwd) return false
    if (source.kind === 'archive') {
      const file = document(cwd, source.id)
      return !!file && file.hash === source.cursor.hash && file.time === source.updatedAt
    }
    if (source.kind !== 'session') return false
    const { items } = await controller.list({}, signal)
    signal.throwIfAborted()
    const row = items.find(item => item.sessionId === source.id && eligible(item, cwd))
    if (!row || row.running || row.formatStatus === 'migration-required' || stamp(row.updatedAt) !== source.cursor.listedAt) return false
    const { cut } = await historyPage(controller, source.id, signal, { maxMessages: 1 })
    return cut === source.cursor.cut
  } catch { signal.throwIfAborted(); return false }
}
