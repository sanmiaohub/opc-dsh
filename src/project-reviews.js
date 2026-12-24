import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { abortable, streamReview } from './engine.js'
import { settingsFor } from './reviews.js'
import { dueDay } from './jobs.js'
import { formats, workspaceFormat } from './schema.js'
import { blockedDecisions, migrationStatus } from './migration.js'
import { authorizedSource, collectSources, sourceUnchanged } from './sources.js'
import { applyFacts, listFacts, expireFacts, provenSessions } from './facts.js'
import { digest, instruction, material, parseChanges } from './extract.js'
import { currentEvidence, evidenceFreshness, preferenceText, recent, verificationBatch, verifyInstruction, resolveChecks } from './verification.js'
import { listClues, syncClues, decideClue } from './clues.js'

const collectorVersion = 2
export function evidencePolicy(record) {
  return { evidence: record?.evidence === true, connectors: record?.connectors, revoked: record?.revoked,
    repos: record?.repos ?? [], archives: record?.reviewArchives === true && record.evidence === true && !record.taskOnly }
}

const today = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0,10)
const int = v => Number.isSafeInteger(v) && v >= 0
const maxBytes = 16 * 1024 * 1024
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const corrupt = () => { throw Error('知识进度或预算损坏，未覆盖') }

// Consent lives in the owner's profile, never in project-supplied files.
export function enabled(record) {
  const cwd = record?.workspace
  return record?.knowledgeV2 === true && workspaceFormat(cwd) === formats.knowledge && migrationStatus(cwd).ready
}

// Publish a non-empty directory atomically, outside the directory rebuilt by
// archiveKnowledge. A stale-lock contender can only unlink the exact dead
// owner's nonce, never a new owner's file (or a non-empty directory).
function lockProject(cwd) {
  const dir = join(cwd, '.workbench', 'knowledge-review.lock')
  const nonce = `${process.pid}.${randomUUID()}`, staging = `${dir}.${nonce}`
  const busy = () => { throw Error('当前项目已有复盘正在执行或锁文件异常') }
  function remove(path, owner) {
    if (realpathSync(path) !== path || !stat(join(path, owner))?.isFile()) busy()
    unlinkSync(join(path, owner))
    try { rmdirSync(path) } catch (e) { if (!['ENOTEMPTY','ENOENT'].includes(e.code)) throw e }
  }
  if (stat(dir)) {
    if (!stat(dir).isDirectory() || realpathSync(dir) !== dir) busy()
    const names = readdirSync(dir), [owner] = names
    if (names.length) {
      if (names.length !== 1 || !/^[1-9]\d{0,9}\.[\da-f-]{36}$/u.test(owner)) busy()
      let dead = false
      try { process.kill(Number(owner.split('.')[0]), 0) } catch (e) { dead = e.code === 'ESRCH' }
      if (!dead) busy()
      remove(dir, owner)
    }
  }
  mkdirSync(staging, { mode: 0o700 })
  writeFileSync(join(staging, nonce), '', { flag: 'wx', mode: 0o600 })
  try { renameSync(staging, dir) } catch { remove(staging, nonce); busy() }
  return () => remove(dir, nonce)
}
function file(cwd) {
  const dir = join(cwd, '.workbench', 'knowledge'), path = join(dir, 'runtime.json')
  if (!migrationStatus(cwd).ready || realpathSync(dir) !== dir) throw Error('知识库尚未就绪')
  const s = stat(path)
  if (!s?.isFile() || s.nlink !== 1 || s.size > maxBytes) corrupt()
  return path
}
function bytes(path) { return readFileSync(path, 'utf8') }
function rollDay(state) {
  const day = today()
  if (state.day !== day) Object.assign(state, { day, calls: 0, inputTokens: 0, outputTokens: 0 })
}
function load(cwd) {
  const path = file(cwd)
  let previous = bytes(path), state
  try { state = JSON.parse(previous) } catch { corrupt() }
  if (state?.version !== formats.knowledge || !/^\d{4}-\d\d-\d\d$/u.test(state.day) || ![state.calls,state.inputTokens,state.outputTokens].every(int) ||
      !state.cursors || typeof state.cursors !== 'object' || Array.isArray(state.cursors) || !Array.isArray(state.runs) ||
      (state.refreshIds !== undefined && !Array.isArray(state.refreshIds)) ||
      (state.collectorVersion !== undefined && (!int(state.collectorVersion) || state.collectorVersion > collectorVersion)) ||
      (state.backfillIds !== undefined && !Array.isArray(state.backfillIds)) ||
      (state.clues !== undefined && (!Array.isArray(state.clues) || state.clues.some(c => typeof c?.text !== 'string' || typeof c.category !== 'string')))) corrupt()
  state.cursors = Object.assign(Object.create(null), state.cursors)
  rollDay(state)
  function guard() {
    if (file(cwd) !== path || bytes(path) !== previous) throw Error('复盘进度已被其他进程修改，未覆盖')
  }
  return { state, guard, commit() {
    guard()
    const next = JSON.stringify(state)
    if (Buffer.byteLength(next) > maxBytes) corrupt()
    const tmp = path + '.' + randomUUID() + '.tmp'
    writeFileSync(tmp, next, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, path)
    previous = next
  } }
}

