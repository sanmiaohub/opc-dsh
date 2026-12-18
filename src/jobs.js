import { readFile, lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import * as knowledge from './knowledge.js'
import { registerWorkspace, workspaceFormat } from './schema.js'

const ACTIONS = new Set(['recall', 'distill', 'cite', 'stats', 'index', 'evolve'])

/**
 * 轻量异步知识库执行器。
 * 放弃每次冷启动新 Worker 线程（避免在 Electron Host 中造成高频 V8 Isolate 抖动与路径解析问题），
 * 改为通过微任务/宏任务让出事件循环并支持 AbortSignal 与超时保护。
 */
export async function knowledgeJob(cwd, action, args = [], signal) {
  if (!ACTIONS.has(action)) throw new Error('未知知识操作')
  signal?.throwIfAborted()

  const realCwd = await realpath(cwd)
  if (realCwd !== cwd) throw new Error('工作空间路径已经变化')
  if (workspaceFormat(cwd) === 2) throw Error('旧案例工具已停用，请改用项目知识检索')
  signal?.throwIfAborted()

  if (action === 'index') {
    const file = join(cwd, '.workbench', 'INDEX.md')
    const st = await lstat(file)
    const realFile = await realpath(file)
    if (realFile !== file || !st.isFile() || st.size > 1048576) {
      throw new Error('索引不是普通文件或超过 1 MiB')
    }
    const text = await readFile(file, 'utf8')
    signal?.throwIfAborted()
    return { ok: true, text }
  }

  // 让出一次事件循环，避免连续同步调用饿死主线程
  await new Promise((resolve) => setImmediate(resolve))
  signal?.throwIfAborted()
  if (workspaceFormat(cwd) === 2) throw Error('知识版本已变化，请刷新')
  if (action !== 'stats') registerWorkspace(cwd)
  if (action === 'evolve' || action === 'stats') return knowledge.scanAsync(cwd, action, args[0], signal)
  return knowledge[action](cwd, ...args)
}

// 北京时间无夏令时。仅在当天 02:00 及之后返回当天日期。
export function dueDay(now = Date.now()) {
  const local = new Date(now + 8 * 3600000)
  return local.getUTCHours() < 2 ? '' : local.toISOString().slice(0, 10)
}
