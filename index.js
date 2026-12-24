import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { pluginInfo } from './src/version.js'
import { formats, workspaceFormat } from './src/schema.js'
import { createSkillProvider } from './src/skill-provider.js'
import { defaultRoot, openConfig } from './src/config.js'
import { checkBranches, pullRepo, deriveDir, repoState } from './src/git.js'
import { productionSync } from './src/repo-sync.js'
import { writeAgentsMd, inspectAgentsMd, getAgentsMd } from './src/agents-md.js'
import { ensureSkeleton, validateWorkspace } from './src/workspace.js'
import {
  CONNECTOR_GROUPS,
  CONNECTOR_NAME_RE,
  normalizeConnectors,
} from './src/connectors.js'
import { startTask } from './src/sessions.js'
import { authorizedSource } from './src/sources.js'
import { scopedTools } from './src/task-tools.js'
import { listTasks, linkSession, continueTask } from './src/tasks.js'
import { checkSettings, models, settingsFor, validateSettings } from './src/reviews.js'
import { migrationStatus, ensureKnowledge } from './src/migration.js'
import { enabled, projectReviews, runtimeInfo, rebuildRevision, archiveKnowledge, evidencePolicy } from './src/project-reviews.js'
import { registerRecall, recallStats } from './src/recall.js'
import { listFacts } from './src/facts.js'

export const name = 'opc-workbench'
// Keep the source index and raw observations on the Host.
function publicFact({ id, key, title, text, category, scope, status, freshness, createdAt, updatedAt, aliases, verification }) {
  const result = { id, key, title, text, category, scope, status, freshness, createdAt, updatedAt, aliases }
  if (verification) {
    const { at, basis, summary, proofs } = verification
    result.verification = { at, basis, summary, proofs: proofs.map(({ kind, label, scope, at }) => ({ kind, label, scope, at })) }
  }
  return result
}

function projectFacts(record) {
  return listFacts(record.workspace, evidencePolicy(record)).filter(f => ['current','stale'].includes(f.freshness)).map(publicFact)
}

export const inject = [
  'skills',
  'tools',
  'systemPrompt',
  'agents',
  'webServer',
  'sessionController',
  'workspaceRegistry',
  'directoryPicker',
  'workingDirectory',
]

/** 串行队列：保证同一时刻只有一个任务，但不与其它队列互相阻塞。 */
function createQueue() {
  let tail = Promise.resolve()
  return function run(fn) {
    const result = tail.then(fn)
    tail = result.catch(() => {})
    return result
  }
}

