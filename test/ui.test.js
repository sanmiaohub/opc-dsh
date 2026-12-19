import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// Load only the transport/normalization code in a realm with no browser or React.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const client = runInNewContext(`${source}\nopcClient`, { AbortController })

test('UI transport posts a trimmed prompt with the saved workspace, not the draft', async () => {
  const sent = []
  const { call } = client(async (path, options) => {
    sent.push({ path, options })
    return Response.json({ ok: true, result: { ok: true, sessionId: 'wb-123' } })
  })
  const signal = new AbortController().signal
  const result = await call('newAnalysis', '订单状态异常', '/saved', signal)
  assert.equal(result.sessionId, 'wb-123')
  assert.equal(sent.length, 1)
  const [{ path, options }] = sent
  assert.equal(path, '/opc-workbench/api')
  assert.equal(options.method, 'POST')
  assert.equal(options.credentials, 'same-origin')
  assert.equal(options.signal, signal)
  assert.deepEqual(JSON.parse(options.body), { method: 'newAnalysis', args: '订单状态异常', workspace: '/saved' })
})

test('surfaces HTTP, action and non-JSON errors without repeating the call', async () => {
  let attempts = 0
  for (const [response, pattern] of [
    [Response.json({ ok: false, message: '拒绝' }, { status: 403 }), /拒绝/],
    [Response.json({ ok: true, result: { ok: false, message: '测试分支不存在' } }), /测试分支不存在/],
    [new Response('Not available', { status: 503 }), /503/],
  ]) {
    const { call } = client(async () => { attempts++; return response })
    await assert.rejects(call('pull', {}, '/saved'), pattern)
  }
  assert.equal(attempts, 3)
})

test('pull excludes stale snapshot fields', () => {
  const { repoArgs } = client()
  const args = repoArgs({ url: ' git@host:a/b.git ', prodBranch: 'main ', testBranch: ' stage ', dir: 'untrusted', lastCommit: 'xxxx' })
  assert.deepEqual({ ...args }, { url: 'git@host:a/b.git', prodBranch: 'main', testBranch: 'stage' })
})

test('workspace selection, index, daily switch, instructions and new sessions share one transport', async () => {
  const requests = []
  const { call, reviewArgs } = client(async (_path, options) => {
    const request = JSON.parse(options.body)
    requests.push(request)
    const result = {
      chooseDirectory: { path: '/new' }, getIndex: { text: '# INDEX' }, getAgentsMd: { text: '# Instructions' },
      newAnalysis: { sessionId: 'A' }, newIteration: { sessionId: 'I' },
    }[request.method] ?? { ok: true }
    return Response.json({ ok: true, result })
  })
  const { path } = await call('chooseDirectory', undefined, '/old')
  await call('setWorkspace', path, '/old')
  assert.equal((await call('getIndex', undefined, path)).text, '# INDEX')
  const settings = { provider: 'p', model: 'm', limit: 3, incremental: false, auto: false }
  await call('setDaily', reviewArgs({ evolution: { settings } }, 'setDaily', false), path)
  assert.equal((await call('getAgentsMd', undefined, path)).text, '# Instructions')
  await call('updateAgentsMd', undefined, path)
  const analysis = await call('newAnalysis', '如何排查？', path)
  const iteration = await call('newIteration', '增加查询条件', path)
  assert.deepEqual(requests[1], { method: 'setWorkspace', workspace: '/old', args: '/new' })
  assert.ok(requests.slice(2).every(request => request.workspace === '/new'))
  assert.deepEqual(requests[3].args, { enabled: false, expectedSettings: settings })
  assert.deepEqual(requests.slice(4, 6).map(request => request.method), ['getAgentsMd', 'updateAgentsMd'])
  assert.equal(requests[7].args, '增加查询条件')
  assert.notEqual(analysis.sessionId, iteration.sessionId)
})

