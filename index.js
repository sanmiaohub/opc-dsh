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
import { scopedTools } from './src/task-tools.js'
import { dueDay, knowledgeJob } from './src/jobs.js'
import { listTasks, linkSession, continueTask } from './src/tasks.js'
import { history, reviewAction } from './src/memory.js'
import { library, feedback, knowledgeAction } from './src/library.js'
import { checkSettings, createReviews, models, settingsFor, validateSettings } from './src/reviews.js'
import { migrationStatus, migrateWorkspace, restoreWorkspace } from './src/migration.js'
import { enabled, projectReviews, runtimeInfo, importPreserved, rebuildRevision, archiveKnowledge } from './src/project-reviews.js'
import { registerRecall, recallStats } from './src/recall.js'
import { actionFact, factHistory, listFacts } from './src/facts.js'
import { currentEvidence } from './src/verification.js'

export const name = 'opc-workbench'
// Only expose editable/display fields. The evidence index stays on the Host.
function publicFact({ id, key, title, text, category, scope, status, version, updatedAt, aliases, alternative, userEdited, verification }) {
  const result = { id, key, title, text, category, scope, status, version, updatedAt, aliases, alternative, userEdited }
  if (verification) {
    const { at, basis, summary, proofs } = verification
    result.verification = { at, basis, summary, proofs: proofs.map(({ kind, label, scope, at }) => ({ kind, label, scope, at })) }
  }
  return result
}

