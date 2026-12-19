import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { abortable, streamReview } from './engine.js'
import { settingsFor } from './reviews.js'
import { dueDay } from './jobs.js'
import { workspaceFormat } from './schema.js'
import { blockedDecisions, legacyBudget, migrationStatus, preservedFacts } from './migration.js'
import { collectSources, sourceUnchanged } from './sources.js'
import { applyFacts, listFacts, reviewTargets, recheckFact, expireFacts } from './facts.js'
import { comparisons, digest, instruction, material, parseChanges } from './extract.js'
import { currentEvidence, verificationBatch, verifyInstruction, resolveChecks } from './verification.js'

const today = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0,10)
const int = v => Number.isSafeInteger(v) && v >= 0
const maxBytes = 16 * 1024 * 1024
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const corrupt = () => { throw Error('知识进度或预算损坏，请检查后重试，未覆盖') }

// Consent lives in the owner's profile, never in project-supplied files.
export function enabled(record) {
  const cwd = record?.workspace
  return record?.knowledgeV2 === true && workspaceFormat(cwd) === 2 && migrationStatus(cwd).ready
}
function file(cwd) {
  const dir = join(cwd, '.workbench', 'v2'), path = join(dir, 'runtime.json')
  if (!migrationStatus(cwd).ready || realpathSync(dir) !== dir) throw Error('知识库尚未就绪')
  const s = stat(path)
  if (s && (!s.isFile() || s.nlink !== 1 || s.size > maxBytes)) corrupt()
  return path
}
function bytes(path) { return stat(path) ? readFileSync(path, 'utf8') : null }
function rollDay(state) {
  if (state.day !== today()) Object.assign(state, { day: today(), calls: 0, inputTokens: 0, outputTokens: 0 })
}
function load(cwd) {
  const path = file(cwd)
  let previous = bytes(path), state
  if (previous === null) {
    const budget = legacyBudget(cwd)
    state = { version: 2, day: today(), calls: 0, inputTokens: 0, outputTokens: 0,
      ...(budget?.day === today() ? budget : {}), cursors: {}, comparisons: [], runs: [], processed: 0, pending: 0 }
  } else {
    try { state = JSON.parse(previous) } catch { corrupt() }
  }
  if (state?.version !== 2 || !/^\d{4}-\d\d-\d\d$/u.test(state.day) || ![state.calls,state.inputTokens,state.outputTokens].every(int) ||
      !state.cursors || typeof state.cursors !== 'object' || Array.isArray(state.cursors) ||
      !Array.isArray(state.comparisons) || !Array.isArray(state.runs)) corrupt()
  state.cursors = Object.assign(Object.create(null), state.cursors)
  rollDay(state)
  return { state, commit() {
    if (file(cwd) !== path || bytes(path) !== previous) throw Error('复盘进度已被其他进程修改，未覆盖')
    const next = JSON.stringify(state)
    if (Buffer.byteLength(next) > maxBytes) corrupt()
    const tmp = path + '.' + randomUUID() + '.tmp'
    writeFileSync(tmp, next, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, path)
    previous = next
  } }
}

export function runtimeInfo(record) {
  const { state } = load(record.workspace)
  const out = { limit: settingsFor(record).limit, runs: state.runs }
  if (typeof state.lastBackup === 'string' && /^rebuild-\d+-[a-f0-9-]{36}$/u.test(state.lastBackup)) {
    out.lastBackup = `.workbench/backups/${state.lastBackup}/v2`
  }
  for (const key of ['lastScanAt','lastModelAt','lastChangeAt','calls','processed','total','pending','failed','running','unchanged','skipped']) out[key] = state[key] ?? 0
  return out
}

