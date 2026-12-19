import { collect, sessionsUnchanged } from './tasks.js'
import { abortable, runReview } from './engine.js'
import { history, saveReview } from './memory.js'
import { library } from './library.js'

export function settingsFor(record) {
  const { provider = '', model = '', limit = 20, incremental = false } = record?.review ?? {}
  return { provider, model, limit, auto: !!model, incremental }
}

export function checkSettings(record, args) {
  const expected = args?.expectedSettings
  if ((expected && Object.entries(settingsFor(record)).some(([k, v]) => expected[k] !== v)) ||
      (args?.expectedDaily !== undefined && args.expectedDaily !== !!record.daily)) {
    throw Error('复盘模型、策略或日程已变更，请刷新并核对后再试')
  }
}

export async function models(llm) {
  const routes = await Promise.all((llm?.listProviders?.() ?? []).map(async ({ id }) => {
    try {
      return (await llm.listModels(id)).filter(m => m.id).map(m => ({ provider: id, model: m.id }))
    } catch { return [] } // One offline adapter must not hide other routes.
  }))
  return { models: routes.flat() }
}

export async function validateSettings(llm, args) {
  const { provider, model, limit, auto, incremental } = settingsFor({ review: args })
  if (!args || typeof provider !== 'string' || typeof model !== 'string' || !!model !== !!provider ||
      !Number.isInteger(limit) || limit < 1 || limit > 300 || (args.auto !== undefined && typeof args.auto !== 'boolean') || typeof incremental !== 'boolean') {
    throw Error('请检查复盘模型、开关与每日调用上限（1–300）')
  }
  if (model && !(await models(llm)).models.some(m => m.provider === provider && m.model === model)) {
    throw Error('所选模型不在 DSH 当前模型列表，请刷新后重试')
  }
  return { provider, model, limit, auto, incremental: !!model && incremental }
}

function references(cwd) {
  const score = item => Object.values(item.feedback ?? {}).some(n => n > 0) ? 1 : 0
  return library(cwd).filter(item => !['archived','superseded','inactive','stale'].includes(item.status))
    .sort((a,b) => score(b) - score(a) || a.id.localeCompare(b.id))
    .map(item => score(item) ? item : { ...item, feedback: undefined })
}

// A job owns a fixed workspace and settings snapshot. The model never holds a write queue.
export function createReviews({ ctx, root, signal, write, maintain }) {
  let current, controller, completion
  const status = cwd => current?.cwd === cwd
    ? { running: current.running, stage: current.stage, error: current.error }
    : { running: false, stage: '', error: '' }

  async function perform(record, deep, scheduled, stop, progress) {
    const cwd = record.workspace, settings = settingsFor(record)
    const llm = ctx.get?.('llm')
    if (!settings.model || !llm?.stream) throw Error('请先在项目设置中选择可用的 DSH 复盘模型')
    const batch = await abortable(collect(ctx.sessionController, root, cwd, stop), stop)
    stop.throwIfAborted()
    if (scheduled) batch.tasks = batch.tasks.filter(t => t.status !== '进行中')
    const sessions = batch.tasks.reduce((n, t) => n + t.sessions.length, 0)
    const prefix = `检查 ${batch.tasks.length} 个任务 · ${sessions} 个会话`
    let saved = 0
    const result = await runReview({ llm, cwd, batch, settings, deep, signal: stop,
      previous: history(cwd), library: references(cwd), progress: text => progress(`${prefix} · ${text}`),
      save: async (data, unchanged) => {
        if (data.auto && data.sessionCount && data.changes.length) {
          const tasks = batch.tasks.filter(t => data.taskIds.includes(t.id))
          if (!await abortable(sessionsUnchanged(ctx.sessionController, root, cwd, stop, tasks), stop)) {
            throw Error('复盘期间会话已变化，请重新复盘')
          }
        }
        return write(() => {
          stop.throwIfAborted()
          if (!unchanged()) throw Error('复盘期间归档已变化，请重新复盘')
          const report = saveReview(cwd, data)
          saved++
          return report
        })
      },
    })
    stop.throwIfAborted()
    if (saved) {
      progress('已保存复盘，正在整理知识索引')
      const outcome = await maintain(cwd, stop)
      if (!outcome.ok) throw Error(`复盘已保存，整理失败：${outcome.message}`)
    }
    return { stage: `${prefix} · ${result.message}`, limited: result.limited }
  }

  function start(record, deep, scheduled = false) {
    if (current?.running) throw Error('已有复盘正在执行，请等待完成或取消')
    controller = new AbortController()
    const stop = AbortSignal.any([signal, controller.signal])
    const job = { cwd: record.workspace, running: true, stage: '正在收集工作记录', error: '' }
    current = job
    completion = perform(record, deep, scheduled, stop, stage => { job.stage = stage })
      .then(result => { job.stage = result.stage; job.limited = result.limited }, error => {
        job.stage = stop.aborted ? '已取消，已保存的批次保留' : '复盘失败'
        if (!stop.aborted) job.error = error.message || '复盘异常'
      }).then(() => {
        job.running = false
        return { cancelled: stop.aborted, failed: !!job.error, limited: !!job.limited }
      })
    return { ok: true, ...status(record.workspace) }
  }

  function cancel(cwd) {
    if (current?.running && current.cwd === cwd) {
      current.stage = '正在取消'
      controller.abort()
    }
    return { ok: true, ...status(cwd) }
  }
  return { start, cancel, status, wait: () => completion }
}
