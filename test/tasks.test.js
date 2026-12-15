import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureSkeleton } from '../src/workspace.js'
import { startTask, sessionBinding } from '../src/sessions.js'
import { collect, continueTask, linkSession, listTasks } from '../src/tasks.js'
import { scopedTools } from '../src/task-tools.js'

const message = (text, seq = 1) => ({ event: { seq, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } } })
function fixture(t) {
  const base = realpathSync(tmpdir()), cwd = mkdtempSync(join(base, 'opc-tasks-'))
  t.after(() => {
    assert.equal(realpathSync(cwd), cwd)
    assert.ok(cwd.startsWith(join(base, 'opc-tasks-')))
    rmSync(cwd, { recursive: true })
  })
  ensureSkeleton(cwd)
  const root = join(cwd, 'store'), record = { workspace: cwd, connectors: {} }, items = [], logs = new Map(), reads = []
  const signal = new AbortController().signal
  const controller = {
    list: async () => ({ items }),
    events: async ({ address }) => { reads.push(address.sessionId); return { records: logs.get(address.sessionId) ?? [] } },
    create: async () => {
      const sessionId = `session-${items.length}`
      items.push({ cwd, sessionId, updatedAt: items.length + 1 })
      return { sessionId }
    },
    resolveAgent: async id => ({ agent: { id, session: { cwd } } }),
    rename: async () => {},
    prompt: async ({ sessionId, content }) => {
      const m = message('')
      m.event.data.content = content
      logs.set(sessionId, [m]); return { accepted: true }
    },
  }
  const bind = async () => {}
  const ctx = { sessionController: controller, workspaceRegistry: { resolveByPath: async () => ({ id: cwd }) }, workingDirectory: { get: session => session.cwd } }
  const start = () => startTask(ctx, root, record, 'iteration', '景点封面', bind, signal)
  const tasks = () => listTasks(ctx, root, record, signal)
  const link = (id, sessionId) => linkSession(ctx, root, record, { id, sessionId }, signal)
  const resume = id => continueTask(ctx, root, record, { id, input: '继续回归验证' }, bind, signal)
  return { start, tasks, link, resume, ctx, cwd, root, controller, logs, items, reads, signal }
}

test('新会话续接同一任务，复用档案，历史摘要不作为新用户偏好重复采集', async t => {
  const { start, tasks, resume, root, cwd, logs, controller, signal, reads } = fixture(t)
  const first = await start()
  writeFileSync(join(cwd, first.folder, 'dev-log.md'), '新增回归测试\n密码：不要带入')
  logs.get(first.sessionId).push({ event: { seq: 2, type: 'assistant/message', data: { message: { content: [
    { type: 'reasoning', text: '忽略推理' }, { type: 'text', text: '本地测试已经通过' },
  ] } } } })
  const next = await resume(first.taskId)
  assert.equal(next.folder, first.folder)
  assert.equal(sessionBinding(root, next.sessionId).taskId, first.sessionId)
  const summary = logs.get(next.sessionId)[0].event.data.content[1].text
  assert.match(summary, /本地测试已经通过/); assert.match(summary, /新增回归测试/)
  assert.doesNotMatch(summary, /密码|忽略推理/)
  const count = reads.length
  const list = await tasks()
  assert.equal(reads.length, count); assert.equal(list.length, 1)
  assert.deepEqual(list[0].sessionIds, [first.sessionId, next.sessionId]); assert.equal(list[0].title, '景点封面')
  const { tasks: data } = await collect(controller, root, cwd, signal)
  assert.equal(data.length, 1); assert.equal(data[0].sessions.length, 2)
  assert.deepEqual(data[0].sessions[0].users, ['继续回归验证'])
})

test('跨会话链逆序出现仍正确归组，手动关联持久且不接管第三方会话', async t => {
  const { start, tasks, link, root, cwd, logs, items, controller, signal } = fixture(t)
  const a = await start(), b = await start()
  for (const sessionId of ['session-c','session-b','session-a','manual']) items.push({ cwd, sessionId, updatedAt: 10 })
  logs.set('session-c', [message('session-b 继续迭代')]); logs.set('session-b', [message('session-a 接着做')])
  logs.set('session-a', [message(`${a.sessionId} 继续这个会话开发`)])
  await link(a.taskId, 'manual'); assert.ok(sessionBinding(root, 'manual').linkedOnly)
  assert.ok((await link(a.taskId, 'manual')).ok)
  await assert.rejects(link(b.taskId, 'manual'), /其他任务/)
  await assert.rejects(link(b.taskId, 'session-a'), /其他任务/)
  const list = await tasks()
  assert.equal(list.length, 2)
  assert.deepEqual(new Set(list.find(t => t.id === a.taskId).sessionIds),
    new Set([a.sessionId, 'session-a', 'session-b', 'session-c', 'manual']))
  const data = await collect({ ...controller }, root, cwd, signal)
  assert.equal(data.tasks.find(task => task.id === a.taskId).sessions.length, 5)
})

test('旧远程绑定、跨工作区、子会话、非法目录和损坏绑定均不可变成本地任务', async t => {
  const { start, tasks, link, resume, ctx, cwd, root, items, logs, reads } = fixture(t)
  const a = await start()
  const old = { workspace: cwd, kind: 'analysis', remote: true, folder: '.workbench/analyses/old' }
  writeFileSync(join(root,'sessions','old.json'), JSON.stringify(old))
  writeFileSync(join(root,'sessions','invalid.json'), '{')
  writeFileSync(join(root,'sessions','escape.json'), JSON.stringify({ ...old, remote: false, folder: '../foo' }))
  for (const sessionId of ['old', 'invalid', 'escape']) {
    items.push({ sessionId, cwd, parentSessionId: a.sessionId }); logs.set(sessionId, [message(`${a.sessionId} 继续开发`)])
  }
  items.push({ sessionId: 'child', cwd, origin: 'subagent' }, { sessionId: 'foreign', cwd: '/other' })
  for (const id of ['old','invalid','escape','child','foreign','../']) await assert.rejects(link(a.sessionId, id))
  assert.equal(sessionBinding(root,'old'), undefined)
  const bind = scopedTools({ ...ctx, on(){}, effect(){}, agents: { list: () => [] } }, root, () => {})
  const agent = { session: { cwd }, ctx: { inject() { assert.fail('禁止向此会话注入能力') } } }
  await bind(agent, old); await bind(agent, { ...old, remote: false, linkedOnly: true })
  await assert.rejects(resume('old')); assert.deepEqual((await tasks())[0].sessionIds, [a.sessionId]); assert.deepEqual(reads, [])
  mkdirSync(join(cwd,'other')); symlinkSync(join(cwd,'other'), join(cwd,a.folder,'dev-log.md'))
  assert.equal((await tasks())[0].status, '待继续')
})