export function runtimeInfo(record) {
  const { state } = load(record.workspace)
  const out = { limit: settingsFor(record).limit, runs: state.runs, lastRun: state.lastRun, lastAutoDay: state.lastAutoDay }
  out.clues = listClues(record, state.clues)
  out.collectorVersion = state.collectorVersion ?? 1
  out.backfillAvailable = !!record.evidence && !!settingsFor(record).model && backfillIds(record.workspace, state).length > 0
  if (typeof state.lastBackup === 'string' && /^rebuild-\d+-[a-f0-9-]{36}$/u.test(state.lastBackup)) {
    out.lastBackup = `.workbench/backups/${state.lastBackup}/knowledge`
  }
  for (const key of ['lastScanAt','lastModelAt','lastChangeAt','calls','processed','total','pending','failed','running','unchanged','skipped']) out[key] = state[key] ?? 0
  return out
}

// At most one interrupted extraction per project. Kept outside the knowledge
// store, never published to the client, and never trusted as a verification.
function checkpoint(root, cwd) {
  const dir = join(root, 'review-progress'), path = join(dir, digest(cwd) + '.json')
  const max = 256 * 1024
  function exists() {
    if (!stat(dir)) return false
    if (!stat(dir).isDirectory() || realpathSync(dir) !== dir) throw Error('复盘进度目录无效，未覆盖')
    const s = stat(path)
    if (s && (!s.isFile() || s.nlink !== 1 || s.size > max || (s.mode & 0o077))) {
      throw Error('复盘进度文件无效，未覆盖')
    }
    return !!s
  }
  function clear() { if (exists()) unlinkSync(path) }
  function read() {
    if (!exists()) return
    let value
    try { value = JSON.parse(bytes(path)) } catch { /* An incomplete checkpoint carries no authority. */ }
    if (int(value?.at) && value.at <= Date.now() && Date.now() - value.at < 7 * 86400000 && Array.isArray(value.changes)) return value
    clear()
  }
  function resume(saved, input) {
    const changes = saved.changes.map(c => c?.category === 'preference'
      ? { ...c, text: input.refs.get(c.evidence?.[0])?.text } : c)
    return JSON.stringify({ changes, clues: saved.clues })
  }
  function save(id, fingerprint, items, input, clues) {
    const refs = new Map([...input.refs].map(([k,r]) => [r.ref,k]))
    const known = new Map([...input.known].map(([k,f]) => [f.id,k]))
    // Only structured, filtered claims and local labels. No raw responses,
    // tool outputs, proof objects or native session coordinates in the file.
    const changes = items.map(({ key, category, scope, title, text, op, targetId, evidence }) =>
      ({ key, category, scope, title, text: category === 'preference' ? undefined : text,
        op, targetId: known.get(targetId), evidence: evidence.map(ref => refs.get(ref)) }))
    const data = JSON.stringify({ at: Date.now(), source: digest(id), fingerprint, changes, clues })
    if (Buffer.byteLength(data) > max) throw Error('复盘进度超过上限')
    if (!stat(dir)) mkdirSync(dir, { mode: 0o700, recursive: true })
    exists()
    const tmp = path + '.' + randomUUID() + '.tmp'
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, path)
  }
  return { read, resume, save, clear }
}