// A confirmation belongs to one revision of this project. Counter flushes
// alone do not change the knowledge or the price/scope of a rebuild.
export function rebuildRevision(record) {
  const cwd = record.workspace, root = join(cwd, '.workbench')
  const stamp = ['schema.json', 'v2/facts.json', 'v2/runtime.json'].map(name => {
    const s = lstatSync(join(root, name), { bigint: true, throwIfNoEntry: false })
    return s && `${s.dev}:${s.ino}:${s.ctimeNs}:${s.size}`
  })
  return digest([cwd, stamp, today(), settingsFor(record), !!record.daily, !!record.evidence,
    record.evidenceRevision, record.connectors, record.revoked])
}

function checkStore(dir) {
  if (realpathSync(dir) !== dir || !stat(dir).isDirectory()) throw Error('知识目录已变化')
  for (const name of readdirSync(dir)) {
    const s = stat(join(dir, name))
    if (!['facts.json', 'runtime.json', 'usage.json'].includes(name) || !s?.isFile() || s.nlink !== 1) {
      throw Error('知识目录存在未知文件或链接，未清空')
    }
  }
}

// Synchronous, called under both Host queues with review jobs stopped. Keep
// the original directory intact, including all source indexes and counters.
export function archiveKnowledge(record, revision) {
  const cwd = record.workspace, root = join(cwd, '.workbench'), live = join(root, 'v2'), backups = join(root, 'backups')
  function guard() {
    if (!enabled(record) || realpathSync(backups) !== backups || revision !== rebuildRevision(record)) {
      throw Error('知识、复盘进度或设置已变化，请刷新后重新确认')
    }
    checkStore(live)
  }
  guard()
  blockedDecisions(cwd) // Verify the migration manifest before changing the store.
  const count = listFacts(cwd).length
  const { state: { day, calls, inputTokens, outputTokens, runs } } = load(cwd)
  const name = `rebuild-${Date.now()}-${randomUUID()}`
  const fresh = JSON.stringify({ version: 2, day, calls, inputTokens, outputTokens, imported: true,
    lastBackup: name, cursors: {}, comparisons: [], runs: [], processed: 0, pending: 0 })
  const base = join(backups, name), archive = join(base, 'v2'), stage = join(base, 'fresh')
  mkdirSync(base, { mode: 0o700 })
  mkdirSync(stage, { mode: 0o700 })
  const path = join(stage, 'runtime.json')
  writeFileSync(path, fresh, { flag: 'wx', mode: 0o600, flush: true })
  const validate = () => {
    if (realpathSync(base) !== base || realpathSync(stage) !== stage || realpathSync(path) !== path ||
        bytes(path) !== fresh || stat(archive)) throw Error('备份路径已变化')
    checkStore(stage)
  }
  validate()
  guard()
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
  return { backup: `.workbench/backups/${name}/v2`, count, runs: runs.length, calls }
}

// Called only after the migration manifest and the profile's permission agree.
// Human-edited material without a reliable verification trail is a candidate.
export function importPreserved(cwd) {
  const { state, commit } = load(cwd)
  if (state.imported) return
  const entries = preservedFacts(cwd)
  const items = entries.map(({ title, text, scope, category }, i) => ({
    title, text, scope, category, op: 'add', key: 'legacy.' + digest([category, title, text]).slice(0, 18).match(/.{6}/g).join('.'),
    evidence: [`preserved:${i}`], status: 'candidate',
  }))
  if (items.length) {
    const result = applyFacts(cwd, items, { id: 'legacy', cursor: digest(items), updatedAt: 0 })
    if (result.added) state.lastChangeAt = Date.now()
    state.runs.unshift({ kind: 'import', at: Date.now(), message: `历史人工资料：导入 ${result.added} 条候选，跳过 ${result.skipped} 条；原件保留`, calls: 0, rejected: result.skipped, ...result })
  }
  state.imported = true
  commit()
}

function fairOrder(sources, last) {
  const groups = new Map()
  for (const source of sources) {
    if (!groups.has(source.id)) groups.set(source.id, [])
    groups.get(source.id).push(source)
  }
  const ids = [...groups.keys()].sort()
  const start = ids.findIndex(id => id > last)
  if (start > 0) ids.push(...ids.splice(0, start))
  const order = []
  let queue = ids.map(id => groups.get(id))
  for (let i = 0; queue.length; i++) {
    for (const group of queue) order.push(group[i])
    queue = queue.filter(group => group.length > i + 1)
  }
  return order
}