export function createWorkbench(ctx, root = defaultRoot) {
  const config = openConfig(root)
  const lifetime = new AbortController()
  const { signal } = lifetime
  // Git、配置和重建串行；模型请求不占用此队列。
  const changes = createQueue()
  function guardedQueue(queue, fn, switching = false) {
    const workspace = config.get()?.workspace
    return queue(() => {
      signal.throwIfAborted()
      if (config.get()?.workspace !== workspace) throw Error('工作空间已切换，请刷新后再试')
      config.assertWritable()
      if (workspace && !switching) workspaceFormat(workspace)
      return fn(config.get())
    })
  }
  const mutation = fn => guardedQueue(changes, fn)
  // A disk conversion is not permission to send ordinary conversations, code
  // or tool output to a provider. Preserve older task-only grants separately.
  function prepare(cwd, existing, activate) {
    config.assertWritable()
    ensureKnowledge(cwd, existing)
    if (!activate && existing?.knowledgeV2 === true) return
    config.save({ knowledgeV2: true, daily: existing?.daily ?? true,
      taskOnly: existing ? existing.taskOnly ?? existing.knowledgeV2 !== true : false }, cwd, activate)
  }
  const pending = new Set(config.list().map(r => r.workspace))
  function prepareRegistered() {
    let changed = false
    for (const cwd of pending) {
      try {
        if (!workspaceReady(config.get(cwd))) continue
        prepare(cwd, config.get(cwd), false)
        pending.delete(cwd)
        changed = true
      } catch (e) {
        ctx.logger?.warn?.(`OPC 知识库暂不可用：${e.message}`)
      }
    }
    return changed
  }
  prepareRegistered()
  const bind = scopedTools(ctx, root)
  const projects = projectReviews(ctx, config, signal, root)
  const sync = productionSync(config, signal, cwd => projects.status(cwd).running,
    message => ctx.logger?.warn?.(message))
  const refreshRecall = registerRecall(ctx, (cwd, agent) => {
    const record = config.get(cwd)
    return !!cwd && !signal.aborted && enabled(record) &&
      (!agent || authorizedSource(cwd, agent.id, { root, taskOnly: record.taskOnly }))
  }, cwd => evidencePolicy(config.get(cwd)))
  bind.refreshKnowledge = () => config.get()?.taskOnly ? refreshRecall() : undefined
  function requireProject(record) {
    if (!enabled(record)) throw Error('项目知识库尚未就绪')
    return record.workspace
  }

  async function doPull({ url, prodBranch, testBranch }, record) {
    const cwd = record.workspace
    sync.idle(cwd)
    const cleanUrl = String(url ?? '').trim()
    const prod = String(prodBranch ?? '').trim()
    const test = String(testBranch ?? '').trim()
    const dir = deriveDir(cleanUrl)
    if (record.repos.some((r) => r.dir === dir && r.url !== cleanUrl)) {
      throw Error(`目录 ${dir} 已被其他仓库使用`)
    }
    const check = await checkBranches(cleanUrl, prod, test, cwd, signal)
    if (!check.ok) return check
    signal.throwIfAborted()

    const result = await pullRepo(cleanUrl, prod, dir, cwd, signal)
    signal.throwIfAborted()
    workspaceFormat(cwd)
    if (!result.ok) {
      // 把失败原因写回该仓库记录，供页面展示。
      const repos = record.repos.map((r) => (r.url === cleanUrl ? { ...r, lastError: result.message } : r))
      try {
        config.save({ repos })
      } catch {
        // 配置写入失败时仍然返回拉取错误
      }
      return { ...result, dir }
    }

    const entry = {
      url: cleanUrl,
      prodBranch: prod,
      testBranch: test,
      dir,
      lastPullAt: Date.now(),
      lastCommit: result.commit ?? null,
      lastError: null,
    }
    const repos = [...record.repos]
    const index = repos.findIndex((r) => r.url === cleanUrl)
    if (index < 0) repos.push(entry)
    else repos[index] = entry
    const saved = config.save({ repos })

    let message = result.message
    try {
      if (!inspectAgentsMd(cwd).exists) await writeAgentsMd(saved, signal)
    } catch (error) {
      signal.throwIfAborted()
      message += `；仓库已保存，生成 AGENTS.md 失败：${error.message}`
    }
    return { ...result, dir, message }
  }

  /** 读取当前 profile 已配置的 MCP 连接器名称；服务缺失时返回空列表并给页面提示。 */
  function availableConnectors() {
    try {
      const manager = typeof ctx.get === 'function' ? ctx.get('mcpManager') : undefined
      if (!manager || typeof manager.list !== 'function') return { list: [], error: '未检测到 DSH 的 MCP 管理服务，无法读取已配置连接器' }
      const entries = manager.list()
      if (!Array.isArray(entries)) return { list: [], error: '' }
      const seen = new Set()
      const list = []
      for (const entry of entries) {
        if (!entry || typeof entry.name !== 'string') continue
        if (!CONNECTOR_NAME_RE.test(entry.name)) continue
        if (seen.has(entry.name)) continue
        seen.add(entry.name)
        list.push({ name: entry.name, state: entry?.status?.state ?? '' })
      }
      list.sort((a, b) => a.name.localeCompare(b.name))
      return { list, error: '' }
    } catch (error) {
      return { list: [], error: `读取连接器失败：${error?.message ?? error}` }
    }
  }

  async function snapshot(_, record, retry = true) {
    const workspace = record?.workspace ?? ''
    const validated = workspace ? validateWorkspace(workspace) : { ok: false }
    let available = !!validated.ok && validated.path === workspace
    let workspaceSchema = null, warning = config.warning()
    if (available) {
      try { workspaceSchema = workspaceFormat(workspace) }
      catch (err) { warning = err.message; available = false }
    }
    const repos = []
    if (available) {
      for (const repo of record.repos ?? []) {
        repos.push({ ...repo, state: await repoState(repo.dir, workspace, signal) })
      }
    }
    // Finish asynchronous reads before pairing the review result with job
    // status. A short review can finish while the task list is loading.
    let tasks = []
    if (available) {
      try { tasks = await listTasks(ctx, root, record, signal) } catch (error) { warning ||= error.message }
    }
    let v2
    if (available) {
      try {
        const migration = migrationStatus(workspace)
        v2 = { migration }
        if (migration.ready && enabled(record)) {
          v2.evidence = record.evidence === true
          v2.reviewArchives = record.reviewArchives === true
          v2.taskOnly = !!record.taskOnly
          v2.rebuildRevision = rebuildRevision(record)
          v2.facts = projectFacts(record)
          v2.runtime = runtimeInfo(record)
          v2.runtime.lastChangeAt = Math.max(v2.runtime.lastChangeAt, v2.facts[0]?.updatedAt ?? 0)
          v2.usage = recallStats(workspace)
        } else migration.ready = false
      } catch (error) {
        v2 = { migration: { ready: false, warning: error.message } }
        warning = warning || error.message
      }
    } else if (workspace) {
      warning = warning || '当前工作空间不可用，请检查目录或切换工作空间'
    }
    // Do not issue an unbounded chain of reads when the project changes.
    const latest = config.get()
    if (latest !== record) {
      if (retry) return snapshot(_, latest, false)
      throw Error('仓库或项目已变化，请刷新后再试')
    }
    const availableConnectorInfo = availableConnectors()
    if (availableConnectorInfo.error) warning = warning || availableConnectorInfo.error
    return {
      plugin: pluginInfo,
      schema: { supported: formats, config: config.format(), workspace: workspaceSchema },
      configured: available,
      workspace,
      repos,
      sync: sync.status(record),
      connectorGroups: CONNECTOR_GROUPS,
      connectors: normalizeConnectors(record?.connectors),
      availableConnectors: availableConnectorInfo.list,
      v2,
      warning,
      agentsMd: available ? inspectAgentsMd(workspace) : {},
      daily: !!record?.daily,
      lastEvolution: record?.lastEvolution,
      lastDay: record?.lastDay,
      tasks,
      evolution: { settings: settingsFor(record), job: projects.status(workspace) },
    }
  }

  const operations = {
    snapshot: (args, record) => snapshot(args, record),

    pull: args => mutation(record => doPull(args, record)),
    setAutoSync: args => mutation(record => sync.configure(record, args)),
    syncRepos: args => mutation(record => sync.start(record, args)),
    syncStatus: (_, record) => sync.status(record),
    stopSync: (_, record) => sync.stop(record.workspace),

    rebuildKnowledge: args => mutation(async record => {
      const cwd = requireProject(record)
      sync.idle(cwd)
      if (args?.confirm !== true || !args.expectedSettings || typeof args.expectedDaily !== 'boolean' ||
          args.revision !== rebuildRevision(record)) throw Error('请刷新并重新确认清空重建范围')
      checkSettings(record, args)
      const idle = () => {
        if (projects.status(cwd).running) throw Error('复盘正在执行，请先取消或等待完成')
      }
      idle()
      const llm = ctx.get?.('llm'), settings = settingsFor(record)
      if (!settings.model || !llm?.stream) throw Error('请先选择可用的 DSH 复盘模型')
      if (runtimeInfo(record).calls >= settings.limit) throw Error('已达每日额度，未清空，请额度恢复后再试')
      await validateSettings(llm, settings)
      signal.throwIfAborted()
      config.assertWritable()
      idle()
      if (config.get() !== record || !ctx.get?.('llm')?.stream) throw Error('配置已变化，请刷新后重试')
      refreshRecall.flush(cwd)
      const result = archiveKnowledge(record, args.revision, root)
      try {
        return { ...result, ...projects.start(record) }
      } catch {
        return { ...result, ok: true, running: false, message: '已备份并清空，但未能启动重建，请刷新后点击立即复盘' }
      }
    }),

    // 目录选择不进入任何队列：它等待用户操作，绝不能阻塞其它请求。
    async chooseDirectory() {
      const picker = ctx.directoryPicker.capability()
      if (picker.kind !== 'native') throw Error('此环境请直接输入本机绝对路径')
      const picked = await picker.pick(signal)
      if (typeof picked !== 'string' || !picked) return { path: null }
      return { path: picked }
    },

    setWorkspace: (path) =>
      guardedQueue(changes, async () => {
        const check = validateWorkspace(path)
        if (!check.ok) return check
        const created = ensureSkeleton(check.path)
        prepare(check.path, config.get(check.path), true)
        pending.delete(check.path)
        await refreshRecall()
        return { ok: true, created, workspace: check.path }
      }, true),

    setConnectors: (value) => {
      if (value === null || typeof value !== 'object') throw Error('请选择连接器')
      return mutation(record => {
        const normalized = normalizeConnectors(value)
        if (record.evidence && projects.status(record.workspace).running) throw Error('请先停止证据复盘再切换连接器')
        // A historical call carries the server name, not its environment. Once
        // unbound, it must never be relabelled as evidence in a different slot.
        const now = Date.now()
        const revoked = Object.fromEntries(Object.entries(record.revoked ?? {}).filter(([, at]) => now - at < 7 * 86400000))
        for (const [slot, name] of Object.entries(record.connectors ?? {})) {
          if (normalized[slot] !== name) revoked[createHash('sha256').update(name).digest('hex')] = now
        }
        config.save({ connectors: normalized, revoked })
        return { ok: true, connectors: normalized, message: '已保存，新会话立即采用。点击「更新 AGENTS.md」同步文档。' }
      })
    },

    removeRepo: url =>
      mutation(record => {
        sync.idle(record.workspace)
        const repos = record.repos.filter((repo) => repo.url !== url)
        config.save({ repos, ...(!repos.length ? { autoSync: false, lastSync: null, lastSyncDay: '' } : {}) })
        return { ok: true, message: '已移除关联，本地代码保留' }
      }),

    updateAgentsMd: () =>
      mutation(async record => ({ ok: true, outcome: await writeAgentsMd(record, signal) })),

    getIndex: (_, record) => {
      requireProject(record)
      return { ok: true, text: projectFacts(record).map(f => [f.title, f.scope].filter(Boolean).join(' · ')).join('\n') }
    },
    getAgentsMd: (_, record) => getAgentsMd(record.workspace),

    setDaily: (args) => {
      const enabled = typeof args === 'boolean' ? args : args?.enabled
      if (typeof enabled !== 'boolean') throw Error('无效的每日设置')
      return mutation(record => {
        checkSettings(record, args)
        config.save({ daily: enabled })
        return { ok: true }
      })
    },

    newAnalysis: input => mutation(record => startTask(ctx, root, record, 'analysis', input, bind, signal)),

    newIteration: input => mutation(record => startTask(ctx, root, record, 'iteration', input, bind, signal)),

    continueTask: args => mutation(record => continueTask(ctx, root, record, args, bind, signal)),
    linkSession: args => mutation(async record => {
      const result = await linkSession(ctx, root, record, args, signal)
      await bind.refreshKnowledge()
      return result
    }),
    models: () => models(ctx.get?.('llm')),
    saveReviewSettings: args => mutation(async record => {
      checkSettings(record, args)
      const review = await validateSettings(ctx.get?.('llm'), args)
      signal.throwIfAborted()
      if (projects.status(record.workspace).running) throw Error('复盘正在执行，请先停止或等待完成')
      // Only the explicit scope notice in model setup can broaden an old grant.
      const expand = !!review.model && args.allowEvidence === true && (!record.evidence || record.taskOnly)
      if (review.model && args.allowEvidence !== true &&
        (review.provider !== record.review?.provider || review.model !== record.review?.model)) {
        throw Error('复盘模型已更改，请确认资料发送范围')
      }
      const reviewArchives = args.reviewArchives ?? (record.reviewArchives === true)
      if (reviewArchives && (record.taskOnly || !record.evidence || !review.model)) throw Error('请先授权项目会话并选择模型，再开启归档复盘')
      config.save({ review, reviewArchives, ...(expand ? { evidence: true, taskOnly: false, evidenceRevision: randomUUID() } : {}) })
      if (expand) await refreshRecall()
      return { ok: true, settings: review, message: '已保存复盘设置' }
    }),
    backfill: args => mutation(record => {
      sync.idle(requireProject(record))
      if (args?.confirm !== true || !args.expectedSettings) throw Error('请确认历史回补范围及模型额度')
      checkSettings(record, args)
      return projects.start(record, { backfill: true })
    }),
    confirmClue: args => mutation(record => projects.decide(record, args?.id, 'confirm')),
    ignoreClue: args => mutation(record => projects.decide(record, args?.id, 'ignore')),
    reviewNow: args => mutation(record => {
      sync.idle(record.workspace)
      checkSettings(record, args)
      if (args?.factId !== undefined || args?.full) throw Error('复盘方式已更新，请刷新后再试')
      requireProject(record)
      return projects.start(record)
    }),
    reviewStatus: (_, record) => projects.status(record.workspace),
    cancelReview: (_, record) => ({ ok: true, ...projects.cancel(record.workspace) }),
  }

  function workspaceReady(record) {
    return !!record?.workspace && validateWorkspace(record.workspace).path === record.workspace
  }

  // 始终返回 Promise：同步抛错会让调用方无法用 Promise 语义捕获。
  async function invoke(payload) {
    const method = payload?.method
    const args = payload?.args
    const workspace = payload?.workspace
    if (typeof method !== 'string' || !Object.hasOwn(operations, method)) throw Error('未知操作')
    // snapshot 不改变状态，始终允许；其它操作要求页面携带当前工作空间，避免过期页面误改。
    signal.throwIfAborted()
    const record = config.get()
    if (method !== 'snapshot' && workspace !== (record?.workspace ?? '')) {
      throw Error('工作空间已切换，请刷新后再试')
    }
    const exempt = ['snapshot', 'setWorkspace', 'chooseDirectory'].includes(method)
    if (!exempt && !workspaceReady(record)) throw Error('请先选择可用的工作空间')
    if (!exempt && !['reviewStatus','cancelReview','syncStatus','stopSync','models','getIndex','getAgentsMd'].includes(method)) {
      config.assertWritable()
      ensureSkeleton(record.workspace)
    }
    return operations[method](args, record)
  }

  async function tick(now = Date.now()) {
    await changes(async () => {
      if (signal.aborted) return
      if (prepareRegistered()) await refreshRecall()
      await sync.tick(now)
      if (!signal.aborted) projects.tick(now, sync.busy)
    })
  }

  return {
    invoke,
    tick,
    async close() {
      lifetime.abort()
      // Drain in-flight writes, but an unresponsive third-party service must not hold DSH open.
      let timer
      try {
        await Promise.race([
          Promise.allSettled([sync.drain(), projects.drain(), changes(() => {})]),
          new Promise(resolve => { timer = setTimeout(resolve, 1500) }),
        ])
      } finally { clearTimeout(timer) }
    },
  }
}

