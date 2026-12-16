import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { ensureSkeleton } from '../src/workspace.js'
import { launchSession, saveBinding, sessionBinding, taskFolder } from '../src/sessions.js'
import { collect, linkSession, listTasks } from '../src/tasks.js'

const alpha = 'session-alpha', beta = 'session-beta'
const message = text => ({ event: { type: 'user/message', seq: 1, data: {
  source: { kind: 'user' }, content: [{ type: 'text', text }],
} } })

function fixture() {
  const cwd = temporary('integrity'), root = join(cwd, 'store'), record = { workspace: cwd }
  ensureSkeleton(cwd)
  const controller = new AbortController(), { signal } = controller
  const row = sessionId => ({ cwd, sessionId, updatedAt: 1 })
  const items = [row(alpha), row(beta)], reads = [], logs = new Map()
  for (const { sessionId } of items) saveBinding(root, sessionId, {
    workspace: cwd, kind: 'analysis', folder: taskFolder('analysis', sessionId),
  })
  const api = {
    list: async () => ({ items }),
    events: async ({ address: { sessionId } }) => {
      reads.push(sessionId)
      return { records: [message(logs.get(sessionId) ?? '其他事项')] }
    },
    create: async () => ({ sessionId: 'fresh' }),
    resolveAgent: async () => ({ agent: { session: { cwd } } }),
    rename: async () => {}, prompt: async () => ({ accepted: false }),
  }
  const ctx = { sessionController: api, workingDirectory: { get: s => s.cwd }, workspaceRegistry: { resolveByPath: async () => ({ id: cwd }) } }
  const list = () => listTasks(ctx, root, record, signal)
  const review = () => collect(api, root, cwd, signal)
  const link = sessionId => linkSession(ctx, root, record, { id: beta, sessionId }, signal)
  const launch = (bind = async () => {}, existing) => launchSession(ctx, root, record, 'analysis', '分析', bind, signal, existing)
  const dir = join(cwd, taskFolder('analysis', 'fresh')), file = join(root, 'sessions/fresh.json')
  return { cwd, root, api, row, items, logs, reads, controller, list, review, link, launch, dir, file }
}

test('已发现的首句关联滑至第 81 位后仍可见，快照不写绑定，复盘不丢失', async () => {
  const { row, items, logs, list, review, link, root, reads } = fixture()
  items.push(...Array.from({ length: 79 }, (_, i) => row(`free-${i}`)), row('continued'))
  logs.set('continued', `${alpha} 继续开发`)
  const owned = async () => (await list()).find(t => t.id === alpha).sessionIds
  assert.ok((await owned()).includes('continued'))
  items.splice(2, 0, row('newer'))
  items.at(-1).updatedAt++
  reads.length = 0
  assert.ok((await owned()).includes('continued'))
  assert.deepEqual(reads, ['newer'])
  assert.ok((await review()).tasks.find(t => t.id === alpha).sessions.some(s => s.id === 'continued'))
  await assert.rejects(link('continued'), /其他任务/)
  assert.deepEqual(readdirSync(join(root, 'sessions')).sort(), [alpha+'.json', beta+'.json'])
})

test('冷启动手动关联定向核验超出上限的引用链，拒绝未知、循环和不可读来源', async () => {
  const { row, items, logs, reads, link, root, api } = fixture()
  items.push(...Array.from({ length: 100 }, (_, i) => row(`free-${i}`)), row('session-mid'), row('continued'))
  logs.set('session-mid', `${alpha} 接着做`); logs.set('continued', 'session-mid 继续做')
  await assert.rejects(link('continued'), /其他任务/)
  assert.deepEqual(reads, ['continued', 'session-mid'])
  logs.set('free-95', 'session-missing 继续做'); await assert.rejects(link('free-95'), /归属/)
  items.push(row('session-loop')); logs.set('session-loop', 'session-loop 继续做')
  await assert.rejects(link('session-loop'), /归属/)
  assert.equal((await link('free-96')).ok, true)
  assert.equal(sessionBinding(root, 'free-96').linkedOnly, true)
  api.events = async () => { throw Error('offline') }
  await assert.rejects(link('free-99'), /历史不完整/)
  api.events = async () => ({ records: [], hasMore: true })
  await assert.rejects(link('free-97'), /历史不完整/)
  assert.equal(sessionBinding(root, 'free-99'), undefined)
})

test('会话列表请求失败直接报错；已关联记录不可见、分页不全或读取失败均标为部分材料', async () => {
  const { api, items, review } = fixture()
  items.pop()
  api.events = async () => { throw Error('offline') }
  const result = await review()
  assert.equal(result.skipped, 2)
  assert.ok(result.tasks.every(task => task.partial))
  api.events = async () => ({ records: [message('片段')], hasMore: true })
  assert.ok((await review()).tasks.find(t => t.id === alpha).partial)
  api.list = async () => { throw Error('无法获取列表') }
  await assert.rejects(review(), /无法获取列表/)
})

test('明确拒绝入队清理新绑定、空目录与工具，但不碰复用的旧资料', async () => {
  const { root, cwd, launch, list, dir, file } = fixture()
  let released = 0
  await assert.rejects(launch(async () => () => { released++ }), /未入队/)
  assert.equal(released, 1)
  assert.ok(!existsSync(dir) && !existsSync(file))
  assert.equal((await list()).length, 2)
  const archive = join(cwd, taskFolder('analysis', alpha))
  mkdirSync(archive)
  writeFileSync(join(archive, 'conclusion.md'), '旧资料')
  await assert.rejects(launch(undefined, { id: alpha }), /未入队/)
  assert.equal(readFileSync(join(archive, 'conclusion.md'), 'utf8'), '旧资料')
  assert.ok(sessionBinding(root, alpha)); assert.ok(!existsSync(file))
})

test('拒绝入队不删除已被修改的文件；未知投递结果不按拒绝清理', async () => {
  const { api, dir, file, launch } = fixture()
  api.prompt = async () => {
    writeFileSync(join(dir, 'note.md'), '人工资料'); writeFileSync(file, '修改过的记录')
    return { accepted: false }
  }
  await assert.rejects(launch(), /未入队/)
  assert.equal(readFileSync(file, 'utf8'), '修改过的记录')
  assert.equal(readFileSync(join(dir, 'note.md'), 'utf8'), '人工资料')
  const uncertain = fixture()
  uncertain.api.prompt = async () => { throw Error('响应中断') }
  await assert.rejects(uncertain.launch(), /响应中断/)
  assert.ok(existsSync(uncertain.dir) && existsSync(uncertain.file))
})

test('创建、命名、绑定及读取关联阶段中止后，迟到结果不再创建任务或写入关系', async () => {
  for (const phase of ['create', 'rename', 'bind', 'events']) {
    const { controller, api, launch, dir, file, row, items, link } = fixture()
    const stop = () => controller.abort()
    if (phase === 'bind') await assert.rejects(launch(async () => stop()), { name: 'AbortError' })
    else {
      const original = api[phase]
      api[phase] = async (...args) => { const value = await original(...args); stop(); return value }
      items.push(row('fresh'))
      await assert.rejects(phase === 'events' ? link('fresh') : launch(), { name: 'AbortError' })
    }
    assert.ok(!existsSync(dir) && !existsSync(file))
  }
})