async function run(ctx, record, options, signal, progress) {
  const cwd = record.workspace, ctl = ctx.sessionController, settings = settingsFor(record)
  const { deep, full, local, factId } = options
  const evidence = record.evidence === true
  const policy = { evidence, connectors: record.connectors, revoked: record.revoked }
  const scope = evidence ? digest(['observations-v1', record.evidenceRevision, policy]) : undefined
  const { state, commit } = load(cwd)
  const run = { at: Date.now(), deep: !!deep, full: !!full, local: !!local, calls: 0, added: 0, updated: 0, invalidated: 0,
    merged: 0, rejected: 0, conflicts: 0, processed: 0, single: !!factId, verified: 0, expired: 0, message: '扫描项目会话' }
  const failed = new Set()
  state.failed ??= 0
  let limited = false, error = ''
  function finish(message) {
    run.message = message
    state.runs = [run, ...state.runs.slice(0, 59)]
    commit()
    return { message, limited, failed: !!state.failed, error }
  }
  try {
    signal.throwIfAborted()
    const reset = full || (evidence && state.evidenceScope !== scope)
    const batch = factId ? { sources: [], total: state.total } : await abortable(
      collectSources(ctl, cwd, reset ? {} : state.cursors, signal, policy), signal)
    signal.throwIfAborted()
    const { total, running, unchanged, skipped, sources } = batch
    if (!factId) Object.assign(state, { lastScanAt: Date.now(), total, running, unchanged, skipped, failed: batch.failed, processed: 0, pending: sources.length })
    if (evidence) {
      run.expired = expireFacts(cwd, v => currentEvidence(cwd, v, policy), factId)
      if (run.expired) state.lastChangeAt = Date.now()
    }
    if (local) return finish(`本地扫描 ${total} 个会话，待分析 ${sources.length} 个分片，未调用模型`)
    if (!settings.provider || !settings.model || !int(settings.limit) || !settings.limit || settings.limit > 300) throw Error('请先配置可用的项目复盘模型和额度')
    const llm = ctx.get?.('llm')
    if (!llm?.stream) throw Error('DSH 复盘模型不可用')
    const decisions = blockedDecisions(cwd)
    if (!factId && reset && state.calls < settings.limit) {
      state.cursors = Object.create(null); state.comparisons = []; state.evidenceScope = scope
    }
    const compared = new Set(state.comparisons)
    const tried = new Set()
    const remember = key => { compared.add(key); state.comparisons = [...compared].slice(-2000) }
    async function ask(payload, prompt, label) {
      signal.throwIfAborted()
      rollDay(state)
      if (state.calls >= settings.limit) { limited = true; return }
      const usage = { inputTokens: 0, outputTokens: 0 }
      const prefix = factId ? '单条重新分析' : `会话 ${total} 个 · 待处理 ${state.pending} 个分片`
      progress(`${prefix} · ${label} · 今日调用 ${state.calls + 1}/${settings.limit}`)
      state.calls++; run.calls++; state.lastModelAt = Date.now()
      commit() // Even failed or cancelled requests consume the shared daily quota.
      try {
        const stop = AbortSignal.any([signal, AbortSignal.timeout(120000)])
        return await streamReview(llm, settings, payload, stop, usage, prompt)
      } finally {
        state.inputTokens += usage.inputTokens; state.outputTokens += usage.outputTokens
      }
    }
    async function verify(check) {
      const raw = await ask(check.payload, verifyInstruction, '独立核对证据')
      if (limited) return
      resolveChecks(raw, check)
      for (const { item } of check.checks) tried.add(digest([item.title, item.text, item.scope, check.payload.observations]))
    }
    function assertCurrent(items) {
      if (!enabled(record) || items.some(i => !currentEvidence(cwd, i.verification, policy))) throw Error('复盘期间证据或项目已变化')
    }
    async function processSource(source) {
      if (failed.has(source.id)) return
      signal.throwIfAborted()
      const input = source.input ?? material(cwd, source, deep)
      let proposal = { items: [], rejected: 0 }
      if (input.refs.size) {
        const raw = await ask(input.payload, instruction, source.input ? '跨结论核对' : '提炼知识')
        if (limited) return
        state.lastSource = source.id
        proposal = parseChanges(raw, input, decisions)
        if (evidence && !source.input) {
          const check = verificationBatch(proposal.items, input.refs)
          // At the quota boundary persist candidates; the deep queue can
          // verify them later even with a limit of one call per day.
          if (check) await verify(check)
        }
      }
      signal.throwIfAborted()
      if (!source.input && !await abortable(sourceUnchanged(ctl, cwd, source, signal), signal)) throw Error('复盘期间来源已变化')
      signal.throwIfAborted()
      assertCurrent(proposal.items)
      const checked = input.known ?? input.refs
      if (checked.size) {
        const facts = listFacts(cwd)
        if ([...checked.values()].some(f => !facts.some(g => g.id === f.id && g.version === f.version))) throw Error('对比期间知识已变化')
      }
      // No await between checking versions, atomically writing facts, and advancing
      // this source. An interrupted commit is replayable by evidence signature.
      if (proposal.items.length) {
        const counts = applyFacts(cwd, proposal.items, { id: source.id, cursor: digest(source.cursor), updatedAt: source.updatedAt })
        run.verified += counts.verified
        for (const key of ['added','updated','merged','invalidated','conflicts']) run[key] += counts[key]
        if (counts.skipped < proposal.items.length) state.lastChangeAt = Date.now()
        run.rejected += counts.skipped
      }
      run.rejected += proposal.rejected
      if (source.input) {
        remember(source.cursor)
      } else {
        state.cursors[source.id] = source.cursor
        state.pending--; state.processed++; run.processed++
      }
      commit()
    }
    async function processAll(work) {
      for (const source of work) {
        try { await processSource(source) } catch (e) {
          signal.throwIfAborted()
          failed.add(source.id); state.failed++
          error = /^(?:模型输出|复盘模型|复盘期间|对比期间|模型未正常)/u.test(e.message) ? e.message : '来源校验、模型或知识保存失败，保留进度'
        }
        if (limited || failed.size >= 3) break
      }
    }
    async function replenish() {
      const targets = reviewTargets(cwd).filter(f => factId ? f.id === factId : !f.peer || f.id < f.peer)
      if (!targets.length) return
      // Bound historical reads. Rebuild projections from genuine events, never
      // open a file path or run a command supplied by a model or knowledge file.
      targets.sort((a, b) => a.id.localeCompare(b.id))
      const next = targets.findIndex(f => f.id.localeCompare(state.lastChecked ?? '') > 0)
      if (next > 0) targets.push(...targets.splice(0, next))
      const group = targets.slice(0, 12), sessionIds = new Set()
      const origins = f => [...new Set(f.sources.map(s => s.id).filter(id => !id.includes(':')))].slice(0, 4)
      for (const f of group) for (const id of origins(f)) sessionIds.add(id)
      if (!sessionIds.size) { if (!factId) state.lastChecked = group.at(-1).id; return }
      const past = await abortable(collectSources(ctl, cwd, {}, signal, { ...policy, sessionIds, refresh: true }), signal)
      const available = new Set(past.sources.map(s => s.id))
      if (past.failed) { error = '部分来源不可用，下次重试'; state.failed += past.failed }
      for (const f of group) {
        signal.throwIfAborted()
        if (!factId) state.lastChecked = f.id
        if (origins(f).some(id => !available.has(id))) {
          if (factId) error = '原会话缺失、仍在运行或不可读，未改写结论'
          continue
        }
        if (factId && f.version !== options.factVersion + run.expired) throw Error('对比期间知识已变化')
        const cited = new Set(f.sources.flatMap(s => s.evidence))
        const linked = past.sources.filter(s => s.rows.some(r => cited.has(r.ref)))
        const refs = new Map()
        for (const s of linked) for (const r of s.rows) {
          if (r.role === 'observation' || cited.has(r.ref)) refs.set(r.ref, r)
        }
        const items = [...new Set([f.text, f.alternative].filter(Boolean))].map(text => ({
          text, title: f.title, scope: f.scope, category: f.category, op: 'update', targetId: f.id, evidence: [...refs.keys()],
        }))
        const check = verificationBatch(items, refs, f.status === 'conflict')
        const key = digest([f.id, f.version, check?.payload, [...refs.values()].map(r => r.proof?.hash)])
        if (check && (factId || !compared.has(key))) {
          if (check.refs.size > 24 || check.payload.observations.reduce((n, r) => n + r.text.length, 0) > 9600) continue
          if (items.length === 1 && tried.has(digest([f.title, f.text, f.scope, check.payload.observations]))) {
            remember(key); continue
          }
          await verify(check)
          if (limited) return
        }
        const supported = items.filter(i => i.verification)
        if (!supported.length && (!check || compared.has(key))) continue
        for (const s of new Map(linked.map(s => [s.id, s])).values()) {
          if (!await abortable(sourceUnchanged(ctl, cwd, s, signal), signal)) throw Error('复盘期间来源已变化')
        }
        signal.throwIfAborted()
        assertCurrent(supported)
        if (supported.length === 1) {
          const [chosen] = supported
          const source = { id: `recheck:${f.id}`, cursor: key, updatedAt: f.sources[0].updatedAt,
            evidence: chosen.evidence.slice(0, 32) }
          if (!recheckFact(cwd, { ...chosen, id: f.id, version: f.version, source })) throw Error('对比期间知识已变化')
          run.updated++; run.verified++; state.lastChangeAt = Date.now()
        }
        remember(key); commit()
      }
    }
    if (!factId) await processAll(fairOrder(sources, state.lastSource ?? ''))
    if (deep && evidence && !limited && (factId || !state.failed)) {
      try { await replenish() } catch (e) {
        signal.throwIfAborted(); state.failed++
        error = /^(?:模型输出|复盘期间|对比期间)/u.test(e.message) ? e.message : '补证未完成，保留原结论并等待重试'
      }
    }
    if (factId) return finish(limited ? '已达每日额度' : error || (run.verified ? '重新分析完成，证据支持结论' : '证据不足或仍有矛盾，保留当前状态'))
    if (deep && !limited && !state.failed) await processAll(comparisons(listFacts(cwd)).filter(s => !compared.has(s.cursor)))
    const reason = limited ? '已达每日额度' : error || (state.failed ? '部分来源读取失败' : run.calls ? '处理完成' : run.processed ? '材料已过滤，未调用模型' : '无新增可处理内容，未调用模型')
    return finish(`${reason} · ${run.processed} 个分片，新增 ${run.added}，更新 ${run.updated}，验证通过 ${run.verified}，证据过期 ${run.expired}，合并 ${run.merged}，冲突 ${run.conflicts}，失效 ${run.invalidated}，跳过建议 ${run.rejected}`)
  } catch (e) {
    if (signal.aborted) finish('已取消，已完成的分片保留')
    else { state.failed = Math.max(1, state.failed || 0); finish('扫描或保存失败，未完成部分下次重试') }
    throw e
  }
}