export function route(invoke) {
  return {
    kind: 'exact',
    auth: 'required',
    path: '/opc-workbench/api',
    async handler(req, res, peer) {
      function send(status, body) {
        if (res.headersSent || res.writableEnded) return
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(body))
      }
      try {
        if (peer?.principal?.kind !== 'owner') return send(403, { ok: false, message: '仅限本机所有者' })
        if (req.method !== 'POST') return send(405, { ok: false, message: '仅支持 POST' })
        const type = String(req.headers['content-type'] ?? '')
        if (!/^application\/json(?:;|$)/iu.test(type)) return send(415, { ok: false, message: '仅支持 JSON' })
        const parts = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 131072) return send(413, { ok: false, message: '请求内容过长' })
          parts.push(chunk)
        }
        let payload
        try {
          payload = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')
        } catch {
          return send(400, { ok: false, message: '请求体不是合法 JSON' })
        }
        send(200, { ok: true, result: await invoke(payload) })
      } catch (error) {
        send(400, { ok: false, message: String(error?.message ?? error) })
      }
    },
  }
}

export function apply(ctx) {
  return install(ctx, defaultRoot)
}

export function install(ctx, root) {
  const provider = createSkillProvider(fileURLToPath(new URL('./skills', import.meta.url)))
  ctx.skills.registerProvider(() => provider)
  const workbench = createWorkbench(ctx, root)
  ctx.effect(() => {
    const timer = setInterval(() => {
      workbench.tick().catch((error) => ctx.logger?.warn?.(`OPC 每日整理失败：${error.message}`))
    }, 60000)
    timer.unref?.()
    return async () => {
      clearInterval(timer)
      await workbench.close()
    }
  })
  ctx.effect(() => ctx.webServer.register(route(workbench.invoke)))
  return workbench
}