export function rebuildRevision(record) {
  const cwd = record.workspace, root = join(cwd, '.workbench')
  const stamp = ['schema.json', 'knowledge/facts.json', 'knowledge/runtime.json', 'knowledge/decisions.json', 'knowledge/clues.json'].map(name => {
    const s = lstatSync(join(root, name), { bigint: true, throwIfNoEntry: false })
    return s && `${s.dev}:${s.ino}:${s.ctimeNs}:${s.size}`
  })
  return digest([cwd, stamp, today(), settingsFor(record), !!record.daily, !!record.evidence, !!record.taskOnly,
    record.evidenceRevision, record.connectors, record.revoked, record.reviewArchives])
}

function checkStore(dir) {
  if (realpathSync(dir) !== dir || !stat(dir).isDirectory()) throw Error('知识目录已变化')
  for (const name of readdirSync(dir)) {
    const s = stat(join(dir, name))
    if (!['facts.json', 'runtime.json', 'usage.json', 'decisions.json', 'clues.json'].includes(name) || !s?.isFile() || s.nlink !== 1) {
      throw Error('知识目录存在未知文件或链接，未清空')
    }
  }
}

// Called under both Host queues with review jobs stopped. Keep the original
// directory intact; neither a rebuild nor a restart resets today's budget.
export function archiveKnowledge(record, revision, profileRoot) {
  if (!enabled(record)) throw Error('知识库尚未就绪')
  const release = lockProject(record.workspace)
  try { return archive(record, revision, profileRoot) } finally { release() }
}

function archive(record, revision, profileRoot) {
  const cwd = record.workspace, root = join(cwd, '.workbench'), live = join(root, 'knowledge'), backups = join(root, 'backups')
  function guard() {
    if (!enabled(record) || realpathSync(backups) !== backups || revision !== rebuildRevision(record)) {
      throw Error('知识、复盘进度或设置已变化，请刷新后重新确认')
    }
    checkStore(live)
  }
  guard()
  blockedDecisions(cwd)
  const decisions = bytes(join(live, 'decisions.json'))
  const count = listFacts(cwd).length
  const { state: { day, calls, inputTokens, outputTokens, runs, lastAutoDay } } = load(cwd)
  const name = `rebuild-${Date.now()}-${randomUUID()}`
  const fresh = JSON.stringify({ version: formats.knowledge, day, calls, inputTokens, outputTokens,
    lastAutoDay, lastBackup: name, cursors: {}, runs: [], processed: 0, pending: 0 })
  const base = join(backups, name), archive = join(base, 'knowledge'), stage = join(base, 'fresh')
  mkdirSync(base, { mode: 0o700 })
  mkdirSync(stage, { mode: 0o700 })
  const path = join(stage, 'runtime.json')
  writeFileSync(path, fresh, { flag: 'wx', mode: 0o600, flush: true })
  writeFileSync(join(stage, 'decisions.json'), decisions, { flag: 'wx', mode: 0o600, flush: true })
  checkStore(stage)
  if (realpathSync(base) !== base || bytes(path) !== fresh || bytes(join(stage, 'decisions.json')) !== decisions || stat(archive)) {
    throw Error('备份路径已变化')
  }
  guard()
  if (profileRoot) checkpoint(profileRoot, cwd).clear()
  renameSync(live, archive)
  try {
    checkStore(archive)
    if (stat(live) || realpathSync(stage) !== stage) throw Error('知识目录已被其他进程修改')
    renameSync(stage, live)
  } catch (e) {
    if (!stat(live) && realpathSync(archive) === archive) renameSync(archive, live)
    else throw Error(`目录切换失败，原知识已保存到 ${archive}`)
    throw e
  }
  return { backup: `.workbench/backups/${name}/knowledge`, count, runs: runs.length, calls }
}

function fairOrder(sources, last, resume) {
  const groups = new Map()
  for (const source of sources) {
    if (!groups.has(source.id)) groups.set(source.id, [])
    groups.get(source.id).push(source)
  }
  const ids = [...groups.keys()].sort()
  const start = resume ? ids.findIndex(id => digest(id) === resume) : ids.findIndex(id => id > last)
  if (start > 0) ids.push(...ids.splice(0, start))
  const order = []
  let queue = ids.map(id => groups.get(id))
  for (let i = 0; queue.length; i++) {
    for (const group of queue) order.push(group[i])
    queue = queue.filter(group => group.length > i + 1)
  }
  return order
}