test('工作台默认打开，保留宿主槽位、键盘切换与窄屏布局', () => {
  for (const label of ['工作台', '知识库', '复盘进化', '项目设置', '新任务', '最近任务', '最近复盘', '切换项目']) assert.ok(source.includes(label))
  assert.match(source, /\[tab, setTab\] = useState\('home'\)/)
  assert.match(source, /role: 'tablist'/)
  assert.match(source, /ArrowRight/)
  assert.match(source, /\.opc-dsh \.page-header \{position:static/)
  assert.match(source, /\.opc-dsh \.tabs \{display:flex;flex-wrap:wrap;justify-content:center/)
  assert.match(source, /\.opc-dsh \.settings \{display:grid;grid-template-columns:205px minmax\(0,1fr\)/)
  assert.match(source, /@container \(max-width:420px\)/)
  assert.match(source, /name: 'main', key: 'opc-workbench'/)
  assert.match(source, /name: 'sidebar.panellist', id: 'opc-workbench'/)
  assert.doesNotMatch(source, /dangerouslySetInnerHTML|@deepseek-ai\/dsh-client-/)
})

test('正式页面保留卡片布局、数据插画合法属性和设置目录样式', () => {
  const art = source.slice(source.indexOf('const storefront ='), source.indexOf('const glyphs ='))
  assert.doesNotMatch(art, /stopColor|strokeWidth|strokeLinecap|strokeLinejoin/)
  assert.match(source, /card record task-record/)
  assert.match(source, /card record review-record/)
  assert.match(source, /card record library-record/)
  assert.match(source, /h\('section', \{ className: 'card panel' \}/)
  assert.match(source, /\.setting-link\.current/)
  assert.match(source, /button:where\(:not\(:disabled\):hover\)/)
  assert.match(source, /\.opc-dsh \.panel>p:not\(\.bad\)/)
  assert.match(source, /\.opc-dsh \.notice-row \{position:sticky/)
  assert.match(source, /\.opc-dsh main>\.panel\+\.panel \{margin-top:/)
  assert.doesNotMatch(source, /section\(\{ className:/)
})

test('收起任务不依赖是否还有下一页，未配置工作空间时不跳转到隐藏的模型区块', () => {
  assert.match(source, /count > 6 && tasks.length > 6 && btn\(t\('收起任务'/)
  assert.match(source, /tasks.length > count && .*更多任务/)
  assert.match(source, /id !== 'model' \|\| snap.configured/)
  assert.match(source, /scrollToSection\(snap.configured \? 'model' : 'workspace'\)/)
})

test('知识编辑草稿在卡片外保存，切换工作空间前保护修改，项目重置时清空', () => {
  const card = source.slice(source.indexOf('function LibraryCard'), source.indexOf('function Library('))
  assert.match(card, /ui.edits.get\(id\)/)
  assert.match(card, /useState\(edit !== null\)/)
  assert.match(source, /edit.text !== edit.original\) && !window.confirm/)
  assert.match(source, /if \(reset \|\| next.workspace !== root\) \{\s*setEdits\(new Map\(\)\)/)
})

test('继续使用最后一个会话；关联候选不混入其他项目、子会话、空会话或已关联会话', () => {
  const { latest, candidates, related } = client()
  const task = { id: 'T', sessionIds: ['A', 'B'] }
  assert.equal(latest(task), 'B')
  assert.equal(latest({ id: 'T', sessionIds: [] }), undefined)
  const ids = ['A', 'B', 'empty', 'other', 'child', 'valid', 'absent']
  const byId = Object.fromEntries(ids.slice(0, -1).map(sessionId => [sessionId, { sessionId, cwd: '/x' }]))
  byId.empty.blank = true
  byId.other.cwd = '/y'
  byId.child.origin = 'subagent'
  assert.deepEqual(candidates({ ids, byId }, '/x', [task]), [byId.valid])
  const history = [{ taskIds: ['T'], changes: [] }, { changes: [{ taskId: 'T' }] }, { taskIds: ['X'] }]
  assert.deepEqual(related(history, 'T'), history.slice(0, 2))
  assert.match(source, /open\(latest\(task\)\)/)
  assert.match(source, /'continueTask', \{ id, input: input\.trim\(\) \}/)
  assert.match(source, /'linkSession', \{ id, sessionId: link\.trim\(\) \}/)
})

test('知识筛选叠加类型、状态和文本；检索包含证据、根因和仓库', () => {
  const { filterLibrary } = client()
  const a = { id: 'case:A', title: '重复提交', type: 'case', status: 'verified', body: '幂等', evidence: ['trace:XYZ'], repos: ['payments'], rootCause: '重试' }
  const b = { ...a, id: 'case:B', status: 'archived' }
  const c = { ...a, id: 'book:A', type: 'playbook' }
  for (const query of ['提交', '幂等', ' trace:xyz ', 'PAYMENTS', '重试']) {
    assert.deepEqual(filterLibrary([a, b, c], { query, type: 'case', status: 'verified' }), [a])
  }
  assert.equal(filterLibrary([a, b, c], { query: ' ' }).length, 3)
  assert.equal(filterLibrary([a, b, c], { query: 'unknown' }).length, 0)
  assert.match(source, /editable &&/)
  assert.match(source, /expectedBody: edit\.original/)
  assert.match(source, /'feedback', \{ id, action \}/)
})

test('草稿列表关联最新原文，失联草稿仍可复制但不能当作可编辑条目保存', () => {
  const { draftEntries } = client()
  const entries = [{ id: 'A', body: '新原文', editable: true }, { id: 'B' }]
  const edits = new Map([['C', { title: '旧标题', text: '未保存正文' }], ['A', { original: '旧原文' }]])
  const results = draftEntries(entries, edits)
  assert.equal(results.length, 2)
  assert.deepEqual({ ...results[0] }, { id: 'C', title: '旧标题', missing: true })
  assert.equal(results[1], entries[0])
  assert.equal(edits.get('C').text, '未保存正文')
})

test('复盘校验每日额度，保留服务商和模型配对；停用时同步关闭自动选项', () => {
  const { settingsArgs, reviewArgs } = client()
  const settings = { provider: 'a', model: 'same-name', limit: 20, incremental: true, auto: true }
  const snap = { daily: true, evolution: { settings } }
  for (const limit of ['', '0', '301', '1.1', 'abc']) assert.equal(settingsArgs({ ...settings, limit }), null)
  for (const limit of ['1', '100', '300']) assert.equal(settingsArgs({ ...settings, limit }).limit, Number(limit))
  assert.deepEqual({ ...settingsArgs({ ...settings, provider: '', model: '' }) }, { provider: '', model: '', limit: 20, incremental: false, auto: false })
  const next = { ...settings, provider: 'b' }
  assert.deepEqual({ ...reviewArgs(snap, 'saveReviewSettings', next) }, { ...next, expectedSettings: settings, expectedDaily: true })
  for (const deep of [true, false]) assert.deepEqual({ ...reviewArgs(snap, 'reviewNow', deep) }, { deep, expectedSettings: settings })
})

test('仓库同步只轮询只读状态，结果区分失败、跳过与未执行', async () => {
  const queue = [], seen = [], updates = []
  const { watchReview, syncSummary } = client(async (_path, options) => {
    seen.push(JSON.parse(options.body))
    return Response.json({ ok: true, result: { running: seen.length < 2 } })
  })
  const stop = watchReview('/saved', job => updates.push(job.running), assert.fail, {
    setTimeout(fn) { queue.push(fn) }, clearTimeout() {},
  }, 'syncStatus')
  await queue.shift()(); await queue.shift()(); stop()
  assert.deepEqual(updates, [true, false]); assert.equal(queue.length, 0)
  for (const request of seen) assert.deepEqual(request, { method: 'syncStatus', workspace: '/saved' })
  assert.equal(syncSummary({ scheduled: true, updated: 2, unchanged: 0, skipped: 1, failed: 3, stopped: 4 }, zh => zh),
    '自动同步 · 更新 2 · 已是最新 0 · 跳过 1 · 失败 3 · 未执行 4')
})

test('后台复盘串行轮询只读状态，完成或连续失败达到上限后停止，不重复启动', async () => {
  for (const fails of [false, true]) {
    const queue = [], seen = [], updates = [], errors = []
    const { watchReview } = client(async (_path, options) => {
      seen.push(JSON.parse(options.body))
      if (fails) throw Error('offline')
      return Response.json({ ok: true, result: { running: seen.length < 2 } })
    })
    const stop = watchReview('/saved', job => updates.push(job.running), error => errors.push(error.message), {
      setTimeout(fn) { queue.push(fn) }, clearTimeout() {},
    })
    const first = queue.shift()()
    assert.equal(queue.length, 0)
    await first
    for (let i = 0; i < (fails ? 3 : 1); i++) {
      assert.equal(queue.length, 1)
      await queue.shift()()
    }
    assert.equal(queue.length, 0)
    assert.deepEqual(updates, fails ? [] : [true, false])
    assert.deepEqual(errors, fails ? Array(4).fill('offline') : [])
    for (const request of seen) assert.deepEqual(request, { method: 'reviewStatus', workspace: '/saved' })
    stop()
  }
})

test('复盘状态短暂断线后恢复，成功后重置退避，只重试读取', async () => {
  const replies = [null, null, true, null, false]
  const methods = [], delays = [], updates = [], queue = []
  const { watchReview } = client(async (_path, options) => {
    methods.push(JSON.parse(options.body).method)
    const running = replies.shift()
    if (running === null) throw Error('offline')
    return Response.json({ ok: true, result: { running } })
  })
  const stop = watchReview('/saved', job => updates.push(job.running), () => {}, {
    setTimeout(fn, ms) { queue.push(fn); delays.push(ms) }, clearTimeout() {},
  })
  while (replies.length) await queue.shift()()
  assert.deepEqual(delays, [1200, 2000, 4000, 1800, 2000])
  assert.deepEqual(methods, Array(5).fill('reviewStatus'))
  assert.deepEqual(updates, [true, false])
  assert.equal(queue.length, 0)
  stop()
})

test('切换项目或卸载时中止轮询，不接收旧项目迟到的状态', async () => {
  let timer, signal, resolve
  const { watchReview } = client((_path, options) => {
    signal = options.signal
    return new Promise(done => { resolve = done })
  })
  const updates = []
  const stop = watchReview('/old', job => updates.push(job), e => updates.push(e), {
    setTimeout(fn) { timer = fn; return 7 }, clearTimeout(id) { assert.equal(id, 7) },
  })
  const read = timer()
  stop()
  assert.equal(signal.aborted, true)
  resolve(Response.json({ ok: true, result: { running: false } }))
  await read
  assert.deepEqual(updates, [])
})

test('连接器区块为每个槽位渲染下拉选择，右侧展示实际选中的连接器名', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /h\('select',/)
  assert.match(source, /group\.slots\.map\(slot =>/)
  assert.match(source, /slot\.label/)
  assert.match(source, /snap\.availableConnectors/)
  assert.match(source, /未选择/)
  // 不再使用写死的 toggle(item.label...)
  assert.doesNotMatch(source, /toggle\(item\.label/)
})

test('连接器模块不再把 MySQL/Redis/日志文案写死在选项里', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/connectors.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /label: 'MySQL'/)
  assert.doesNotMatch(source, /label: 'Redis'/)
  assert.doesNotMatch(source, /label: '日志'/)
})
