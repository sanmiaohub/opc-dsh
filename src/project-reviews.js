import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { abortable, streamReview } from './engine.js'
import { settingsFor } from './reviews.js'
import { dueDay } from './jobs.js'
import { workspaceFormat } from './schema.js'
import { blockedDecisions, legacyBudget, migrationStatus, preservedFacts } from './migration.js'
import { collectSources, sourceUnchanged } from './sources.js'
import { applyFacts, listFacts } from './facts.js'
import { comparisons, digest, instruction, material, parseChanges } from './extract.js'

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
  for (const key of ['lastScanAt','lastModelAt','lastChangeAt','calls','processed','total','pending','failed','running','unchanged','skipped']) out[key] = state[key] ?? 0
  return out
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
  const { deep, full, local } = options
  const { state, commit } = load(cwd)
  const run = { at: Date.now(), deep: !!deep, full: !!full, local: !!local, calls: 0, added: 0, updated: 0, invalidated: 0,
    merged: 0, rejected: 0, conflicts: 0, processed: 0, message: '扫描项目会话' }
  const failed = new Set()
  let limited = false, error = ''
  function finish(message) {
    run.message = message
    state.runs = [run, ...state.runs.slice(0, 59)]
    commit()
    return { message, limited, failed: !!state.failed, error }
  }
  try {
    signal.throwIfAborted()
    const batch = await abortable(collectSources(ctl, cwd, full ? {} : state.cursors, signal), signal)
    signal.throwIfAborted()
    const { total, running, unchanged, skipped, sources } = batch
    Object.assign(state, { lastScanAt: Date.now(), total, running, unchanged, skipped, failed: batch.failed, processed: 0, pending: sources.length })
    if (local) return finish(`本地扫描 ${total} 个会话，待分析 ${sources.length} 个分片，未调用模型`)
    if (!settings.provider || !settings.model || !int(settings.limit) || !settings.limit || settings.limit > 100) throw Error('请先配置可用的项目复盘模型和额度')
    const llm = ctx.get?.('llm')
    if (!llm?.stream) throw Error('DSH 复盘模型不可用')
    const decisions = blockedDecisions(cwd)
    if (full && state.calls < settings.limit) { state.cursors = Object.create(null); state.comparisons = [] }
    const compared = new Set(state.comparisons)
    async function processSource(source) {
      if (failed.has(source.id)) return
      signal.throwIfAborted()
      const input = source.input ?? material(cwd, source, deep)
      let proposal = { items: [], rejected: 0 }
      if (input.refs.size) {
        rollDay(state)
        if (state.calls >= settings.limit) { limited = true; return }
        const usage = { inputTokens: 0, outputTokens: 0 }
        progress(`会话 ${total} 个 · 待处理 ${state.pending} 个分片 · ${source.input ? '跨结论核对' : '提炼知识'} · 今日调用 ${state.calls + 1}/${settings.limit}`)
        state.calls++; run.calls++; state.lastModelAt = Date.now(); state.lastSource = source.id
        commit() // A failed, stalled or cancelled request still consumes the quota.
        try {
          const stop = AbortSignal.any([signal, AbortSignal.timeout(120000)])
          const raw = await streamReview(llm, settings, input.payload, stop, usage, instruction)
          proposal = parseChanges(raw, input, decisions)
        } finally {
          state.inputTokens += usage.inputTokens; state.outputTokens += usage.outputTokens
        }
      }
      signal.throwIfAborted()
      if (!source.input && !await abortable(sourceUnchanged(ctl, cwd, source, signal), signal)) throw Error('复盘期间来源已变化')
      signal.throwIfAborted()
      if (!enabled(record)) throw Error('知识库已切换')
      const checked = input.known ?? input.refs
      if (checked.size) {
        const facts = listFacts(cwd)
        if ([...checked.values()].some(f => !facts.some(g => g.id === f.id && g.version === f.version))) throw Error('对比期间知识已变化')
      }
      // No await between checking versions, atomically writing facts, and advancing
      // this source. An interrupted commit is replayable by evidence signature.
      if (proposal.items.length) {
        const counts = applyFacts(cwd, proposal.items, { id: source.id, cursor: digest(source.cursor), updatedAt: source.updatedAt })
        for (const key of ['added','updated','merged','invalidated','conflicts']) run[key] += counts[key]
        if (counts.skipped < proposal.items.length) state.lastChangeAt = Date.now()
        run.rejected += counts.skipped
      }
      run.rejected += proposal.rejected
      if (source.input) {
        compared.add(source.cursor); state.comparisons = [...compared].slice(-2000)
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
    await processAll(fairOrder(sources, state.lastSource ?? ''))
    if (deep && !limited && !state.failed) await processAll(comparisons(listFacts(cwd)).filter(s => !compared.has(s.cursor)))
    const reason = limited ? '已达每日额度' : error || (state.failed ? '部分来源读取失败' : run.calls ? '处理完成' : run.processed ? '材料已过滤，未调用模型' : '无新增可处理内容，未调用模型')
    return finish(`${reason} · ${run.processed} 个分片，新增 ${run.added}，更新 ${run.updated}，合并 ${run.merged}，冲突 ${run.conflicts}，失效 ${run.invalidated}，跳过建议 ${run.rejected}`)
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
  function tick(now) {
    if (lifetime.aborted || [...jobs.values()].some(j => j.running)) return
    const spaces = config.list().filter(s => s.knowledgeV2)
    const index = spaces.findIndex(s => s.workspace === lastProject)
    for (let i = 1; i <= spaces.length; i++) {
      const record = spaces[(index + i) % spaces.length], cwd = record.workspace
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