// A fresh read of changed code has a new observation time each day, but its
// hash, location and text must be identical. External timestamps still count.
function fingerprint(input, scope, settings, state) {
  const rows = [...input.refs.values()].map(row => row.proof?.kind === 'code'
    ? { ...row, proof: { ...row.proof, at: undefined } } : row)
  return digest([scope, settings.provider, settings.model, state.lastBackup, rows,
    [...input.known.values()].map(f => [f.id, f.version])])
}

// Answers and authorized documents can yield isolated excerpts, never proof.
function actionable(row, discover) {
  return (discover && ['answer','archive'].includes(row.role) && row.text.length >= 8 && !preferenceText(row.text)) ||
    (row.role === 'user' && row.complete && preferenceText(row.text)) ||
    (row.role === 'observation' && ['schema','code'].includes(row.proof?.kind) && recent(row.proof, Date.now()))
}

// Freeze the eligible set on upgrade. A later ordinary scan must neither
// replay those sessions nor silently consume the user's opportunity to do so.
function backfillIds(cwd, state) {
  const ids = state.collectorVersion === collectorVersion ? state.backfillIds ?? [] : Object.keys(state.cursors)
  if (!ids.length) return []
  const proven = provenSessions(cwd)
  return ids.filter(id => typeof id === 'string' && /^[\w-]{1,160}$/u.test(id) && Object.hasOwn(state.cursors, id) && !proven.has(id))
}