function projectFacts(record) {
  return listFacts(record.workspace).map(f => {
    const view = publicFact(f)
    if (f.status === 'active' && !currentEvidence(record.workspace, f.verification, record)) {
      view.status = 'candidate'; view.stale = true
    }
    return view
  })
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
  // 两个独立队列：Git/配置变更与知识库写入互不阻塞；纯读取不进任何队列。
  const changes = createQueue()
  const writes = createQueue()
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
  const knowledgeWrite = fn => writes(() => { signal.throwIfAborted(); return fn() })
  const nextIncrement = new Map()
  const nextDaily = new Map()

  const withSignal = (other) => (other ? AbortSignal.any([signal, other]) : signal)

  /** 知识库读操作：不进写队列，避免被 Git 拉取或长任务拖住。 */
  const knowledgeRead = (cwd, action, args, other) => knowledgeJob(cwd, action, args, withSignal(other))
  /** 知识库写操作：与 Git 变更分属不同队列，但同类写入保持串行。 */
  const knowledgeMutation = (cwd, action, args, other) =>
    knowledgeWrite(() => {
      signal.throwIfAborted()
      return knowledgeJob(cwd, action, args, withSignal(other))
    })

  // 供任务会话工具调用：读用 readJob，写用 mutationJob。
  const bind = scopedTools(
    ctx,
    root,
    (cwd, action, args, other) =>
      ['distill', 'cite', 'evolve', 'recall'].includes(action)
        ? knowledgeMutation(cwd, action, args, other)
        : knowledgeRead(cwd, action, args, other),
  )

  const reviews = createReviews({ ctx, root, signal, write: knowledgeWrite,
    maintain: (cwd, stop) => knowledgeMutation(cwd, 'evolve', [], stop) })
  const projects = projectReviews(ctx, config, signal)
  const sync = productionSync(config, signal, cwd => projects.status(cwd).running || reviews.status(cwd).running,
    message => ctx.logger?.warn?.(message))
  const refreshRecall = registerRecall(ctx, cwd => !!cwd && !signal.aborted && enabled(config.get(cwd)), cwd => {
    const record = config.get(cwd)
    return { evidence: record?.evidence === true, connectors: record?.connectors, revoked: record?.revoked }
  })
  const scheduler = cwd => workspaceFormat(cwd) === 2 ? projects : reviews
  function requireProject(record) {
    if (!enabled(record)) throw Error('请先确认启用工作区知识或恢复未完成的迁移')
    return record.workspace
  }
  const legacyWrite = fn => guardedQueue(writes, record => {
    if (workspaceFormat(record.workspace) === 2) throw Error('旧知识操作已停用，请刷新')
    return fn(record.workspace)
  })
  const transition = (args, restore) => mutation(async record => {
    const cwd = record.workspace
    sync.idle(cwd)
    if (args?.confirm !== true) throw Error('请先确认知识迁移或恢复范围')
    checkSettings(record, args)
    const result = await knowledgeWrite(() => {
      config.assertWritable()
      if (reviews.status(cwd).running || projects.status(cwd).running) throw Error('复盘正在执行，请先取消或等待完成')
      if (!restore && enabled(record)) return { ok: true, message: '工作区知识已启用，无需重复迁移' }
      if (restore) refreshRecall.flush(cwd)
      const result = restore ? restoreWorkspace(cwd) : migrateWorkspace(cwd)
      if (!restore) importPreserved(cwd)
      config.save({ knowledgeV2: !restore, evidence: false, lastDay: '', lastDeepDay: '', lastEvolution: null, deepRetry: null })
      projects.wake(cwd)
      return result
    })
    await Promise.all([refreshRecall(), bind.refresh(cwd)])
    return result
  })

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
    let knowledge, v2
    if (available) {
      try {
        const migration = migrationStatus(workspace)
        v2 = { migration }
        if (workspaceSchema === 2) {
          if (migration.ready && record.knowledgeV2 !== true) Object.assign(migration, { ready: false, needsConsent: true })
          if (migration.ready) {
            v2.evidence = record.evidence === true
            v2.rebuildRevision = rebuildRevision(record)
            v2.facts = projectFacts(record)
            v2.runtime = runtimeInfo(record)
            v2.runtime.lastChangeAt = Math.max(v2.runtime.lastChangeAt, v2.facts[0]?.updatedAt ?? 0)
            v2.usage = recallStats(workspace)
          }
        } else knowledge = await knowledgeRead(workspace, 'stats', [], signal)
      } catch (error) {
        if (workspaceSchema === 2 && v2) Object.assign(v2.migration, { ready: false, warning: error.message })
        warning = warning || error.message
      }
    } else if (workspace) {
      warning = warning || '当前工作空间不可用，请检查目录或切换工作空间'
    }
    let tasks = [], items = [], reports = []
    if (available) {
      try { tasks = await listTasks(ctx, root, record, signal) } catch (error) { warning ||= error.message }
      if (workspaceSchema !== 2 && workspaceFormat(workspace) !== 2) {
        try { items = library(workspace) } catch (error) { warning ||= error.message }
        try { reports = history(workspace) } catch (error) { warning ||= error.message }
      }
    }
    // A batch may finish while querying the individual checkouts. Don't pair an
    // idle scheduler with a stale result or issue an unbounded chain of reads.
    const latest = config.get()
    if (latest?.workspace !== record?.workspace || latest?.repos !== record?.repos || latest?.autoSync !== record?.autoSync) {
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
      knowledge, v2,
      warning,
      agentsMd: available ? inspectAgentsMd(workspace) : {},
      daily: !!record?.daily,
      lastEvolution: record?.lastEvolution,
      tasks, library: items,
      evolution: { settings: settingsFor(record), job: (workspaceSchema === 2 ? projects : reviews).status(workspace), history: reports },
    }
  }

  async function consolidate(record, day) {
    const report = await knowledgeMutation(record.workspace, 'evolve', [], signal)
    signal.throwIfAborted()
    if (!report?.ok) return report
    const message =
      `整理 ${report.cases} 个案例，新增 ${report.created} 本手册，` +
      `生成或更新 ${report.promoted} 个技能，降级 ${report.demoted} 个技能。手册需核实并命中 ≥2 次，技能需手册引用 ≥3 次。`
    config.save({ lastEvolution: { at: Date.now(), message }, ...(day ? { lastDay: day } : {}) })
    return { ...report, message }
  }

  const operations = {
    snapshot: (args, record) => snapshot(args, record),

    pull: args => mutation(record => doPull(args, record)),
    setAutoSync: args => mutation(record => sync.configure(record, args)),
    syncRepos: args => mutation(record => sync.start(record, args)),
    syncStatus: (_, record) => sync.status(record),
    stopSync: (_, record) => sync.stop(record.workspace),

    consolidateNow: async () => {
      const started = await mutation(record => {
        sync.idle(record.workspace)
        if (workspaceFormat(record.workspace) !== 2) return consolidate(record)
        projects.start(record, { local: true })
        return { pendingScan: projects.wait(record.workspace), cwd: record.workspace }
      })
      if (!started?.pendingScan) return started
      const result = await started.pendingScan
      return { ok: !result.failed && !result.cancelled, ...result, message: result.message || projects.status(started.cwd).error || '已取消' }
    },
    migrateKnowledge: args => transition(args, false),
    restoreKnowledge: args => transition(args, true),
    rebuildKnowledge: args => mutation(async record => {
      const cwd = requireProject(record)
      sync.idle(cwd)
      if (args?.confirm !== true || !args.expectedSettings || typeof args.expectedDaily !== 'boolean' ||
          args.revision !== rebuildRevision(record)) throw Error('请刷新并重新确认清空重建范围')
      checkSettings(record, args)
      const idle = () => {
        if (projects.status(cwd).running || reviews.status(cwd).running) throw Error('复盘正在执行，请先取消或等待完成')
      }
      idle()
      const llm = ctx.get?.('llm'), settings = settingsFor(record)
      if (!settings.model || !llm?.stream) throw Error('请先选择可用的 DSH 复盘模型')
      if (runtimeInfo(record).calls >= settings.limit) throw Error('已达每日额度，未清空，请额度恢复后再试')
      await validateSettings(llm, settings)
      return knowledgeWrite(() => {
        config.assertWritable()
        idle()
        // Cordis wraps services on access; object identity is not stable.
        if (config.get() !== record || !ctx.get?.('llm')?.stream) throw Error('配置已变化，请刷新后重试')
        refreshRecall.flush(cwd)
        const result = archiveKnowledge(record, args.revision)
        // The new store has no cursors. Start exactly once, then let ordinary
        // incremental reviews resume interrupted or quota-limited batches.
        try {
          config.save({ lastEvolution: null, lastDeepDay: '', deepRetry: null })
          return { ...result, ...projects.start(config.get(), { deep: true }) }
        } catch {
          return { ...result, ok: true, running: false, message: '已备份并清空，但未能启动重建，请刷新后运行增量复盘' }
        }
      })
    }),
    setEvidence: args => mutation(record => {
      const cwd = requireProject(record)
      if (args?.enabled && (!args.expectedSettings || typeof args.expectedDaily !== 'boolean')) throw Error('请确认当前复盘模型和日程')
      checkSettings(record, args)
      if (typeof args?.enabled !== 'boolean') throw Error('请确认复盘证据范围')
      if (projects.status(cwd).running) throw Error('复盘正在执行，请先取消或等待完成')
      if (record.evidence !== args.enabled) config.save({ evidence: args.enabled, evidenceRevision: randomUUID(), deepRetry: null })
      projects.wake(cwd)
      return { ok: true, enabled: args.enabled }
    }),
    factAction: args => guardedQueue(writes, record => {
      if (args?.action === 'merge' && !Number.isSafeInteger(args.targetVersion)) throw Error('合并须核对目标版本')
      const { ok, fact } = actionFact(requireProject(record), args)
      return { ok, fact: publicFact(fact) }
    }),
    factHistory: (args, record) => factHistory(requireProject(record), args?.id).map(publicFact),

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
        const old = config.get()?.workspace
        if (old && old !== check.path) reviews.cancel(old)
        const existing = config.get(check.path)
        config.save({ daily: existing?.daily ?? true }, check.path)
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

    getIndex: (_, record) => workspaceFormat(record.workspace) === 2
      ? { ok: true, text: projectFacts({ ...record, workspace: requireProject(record) }).filter(f => !f.stale && ['candidate','active'].includes(f.status)).map(f => `${f.title} · ${f.scope} · ${f.status}`).join('\n') }
      : knowledgeRead(record.workspace, 'index', [], signal),
    getAgentsMd: (_, record) => getAgentsMd(record.workspace),

    setDaily: (args) => {
      const enabled = typeof args === 'boolean' ? args : args?.enabled
      if (typeof enabled !== 'boolean') throw Error('无效的每日设置')
      return mutation(record => {
        checkSettings(record, args)
        config.save({ daily: enabled, lastDay: dueDay(), deepRetry: null })
        return { ok: true }
      })
    },

    newAnalysis: input => mutation(record => startTask(ctx, root, record, 'analysis', input, bind, signal)),

    newIteration: input => mutation(record => startTask(ctx, root, record, 'iteration', input, bind, signal)),

    continueTask: args => mutation(record => continueTask(ctx, root, record, args, bind, signal)),
    linkSession: args => mutation(record => linkSession(ctx, root, record, args, signal)),
    models: () => models(ctx.get?.('llm')),
    saveReviewSettings: args => mutation(async record => {
      checkSettings(record, args)
      const review = await validateSettings(ctx.get?.('llm'), args)
      signal.throwIfAborted()
      scheduler(record.workspace).cancel(record.workspace)
      projects.wake(record.workspace)
      config.save({ review, deepRetry: null })
      return { ok: true, settings: review, message: '已保存复盘设置' }
    }),
    reviewNow: args => mutation(record => {
      sync.idle(record.workspace)
      checkSettings(record, args)
      if (workspaceFormat(record.workspace) === 2) {
        if (!settingsFor(record).model) throw Error('请先选择可用的 DSH 复盘模型')
        if (args?.factId !== undefined) {
          if (!record.evidence || !args.deep || args.full || typeof args.factId !== 'string' || !args.factId ||
              !Number.isSafeInteger(args.factVersion)) throw Error('请先启用证据复盘并核对知识版本')
          return projects.start(record, { deep: true, factId: args.factId, factVersion: args.factVersion })
        }
        if (args?.deep && record.deepRetry && !projects.status(record.workspace).running) config.save({ deepRetry: null })
        return projects.start(record, { deep: args?.deep === true, full: args?.full === true })
      }
      if (args?.deep && record.deepRetry && !reviews.status(record.workspace).running) config.save({ deepRetry: null })
      return reviews.start(record, args?.deep === true)
    }),
    reviewStatus: (_, record) => scheduler(record.workspace).status(record.workspace),
    cancelReview: (_, record) => {
      const status = scheduler(record.workspace).cancel(record.workspace)
      if (record.deepRetry) config.save({ deepRetry: null })
      return { ok: true, ...status }
    },
    reviewAction: args => legacyWrite(cwd => reviewAction(cwd, args)),
    knowledgeAction: args => legacyWrite(cwd => knowledgeAction(cwd, args)),
    feedback: args => legacyWrite(cwd => feedback(cwd, args)),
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
    if (!exempt && !['reviewStatus','cancelReview','syncStatus','stopSync','models','getIndex','getAgentsMd','factHistory','migrateKnowledge','restoreKnowledge'].includes(method)) {
      config.assertWritable()
      if (workspaceFormat(record.workspace) === 2 && !migrationStatus(record.workspace).ready) throw Error('请先恢复未完成的迁移')
      ensureSkeleton(record.workspace)
    }
    return operations[method](args, record)
  }

  async function tick(now = Date.now()) {
    await changes(() => sync.tick(now))
    projects.tick(now, sync.busy)
    const record = config.get()
    if (!record || signal.aborted || workspaceFormat(record.workspace) === 2) return
    const cwd = record.workspace, day = dueDay(now), settings = settingsFor(record)
    if (sync.busy(cwd) || reviews.status(cwd).running) return
    const daily = record.daily && day && day !== record.lastDay && now >= (nextDaily.get(cwd) ?? 0)
    const retry = record.daily && settings.model && day && record.deepRetry?.day === day && now >= record.deepRetry.at
    const incremental = settings.model && settings.incremental && now >= (nextIncrement.get(cwd) ?? 0)
    if (!daily && !retry && !incremental) return
    await mutation(async () => {
      if (config.get() !== record || !workspaceReady(record) || sync.busy(cwd) || reviews.status(cwd).running || workspaceFormat(cwd) === 2) return
      ensureSkeleton(cwd)
      if (daily) {
        nextDaily.set(cwd, now + 600000)
        const result = await consolidate(record, day)
        if (!result?.ok) throw Error(result?.message || '每日整理失败')
      }
      if (!settings.model || signal.aborted || reviews.status(cwd).running) return
      if (!daily && !retry) {
        nextIncrement.set(cwd, now + 900000)
        reviews.start(record, false, true)
        return
      }
      // Arm a retry only on an actual failure. Cancellation, unload and quota stops don't arm it.
      if (retry) config.save({ deepRetry: null })
      reviews.start(record, true, true)
      reviews.wait().then(({ failed, cancelled, limited }) => {
        const current = config.get()
        if (signal.aborted || cancelled || limited || current?.workspace !== cwd || current.review !== record.review ||
            !current.daily || current.lastDay !== day) return
        if (!failed) config.save({ lastDeepDay: day, deepRetry: null })
        else if (daily) config.save({ deepRetry: { day, at: now + 30 * 60000 } })
      }).catch(error => ctx.logger?.warn?.(`OPC 复盘状态未保存：${error.message}`))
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
          Promise.allSettled([sync.drain(), projects.drain(), reviews.wait(), changes(() => {}), writes(() => {})]),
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
  const provider = createSkillProvider(fileURLToPath(new URL('./skills', import.meta.url)))
  ctx.skills.registerProvider(() => provider)
  const workbench = createWorkbench(ctx)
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
