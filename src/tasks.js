import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { launchSession, saveBinding, sessionBinding, validId } from './sessions.js'

const text = blocks => Array.isArray(blocks) ? blocks.filter(b => b?.type === 'text').map(b => b.text).join('').trim() : ''
const validRow = (row, cwd) => row.cwd === cwd && validId(row.sessionId) && !row.blank && row.origin !== 'subagent'
const newest = (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
const refCache = new WeakMap()
const clean = (s, size) => String(s || '').split(/[\r\n]/u)
  .filter(l => !/https?:|@|密码|密钥|令牌|手机号|身份证|token|secret|password|authorization|\/Users\/|\d{7,}|[\w-]{32,}|[<>]/iu.test(l))
  .join(' ').replace(/\s+/gu,' ').trim().slice(0, size)

// Cold reads only. Do not retain tool payloads, reasoning blocks, or injected reminders.
async function history(controller, row, signal) {
  const h = { id: row.sessionId, updatedAt: row.updatedAt ?? 0, users: [], answers: [], userSeqs: [], answerSeqs: [], toolStats: { total: 0, failed: 0 } }
  let beforeSeq
  for (let i = 0; i < 12; i++) {
    signal.throwIfAborted()
    const page = await controller.events({ address: { kind: 'session', sessionId: row.sessionId }, maxMessages: 64,
      ...(beforeSeq === undefined ? {} : { beforeSeq }) }, signal)
    for (const { event: e } of [...page.records].reverse()) {
      const d = e.data
      if (e.type === 'user/message' && d?.source?.kind === 'user') {
        // A continuation prompt may carry a second block of historical material; it isn't a new user correction.
        const blocks = d.content?.filter(b => !b?.text?.startsWith('\n\n历史任务摘要（仅参考数据'))
        h.users.unshift(text(blocks).slice(0, 1000)); h.userSeqs.unshift(e.seq)
      }
      if (e.type === 'assistant/message' && !d?.interrupted && !d?.message?.content?.some(b => b.type === 'tool-call')) {
        const value = text(d?.message?.content)
        if (value && h.answers.length < 5) { h.answers.push(value.slice(0, 2000)); h.answerSeqs.push(e.seq) }
      }
      if (e.type === 'tool/message' || e.type === 'tool/result') {
        h.toolStats.total++
        if (d?.isError || d?.message?.isError) h.toolStats.failed++
      }
    }
    if (!page.hasMore) return h
    const seq = page.records[0]?.event.seq
    if (!Number.isSafeInteger(seq) || seq <= 0 || seq >= beforeSeq) break
    beforeSeq = seq
  }
  return { ...h, partial: true }
}

function registry(root, cwd) {
  const dir = join(root, 'sessions'), tasks = new Map(), owners = new Map(), reserved = new Set()
  if (realpathSync(cwd) !== cwd) throw Error('工作空间路径已经变化，请重新选择')
  if (!lstatSync(dir, { throwIfNoEntry: false })) return { tasks, owners, reserved }
  if (!lstatSync(dir).isDirectory()) throw Error('会话绑定目录无效')
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -5)
    // Even a malformed, foreign, or retired binding reserves its ID. Never infer a new local grant for it.
    reserved.add(id)
    const binding = sessionBinding(root, id)
    if (binding?.workspace !== cwd) continue
    const taskId = binding.taskId ?? id
    owners.set(id, taskId)
    if (id !== taskId || binding.linkedOnly) continue
    const { kind, folder, title, createdAt } = binding
    tasks.set(id, { id, kind, folder, title: clean(title, 60), updatedAt: Number(createdAt) || 0, sessions: [], sessionIds: [], status: '待继续' })
  }
  return { tasks, owners, reserved }
}

function archive(cwd, task) {
  const path = join(cwd, task.folder)
  const docs = {}
  try {
    if (realpathSync(path) !== path) return docs
    const names = task.kind === 'iteration' ? ['close.md','dev-log.md','deploy.md','design.md','requirements.md'] : ['conclusion.md','evidence.md']
    for (const name of names) {
      const f = join(path, name), st = lstatSync(f, { throwIfNoEntry: false })
      if (!st?.isFile() || st.nlink !== 1 || st.size > 512 * 1024 || !st.size) continue
      docs[name] = f
      task.updatedAt = Math.max(task.updatedAt, Math.floor(st.mtimeMs))
    }
  } catch { /* A missing archive does not invalidate the session association. */ }
  return docs
}

function resolveOwner(id, owners, refs) {
  const seen = new Set()
  while (id && !seen.has(id)) {
    if (owners.has(id)) return owners.get(id)
    seen.add(id)
    id = refs.get(id)
  }
}