export function projectReviews(ctx, config, lifetime) {
  const jobs = new Map(), due = new Map()
  let lastProject = ''
  function status(cwd) {
    const job = jobs.get(cwd)
    return { running: !!job?.running, stage: job?.stage ?? '', error: job?.error ?? '' }
  }
  function cancel(cwd) {
    const job = jobs.get(cwd)
    if (job?.running) job.controller.abort()
    return status(cwd)
  }
  function start(record, options = {}) {
    const cwd = record.workspace
    if (status(cwd).running) throw Error('当前项目已有复盘正在执行')
    if (!enabled(record)) throw Error('请先确认启用工作区知识')
    if (options.factId) {
      const f = listFacts(cwd).find(f => f.id === options.factId)
      if (!record.evidence || !f || f.version !== options.factVersion || f.userEdited ||
          !(['candidate','conflict'].includes(f.status) || f.status === 'active' && !currentEvidence(cwd, f.verification, record))) {
        throw Error('知识已变化或不可自动补证，请刷新后再试')
      }
    }
    const job = { running: true, stage: '扫描项目会话', controller: new AbortController() }
    const stop = AbortSignal.any([lifetime, job.controller.signal])
    jobs.set(cwd, job)
    job.done = run(ctx, record, options, stop, stage => { job.stage = stage }).then(result => {
      job.stage = result.message
      job.error = result.error
      return result
    }, e => {
      job.stage = stop.aborted ? '已取消，已完成的分片保留' : '复盘失败'
      if (!stop.aborted) job.error = /^(知识进度|复盘进度|DSH 复盘|请先配置|迁移清单)/u.test(e.message) ? e.message : '扫描或保存失败，请检查会话和知识库后重试'
      return { cancelled: stop.aborted, failed: !stop.aborted }
    }).finally(() => { job.running = false })
    return { ok: true, ...status(cwd) }
  }
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return
    const cwd = ctx.workingDirectory?.get(agent.session)
    if (cwd && config.get(cwd)?.knowledgeV2 === true) due.set(cwd, Math.min(due.get(cwd) ?? Infinity, Date.now() + 180000))
  })
  // One scheduled project at a time. Keep a rotation so a large or unavailable
  // workspace cannot monopolize every tick; the active UI selection is unrelated.
  function tick(now, syncing = () => false) {
    if (lifetime.aborted || [...jobs.values()].some(j => j.running)) return
    const spaces = config.list().filter(s => s.knowledgeV2)
    const index = spaces.findIndex(s => s.workspace === lastProject)
    for (let i = 1; i <= spaces.length; i++) {
      const record = spaces[(index + i) % spaces.length], cwd = record.workspace
      if (syncing(cwd)) continue
      const settings = settingsFor(record), day = dueDay(now)
      const daily = !!(record.daily && day && record.lastDay !== day)
      const retry = !!(record.daily && day && record.deepRetry?.day === day && now >= record.deepRetry.at)
      const deep = daily || retry
      if (!deep && !(settings.incremental && settings.model && now >= (due.get(cwd) ?? 0))) continue
      try {
        config.assertWritable()
        if (!enabled(record)) continue
        if (deep) config.save({ lastDay: day, deepRetry: null }, cwd, false)
        due.set(cwd, now + 900000)
        start(record, { deep, local: !settings.model })
        lastProject = cwd
        jobs.get(cwd).done.then(result => {
          const current = config.get(cwd)
          if (lifetime.aborted || result.cancelled || !current?.knowledgeV2 || current.review !== record.review || !deep || current.lastDay !== day || !current.daily) return
          const patch = { lastEvolution: { at: Date.now(), message: result.message || '复盘失败' } }
          if (result.failed && daily && !result.limited && settings.model) patch.deepRetry = { day, at: now + 1800000 }
          if (!result.failed && !result.limited && settings.model) patch.lastDeepDay = day
          config.save(patch, cwd, false)
        }).catch(e => ctx.logger?.warn?.(e.message))
        return
      } catch (e) { ctx.logger?.warn?.(`项目复盘暂不可用：${e.message}`) }
    }
  }
  return { tick, start, cancel, status, wait: cwd => jobs.get(cwd)?.done, wake: cwd => due.delete(cwd),
    drain: () => Promise.allSettled([...jobs.values()].map(j => j.done)) }
}