async function run(ctx, config, record, root, job, signal, progress, runtime) {
  const cwd = record.workspace, ctl = ctx.sessionController, settings = settingsFor(record)
  const policy = evidencePolicy(record)
  const { evidence, connectors, revoked } = policy
  const scope = evidence ? digest(['observations-v1', record.evidenceRevision, { evidence, connectors, revoked }]) : undefined
  const { state, commit, guard } = runtime
  const summary = { at: job.at, automatic: job.automatic, calls: 0, added: 0, updated: 0, invalidated: 0, merged: 0, processed: 0, sessions: 0, cluesAdded: 0, filtered: 0 }
  const diagnostics = summary.diagnostics = { codeCalls: 0, codeKept: 0, codeBlockedPath: 0, codeBlockedRule: 0,
    codeBlockedProjection: 0, schemaCalls: 0, schemaKept: 0, schemaParseFailed: 0, chunksWithEvidence: 0,
    codeBlockedSuffix: 0, codeLimited: 0, schemaLimited: 0, schemaExpired: 0, schemaUnavailable: 0,
    factsSkippedAtApply: 0, extractionCalls: 0, verificationCalls: 0, parseFailed: 0,
    rejected: 0, inputTokens: 0, outputTokens: 0 }
  const failed = new Set(), processed = new Set()
  let limited = false, error = ''
  function finish(result, message) {
    summary.sessions = processed.size
    if (summary.total !== undefined) Object.assign(summary, { failed: state.failed, pending: state.pending })
    state.lastRun = { ...summary, result, message, local: !settings.model }
    if (summary.calls || summary.invalidated) state.runs = [state.lastRun, ...state.runs.slice(0, 59)]
    commit()
    return { message, limited, failed: result === 'failed', error }
  }
  try {
    signal.throwIfAborted()
    config.assertWritable?.()
    const work = checkpoint(root, cwd)
    let saved = work.read()
    const options = { ...policy, diagnostics, root, taskOnly: record.taskOnly === true, refreshIds: new Set(state.refreshIds) }
    if (state.clues?.length) {
      syncClues(record, state.clues, [], null, null, new Set(listFacts(cwd).map(f => f.text)))
      delete state.clues
      commit()
    }
    if (state.collectorVersion !== collectorVersion) {
      state.backfillIds = backfillIds(cwd, state)
      state.collectorVersion = collectorVersion
    }
    if (job.backfill) {
      if (saved) throw Error('复盘进度尚未完成，请先继续普通复盘')
      const ids = backfillIds(cwd, state)
      if (!ids.length) throw Error('复盘进度已变化，请刷新后重试')
      for (const id of ids) delete state.cursors[id]
      state.backfillIds = []
      summary.backfill = ids.length
      commit()
    }
    if (settings.model && options.archives && !state.archiveDiscoveryV1) {
      // Legacy archive offsets predate discovery and do not prove extraction.
      for (const id of Object.keys(state.cursors)) if (id.startsWith('archive:')) delete state.cursors[id]
      state.archiveDiscoveryV1 = true
    }
    if (policy.evidence) {
      summary.invalidated = expireFacts(cwd, (verification, fact, sources) => {
        const freshness = evidenceFreshness(cwd, verification, policy)
        if (freshness === 'current' || (freshness === 'stale' && fact.freshness === 'stale')) return true
        for (const source of sources) {
          // Archive proofs bind the entire document, including appends.
          if (verification.basis === 'archive' && source.id.startsWith('archive:')) delete state.cursors[source.id]
          if (!/^[\w-]{1,160}$/u.test(source.id)) continue
          delete state.cursors[source.id]
          options.refreshIds.add(source.id)
        }
        return freshness === 'stale' ? 'stale' : false
      })
      if (summary.invalidated) {
        state.refreshIds = [...options.refreshIds]
        state.lastChangeAt = Date.now()
        commit()
      }
    }
    if (state.evidenceScope !== scope) {
      // Only an explicit expansion from task-only consent requires replay.
      // Connector changes invalidate the affected proofs above, not all chats.
      if (scope && state.taskOnlyScan && !options.taskOnly) state.cursors = Object.create(null)
      state.evidenceScope = scope
      work.clear(); saved = undefined
    }
    state.taskOnlyScan = options.taskOnly
    const batch = await abortable(collectSources(ctl, cwd, state.cursors, signal, options), signal)
    signal.throwIfAborted()
    const { total, running, unchanged, skipped, sources } = batch
    diagnostics.chunksScanned = sources.length
    Object.assign(summary, { total, running, unchanged, skipped, migrationRequired: batch.migrationRequired ?? 0,
      empty: batch.empty ?? 0, archives: batch.archives ?? 0 })
    Object.assign(state, { lastScanAt: Date.now(), total, running, unchanged, skipped, failed: batch.failed, processed: 0, pending: sources.length })
    progress('本地核验完成', 0, sources.length)
    if (!settings.model) {
      if (batch.failed) error = '部分来源读取失败'
      return finish(batch.failed ? 'failed' : 'unchanged',
        `本地核验完成，失效 ${summary.invalidated} 条，${sources.length} 个分片未分析，未调用模型`)
    }
    const decisions = blockedDecisions(cwd)
    function assertCurrent(source) {
      signal.throwIfAborted()
      config.assertWritable?.()
      const current = config.get(cwd)
      if (!enabled(current) || !authorizedSource(cwd, source.id, options) ||
          current.taskOnly !== record.taskOnly || current.evidence !== record.evidence || current.reviewArchives !== record.reviewArchives ||
          (source.kind === 'archive' && !current.reviewArchives) ||
          current.evidenceRevision !== record.evidenceRevision || digest(settingsFor(current)) !== digest(settings) ||
          digest([current.connectors, current.revoked, current.repos]) !== digest([record.connectors, record.revoked, record.repos])) throw Error('复盘期间项目或授权已变化')
    }
    async function ask(source, payload, prompt, label) {
      if (!await abortable(sourceUnchanged(ctl, cwd, source, signal), signal)) throw Error('复盘期间来源已变化')
      assertCurrent(source)
      rollDay(state)
      if (state.calls >= settings.limit) { limited = true; return }
      const llm = ctx.get?.('llm')
      if (!llm?.stream) throw Error('DSH 复盘模型不可用')
      const usage = { inputTokens: 0, outputTokens: 0 }
      state.calls++; summary.calls++; state.lastModelAt = Date.now(); state.lastSource = source.id
      diagnostics[prompt === verifyInstruction ? 'verificationCalls' : 'extractionCalls']++
      commit() // Failed or cancelled requests consume the shared daily quota too.
      progress(label, state.processed, sources.length)
      try {
        const stop = AbortSignal.any([signal, AbortSignal.timeout(120000)])
        return await streamReview(llm, settings, payload, stop, usage, prompt)
      } finally {
        state.inputTokens += usage.inputTokens; state.outputTokens += usage.outputTokens
        diagnostics.inputTokens += usage.inputTokens; diagnostics.outputTokens += usage.outputTokens
      }
    }
    async function processSource(source) {
      signal.throwIfAborted()
      const resume = saved && saved.source === digest(source.id)
      // Evidence rechecks must not re-send an answer just because its connector was revoked.
      const discover = !options.refreshIds.has(source.id)
      const analyze = source.rows.some(row => actionable(row, discover))
      if (analyze) {
        const input = material(cwd, source, true, policy)
        const key = fingerprint(input, scope, settings, state)
        const raw = resume && saved.fingerprint === key ? work.resume(saved, input) :
          await ask(source, input.payload, instruction, '提炼知识')
        if (limited) return
        const proposal = parseChanges(raw, input, decisions)
        if (!discover) proposal.clues = []
        const check = verificationBatch(proposal.items, input.refs)
        if (check) {
          const response = await ask(source, check.payload, verifyInstruction, '独立核验')
          if (limited) {
            // Do not advance the cursor or publish even a mixed batch until
            // verification can finish. Tomorrow resumes with fresh source rows.
            guard()
            work.save(source.id, key, proposal.items, input, proposal.clues)
            return
          }
          resolveChecks(response, check)
        }
        const items = proposal.items.filter(i => i.verification)
        diagnostics.rejected += proposal.rejected + proposal.items.length - items.length
        if (!await abortable(sourceUnchanged(ctl, cwd, source, signal), signal)) throw Error('复盘期间来源已变化')
        assertCurrent(source)
        guard()
        if (items.some(i => !currentEvidence(cwd, i.verification, policy))) throw Error('复盘期间证据已变化')
        if (items.length) {
          const facts = listFacts(cwd)
          if ([...input.known.values()].some(f => !facts.some(g => g.id === f.id && g.version === f.version))) throw Error('复盘期间知识已变化')
          const counts = applyFacts(cwd, items, { id: source.id, cursor: digest(source.cursor), updatedAt: source.updatedAt }, policy)
          for (const k of ['added','updated','merged','invalidated']) summary[k] += counts[k] ?? 0
          summary.invalidated += counts.conflicts
          diagnostics.factsSkippedAtApply += counts.skipped
          if (counts.skipped < items.length) state.lastChangeAt = Date.now()
        }
        if (proposal.clues.length || items.length) {
          const known = new Set(listFacts(cwd).map(f => f.text))
          summary.cluesAdded += syncClues(record, [], proposal.clues, source, input, known)
        }
      } else summary.filtered++
      state.cursors[source.id] = source.cursor
      if (source.cursor.seq === source.cursor.cut && !source.cursor.offset && options.refreshIds.delete(source.id)) state.refreshIds = [...options.refreshIds]
      state.pending--; state.processed++; summary.processed++; processed.add(source.id)
      // Cheap no-op cursors travel in the next reservation or final commit.
      if (resume || analyze) commit()
      if (resume) { work.clear(); saved = undefined }
    }
    for (const source of fairOrder(sources, state.lastSource ?? '', saved?.source)) {
      if (failed.has(source.id)) continue
      try { await processSource(source) } catch (e) {
        signal.throwIfAborted()
        failed.add(source.id); state.failed++
        if (/^模型输出/u.test(e.message)) diagnostics.parseFailed++
        error = /^(?:模型输出|复盘模型|复盘期间|复盘进度|DSH 复盘|模型未正常|配置已被其他进程)/u.test(e.message) ? e.message : '读取、核验或保存失败，已保留进度'
      }
      if (limited || failed.size >= 3) break
    }
    if (state.failed) { error ||= '部分来源读取失败'; return finish('failed', error) }
    if (limited) return finish('limited', '已达每日额度，未完成部分下次继续')
    if (!summary.calls && !summary.invalidated) return finish('unchanged', summary.filtered ? '新增分片不含可提取材料，未调用模型' : '无新增可核验内容，未调用模型')
    const changed = summary.added + summary.updated + summary.merged + summary.invalidated
    return finish('completed', changed || summary.cluesAdded ? `新增 ${summary.added}，更新 ${summary.updated}，合并 ${summary.merged}，失效 ${summary.invalidated}，待核验线索 ${summary.cluesAdded}` : '未发现新的可靠结论')
  } catch (e) {
    if (signal.aborted) finish('cancelled', '已取消，已完成的分片保留')
    else { state.failed = Math.max(1, state.failed || 0); finish('failed', '扫描或保存失败，已保留进度') }
    throw e
  }
}