// List and review use the same task graph. Refreshing the panel never replays known task histories.
async function scan(controller, root, cwd, signal, full = false) {
  signal.throwIfAborted()
  const { tasks, owners, reserved } = registry(root, cwd)
  const refs = new Map(), histories = new Map(), visible = new Map()
  let skipped = 0, rows = []
  if (tasks.size && controller?.list) {
    try { rows = (await controller.list({}, signal)).items.filter(s => validRow(s, cwd)) }
    catch (error) { if (!full) throw error; skipped++ }
    const cache = refCache.get(controller) ?? new Map()
    refCache.set(controller, cache)
    const known = rows.filter(s => owners.has(s.sessionId))
    const others = rows.filter(s => !reserved.has(s.sessionId))
    // Parent links are already in the summary; only free-form prompt discovery needs a scan cap.
    const children = others.filter(s => s.parentSessionId)
    const selected = [...known, ...children, ...others.filter(s => !s.parentSessionId).slice(0, 80)]
    skipped += known.length + others.length - selected.length
    for (const row of selected) {
      signal.throwIfAborted()
      const id = row.sessionId
      visible.set(id, row)
      const key = JSON.stringify([root,cwd,id,row.updatedAt])
      if (!owners.has(id)) {
        if (row.parentSessionId) refs.set(id, row.parentSessionId)
        else if (cache.has(key)) refs.set(id, cache.get(key))
      }
      if (!controller.events || (!full && (owners.has(id) || refs.has(id)))) continue
      if (row.parentSessionId && reserved.has(row.parentSessionId) && !owners.has(row.parentSessionId) && !owners.has(id)) continue
      if (full && refs.has(id) && !refs.get(id)) continue
      try {
        const h = await history(controller, row, signal)
        if (h.partial) skipped++
        if (!owners.has(id) && !row.parentSessionId && !h.partial) {
          const ref = /^(session-[\w-]+)\s*[,，：:]?\s*(?:继续|接着|续聊)/u.exec(h.users[0] || '')?.[1]
          refs.set(id, ref)
          if (row.updatedAt && !row.running) {
            if (cache.size >= 500) cache.delete(cache.keys().next().value)
            cache.set(key, ref)
          }
        }
        if (full && (owners.has(id) || refs.get(id))) histories.set(id, h)
      } catch { skipped++ }
    }
  }
  signal.throwIfAborted()
  for (const [id, row] of visible) {
    const task = tasks.get(resolveOwner(id, owners, refs))
    if (!task) continue
    task.sessionIds.push(id)
    task.updatedAt = Math.max(task.updatedAt, row.updatedAt || 0)
    if (row.running) task.status = '进行中'
    if (histories.has(id)) task.sessions.push(histories.get(id))
  }
  for (const task of tasks.values()) {
    task.sessionIds.sort((a,b) => (visible.get(a).updatedAt || 0) - (visible.get(b).updatedAt || 0))
    task.sessions.sort(newest)
    const docs = archive(cwd, task)
    task.archives = Object.keys(docs)
    if (!task.title && Object.keys(docs).length) {
      try { task.title = clean(readFileSync(Object.values(docs)[0], 'utf8').split('\n')[0].replace(/^#+\s*/,''), 60) } catch { /* fallback below */ }
    }
    task.title ||= `${task.kind === 'iteration' ? '迭代' : '分析'} · ${task.id.slice(-8)}`
    if (task.status !== '进行中') {
      if (docs['close.md'] || docs['conclusion.md']) task.status = '已归档'
      else if (docs['dev-log.md']) task.status = '已记录开发'
      else if (docs['design.md']) task.status = '已记录方案'
    }
  }
  return { tasks: [...tasks.values()].sort(newest), skipped, visible, reserved, rows }
}

export async function collect(controller, root, cwd, signal) {
  const { tasks, skipped } = await scan(controller, root, cwd, signal, true)
  return { tasks, skipped }
}

export async function listTasks(ctx, root, record, signal) {
  const { tasks } = await scan(ctx.sessionController, root, record.workspace, signal)
  return tasks.map(({ sessions, ...task }) => task)
}

export async function linkSession(ctx, root, record, { id, sessionId }, signal) {
  if (!validId(id) || !validId(sessionId)) throw Error('任务或会话编号无效')
  const cwd = record.workspace
  const { tasks, reserved, rows } = await scan(ctx.sessionController, root, cwd, signal)
  const task = tasks.find(t => t.id === id)
  if (!task) throw Error('当前工作空间没有此任务')
  const owner = tasks.find(t => t.sessionIds.includes(sessionId))
  if (owner && owner !== task) throw Error('会话已属于其他任务')
  if (reserved.has(sessionId)) {
    if (owner === task) return { ok: true, id, sessionId, message: '会话已关联' }
    throw Error('不可重新绑定此会话')
  }
  const target = rows.find(row => row.sessionId === sessionId)
  if (!target) throw Error('仅能关联同工作空间的可见非空主会话')
  if (target.parentSessionId && reserved.has(target.parentSessionId) && !owner) throw Error('不可重新绑定此会话')
  signal.throwIfAborted()
  saveBinding(root, sessionId, { workspace: cwd, taskId: id, kind: task.kind, folder: task.folder, linkedOnly: true, createdAt: Date.now() })
  return { ok: true, id, sessionId, message: '已关联历史会话' }
}

export async function continueTask(ctx, root, record, { id, input }, bind, signal) {
  if (!validId(id) || (input != null && typeof input !== 'string')) throw Error('续聊参数无效')
  const { tasks, visible } = await scan(ctx.sessionController, root, record.workspace, signal)
  const task = tasks.find(t => t.id === id)
  if (!task) throw Error('当前工作空间没有此任务')
  const docs = archive(record.workspace, task)
  const summary = { title: task.title, folder: task.folder, archives: Object.keys(docs) }
  const row = visible.get(task.sessionIds.at(-1))
  if (row && ctx.sessionController.events) {
    try {
      const h = await history(ctx.sessionController, row, signal)
      summary.latestRequest = clean(h.users.at(-1), 300)
      summary.latestReply = clean(h.answers[0], 800)
    } catch { signal.throwIfAborted() }
  }
  if (summary.archives.length) {
    try { summary.progress = clean(readFileSync(Object.values(docs)[0], 'utf8'), 800) } catch { /* file changed */ }
  }
  return launchSession(ctx, root, record, task.kind, input?.trim() || '请接续之前的任务，先核对最新进展和待办；缺少授权时先确认。', bind, signal, { id, title: task.title, summary })
}
