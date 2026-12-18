import { createHash, randomUUID } from 'node:crypto'
import { pullRepo } from './git.js'
import { validateWorkspace } from './workspace.js'
import { workspaceFormat } from './schema.js'
import { migrationStatus } from './migration.js'

// Only catch up today's slot. A launch before 01:30 must not consume it.
export function syncDay(now) {
  const local = new Date(now + 8 * 3600000)
  return local.getUTCHours() * 60 + local.getUTCMinutes() >= 90 ? local.toISOString().slice(0, 10) : ''
}

function revision(record) {
  const scope = record.repos.map(r => [r.url, r.dir, r.prodBranch])
  return createHash('sha256').update(JSON.stringify([record.workspace, record.autoSync === true, scope])).digest('hex')
}

export function productionSync(config, signal, reviewing, warn) {
  const jobs = new Map(), errors = new Map()
  const busy = cwd => jobs.has(cwd)
  function status(record) {
    if (!record) return { running: false, enabled: false }
    const job = jobs.get(record.workspace)
    return { enabled: record.autoSync === true, revision: revision(record), last: record.lastSync,
      error: errors.get(record.workspace)?.message, running: !!job, current: job?.current,
      done: job?.done, total: job?.total, stopping: !!job?.stop }
  }
  function idle(cwd) {
    if (busy(cwd)) throw Error('正在同步生产代码，请等待完成或先停止同步')
  }
  function check(record, args) {
    idle(record.workspace)
    if (args?.revision !== revision(record)) throw Error('仓库或同步设置已变化，请刷新后重新确认')
  }
  function configure(record, args) {
    check(record, args)
    if (typeof args.enabled !== 'boolean' || (args.enabled && !record.repos.length)) throw Error('请先关联仓库并确认同步设置')
    config.save({ autoSync: args.enabled })
    errors.delete(record.workspace)
    return { ok: true }
  }
  function stop(cwd) {
    const job = jobs.get(cwd)
    if (job) job.stop = true // Never interrupt a merge midway.
    return status(config.get(cwd))
  }
  function ready(cwd) {
    signal.throwIfAborted()
    config.assertWritable()
    const format = workspaceFormat(cwd)
    if (validateWorkspace(cwd).path !== cwd || !format) throw Error('同步工作空间不可用')
    if (format === 2 && !migrationStatus(cwd).ready) throw Error('请先恢复未完成的迁移')
  }
  async function run(record, job, day, scheduled) {
    const cwd = record.workspace, repos = [...record.repos]
    const last = { id: randomUUID(), scheduled, total: repos.length, updated: 0, unchanged: 0, skipped: 0, failed: 0 }
    for (const [i, repo] of repos.entries()) {
      if (job.stop) break
      ready(cwd)
      job.current = repo.dir
      const result = await pullRepo(repo.url, repo.prodBranch, repo.dir, cwd, signal, { existingOnly: true })
      signal.throwIfAborted()
      const at = Date.now()
      const state = result.ok ? (result.previous === result.commit ? 'unchanged' : 'updated') : result.skipped ? 'skipped' : 'failed'
      const sync = { at, state, previous: result.previous, commit: result.commit }
      repos[i] = result.ok ? { ...repo, sync, lastPullAt: at, lastCommit: result.commit, lastError: null } :
        { ...repo, sync, lastError: result.message }
      last[state]++
      job.done++
    }
    ready(cwd)
    if (config.get(cwd)?.repos !== record.repos) throw Error('仓库清单已变化，请刷新核对')
    last.stopped = repos.length - job.done
    last.at = Date.now()
    // One attempt per day, including partial failures or an explicit stop. Manual retry stays available.
    config.save({ repos, lastSync: last, ...(day ? { lastSyncDay: day } : {}) }, cwd, false)
  }
  function start(record, args, now = Date.now(), scheduled = false) {
    const cwd = record.workspace
    if (!scheduled) check(record, args)
    if (!record.repos.length) throw Error('请先关联仓库')
    if (reviewing(cwd)) throw Error('正在复盘，请等待完成后同步')
    ready(cwd)
    const day = syncDay(now), job = { done: 0, total: record.repos.length }
    errors.delete(cwd)
    jobs.set(cwd, job)
    job.promise = run(record, job, day, scheduled).catch(error => {
      if (signal.aborted) return
      // A failed profile write must not cause a full fetch on every minute tick.
      errors.set(cwd, { day, message: '同步中断，结果未保存。部分仓库可能已更新，请刷新核对后手动重试。' })
      warn(`生产代码同步中断：${error.message}`)
    }).finally(() => jobs.delete(cwd))
    return status(record)
  }
  // Reserve work under the configuration queue; network I/O must not block project switching.
  function tick(now) {
    const day = syncDay(now)
    if (!day || signal.aborted) return
    for (const record of config.list()) {
      const cwd = record.workspace
      if (record.autoSync !== true || !record.repos.length || record.lastSyncDay === day ||
          errors.get(cwd)?.day === day || busy(cwd) || reviewing(cwd)) continue
      try { start(record, null, now, true) } catch (error) {
        if (!errors.has(cwd)) warn(`生产代码同步未启动：${error.message}`)
        errors.set(cwd, { message: '自动同步未启动，请检查工作空间与配置。' })
      }
    }
  }
  return { busy, idle, configure, status, start, stop, tick, drain: () => Promise.allSettled([...jobs.values()].map(j => j.promise)) }
}