export function projectReviews(ctx, config, lifetime, root) {
  const jobs = new Map()
  let lastProject = ''
  function status(cwd) {
    const job = jobs.get(cwd)
    return { running: !!job?.running, stage: job?.stage ?? '', error: job?.error ?? '', at: job?.at ?? 0,
      calls: job?.running ? job.calls : undefined, done: job?.processed ?? 0, total: job?.total ?? 0 }
  }
  function cancel(cwd) {
    const job = jobs.get(cwd)
    if (job?.running) job.controller.abort()
    return status(cwd)
  }
  function start(record, { day, backfill = false } = {}) {
    const cwd = record.workspace, { model, provider, limit } = settingsFor(record)
    if (status(cwd).running) throw Error('当前项目已有复盘正在执行')
    if (!enabled(record)) throw Error('知识库尚未就绪')
    const release = lockProject(cwd)
    let running = false
    try {
      config.assertWritable?.()
      const runtime = load(cwd)
      if (backfill && (day || !model || !record.evidence || !backfillIds(cwd, runtime.state).length)) throw Error('当前没有可回补的历史会话')
      if (day) {
        const already = runtime.state.lastAutoDay === day
        config.save({ lastDay: day }, cwd, false)
        if (already) return
        runtime.state.lastAutoDay = day
        runtime.commit()
      }
      if (!!model !== !!provider || !int(limit) || !limit || limit > 300) throw Error('请先配置可用的项目复盘模型和额度')
      const result = launch(record, !!day, runtime, release, backfill)
      running = result.running
      return result
    } finally { if (!running) release() }
  }
  function launch(record, automatic, runtime, release, backfill) {
    const cwd = record.workspace, { model, limit } = settingsFor(record)
    if (model && runtime.state.calls >= limit) {
      jobs.set(cwd, { at: Date.now(), stage: '已达每日额度', done: Promise.resolve({ limited: true, message: '已达每日额度' }) })
      return { ok: true, ...status(cwd) }
    }
    const job = { running: true, automatic, backfill, at: Date.now(), calls: runtime.state.calls, stage: '扫描项目会话', controller: new AbortController() }
    const stop = AbortSignal.any([lifetime, job.controller.signal])
    jobs.set(cwd, job)
    const progress = (stage, processed, total) => Object.assign(job, { stage, processed, total, calls: runtime.state.calls })
    job.done = run(ctx, config, record, root, job, stop, progress, runtime).then(result => {
      job.stage = result.message; job.error = result.error; job.processed = runtime.state.processed
      return result
    }, e => {
      job.stage = stop.aborted ? '已取消，已完成的分片保留' : '复盘失败'
      if (!stop.aborted) job.error = /^(知识进度|复盘进度|DSH 复盘|请先配置)/u.test(e.message) ? e.message : '扫描或保存失败，已保留进度'
      return { cancelled: stop.aborted, failed: !stop.aborted }
    }).finally(() => {
      job.running = false
      try { release() } catch { job.error = '复盘锁已变化，请检查工作空间' }
    })
    return { ok: true, ...status(cwd) }
  }
  // One scheduled project at a time, independent of the current UI selection.
  // Reserve today's slot before starting: failures, cancellation, no input and
  // restarts must never turn the host's minute tick into a second daily run.
  function tick(now, syncing = () => false) {
    const day = dueDay(now)
    if (!day || lifetime.aborted || [...jobs.values()].some(j => j.running && j.automatic)) return
    const spaces = config.list().filter(s => s.knowledgeV2 === true && s.daily === true)
    const index = spaces.findIndex(s => s.workspace === lastProject)
    for (let i = 1; i <= spaces.length; i++) {
      const record = spaces[(index + i) % spaces.length], cwd = record.workspace
      if (record.lastDay === day || jobs.get(cwd)?.running || syncing(cwd)) continue
      try {
        lastProject = cwd
        if (start(record, { day })) return
      } catch (e) { ctx.logger?.warn?.(`项目复盘暂不可用：${e.message}`) }
    }
  }
  function decide(record, id, action) {
    const cwd = record.workspace
    if (!enabled(record) || status(cwd).running) throw Error('请等待复盘完成后再操作')
    const release = lockProject(cwd)
    try {
      const { state, commit } = load(cwd)
      const result = decideClue(record, id, action, state.clues)
      delete state.clues
      if (action === 'confirm') state.lastChangeAt = Date.now()
      commit()
      return result ?? { ok: true }
    } finally { release() }
  }
  return { tick, start, cancel, status, decide, wait: cwd => jobs.get(cwd)?.done,
    drain: () => Promise.allSettled([...jobs.values()].map(j => j.done)) }
}
