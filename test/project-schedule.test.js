import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { temporary } from './temp.js'
import { ensureSkeleton } from '../src/workspace.js'
import { openConfig } from '../src/config.js'
import { ensureKnowledge } from '../src/migration.js'
import { projectReviews, archiveKnowledge, rebuildRevision, runtimeInfo } from '../src/project-reviews.js'

const atTwo = Date.parse('2032-12-15T18:00:00Z'), day = 86400000
const review = { provider: 'local', model: 'sample', limit: 2 }
const settings = { daily: true, knowledgeV2: true, review }
function workspace() {
  const path = temporary('scheduled')
  ensureSkeleton(path); ensureKnowledge(path)
  return path
}
function fixture(cwd = workspace(), patch = {}) {
  const root = temporary('profile'), config = openConfig(root)
  config.save({ ...settings, ...patch }, cwd)
  const stats = { scans: 0, calls: 0, items: [{ sessionId: 'known', cwd, updatedAt: 1 }] }
  const llm = { async *stream() {
    stats.calls++
    await stats.request?.()
    yield { type: 'text-delta', text: stats.response ?? '{"changes":[]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  const ctx = { get: () => llm, sessionController: {
    list() { stats.scans++; return { items: stats.items } },
    events() { return { records: [{ event: { type: 'user/message', seq: 1, time: 1, data: {
      source: { kind: 'user' }, content: [{ type: 'text', text: '以后先给结论。' }] } } }], cursor: 1 } },
  } }
  const make = (db = config) => projectReviews(ctx, db, new AbortController().signal, root)
  return { cwd, config, root, stats, make, jobs: make(), runtime: () => runtimeInfo(config.get(cwd)) }
}

test('北京时间 02:00 到点一次，进程重启不重复，多日离线只补当天，无变化不刷历史', async () => {
  const f = fixture()
  f.jobs.tick(atTwo - 1); assert.equal(f.stats.scans, 0)
  f.jobs.tick(atTwo); await f.jobs.drain()
  assert.equal(f.stats.calls, 1); assert.equal(f.runtime().runs[0].automatic, true)
  const scans = f.stats.scans
  const restarted = f.make(openConfig(f.root))
  for (const now of [atTwo + 1, atTwo + 21 * 3600000, atTwo + 5 * day - 1]) restarted.tick(now)
  await restarted.drain(); assert.equal(f.stats.scans, scans)
  restarted.tick(atTwo + 5 * day + 6 * 3600000); await restarted.drain()
  assert.equal(f.stats.scans, scans + 1); assert.equal(f.runtime().runs.length, 1)
  assert.equal(f.runtime().lastAutoDay, '2032-12-21'); assert.equal(f.runtime().lastRun.result, 'unchanged')
})

test('失败当日不自动重试，允许手动续跑，共享额度；额度耗尽不扫描或新增记录', async () => {
  const f = fixture()
  f.stats.response = 'broken'
  f.jobs.tick(atTwo); await f.jobs.drain()
  assert.equal(f.runtime().runs[0].result, 'failed')
  f.stats.response = undefined
  f.jobs.tick(atTwo + 1000); await f.jobs.drain()
  assert.equal(f.stats.calls, 1)
  f.jobs.start(f.config.get()); await f.jobs.drain()
  assert.equal(f.runtime().runs[0].automatic, false); assert.equal(f.stats.calls, 2)
  const scans = f.stats.scans
  assert.equal(f.jobs.start(f.config.get()).running, false)
  f.jobs.tick(atTwo + day); await f.jobs.drain()
  assert.equal(f.stats.scans, scans); assert.equal(f.runtime().runs.length, 2)
  assert.equal(f.runtime().lastAutoDay, '2032-12-17')
})

test('无模型和无材料仍完成当日标记，释放项目锁，禁用日程不妨碍手动', async () => {
  const f = fixture(undefined, { review: undefined })
  f.stats.items = []
  f.jobs.tick(atTwo); await f.jobs.drain()
  assert.equal(f.runtime().lastRun.local, true); assert.equal(f.runtime().runs.length, 0)
  f.config.save({ review }); f.jobs.tick(atTwo + 1)
  assert.equal(f.stats.scans, 1)
  f.jobs.tick(atTwo + day); await f.jobs.drain()
  assert.equal(f.runtime().lastRun.local, false); assert.equal(f.runtime().runs.length, 0)
  f.config.save({ daily: false }); f.jobs.tick(atTwo + 2 * day)
  assert.equal(f.stats.scans, 2)
  f.jobs.start(f.config.get()); await f.jobs.drain(); assert.equal(f.stats.scans, 3)
  assert.equal(f.stats.calls, 0)
})

test('多个项目轮转，等待代码同步，不切换当前项目，旧日期视为已执行', async () => {
  const f = fixture(), other = workspace(), previous = workspace()
  f.config.save(settings, other); f.config.save({ ...settings, lastDay: '2032-12-16' }, previous)
  f.stats.items.push({ sessionId: 'other', cwd: other, updatedAt: 1 })
  f.jobs.tick(atTwo, cwd => cwd === f.cwd); await f.jobs.drain()
  assert.equal(runtimeInfo(f.config.get(other)).calls, 1); assert.equal(f.runtime().calls, 0)
  f.jobs.tick(atTwo); await f.jobs.drain(); f.jobs.tick(atTwo + 1); await f.jobs.drain()
  assert.equal(f.config.get().workspace, previous); assert.equal(f.stats.calls, 2)
  assert.equal(runtimeInfo(f.config.get(previous)).lastRun, undefined)
})

test('项目跨实例排他，手动、自动、重建共用锁，同日其他 profile 读取共享标记', async () => {
  const f = fixture(), g = fixture(f.cwd)
  const started = Promise.withResolvers(), hold = Promise.withResolvers()
  f.stats.request = () => { started.resolve(); return hold.promise }
  f.jobs.tick(atTwo); await started.promise
  assert.equal(f.jobs.status(f.cwd).calls, 1)
  assert.throws(() => f.jobs.start(f.config.get()), /正在执行/)
  assert.throws(() => g.jobs.start(g.config.get()), /正在执行/)
  assert.throws(() => archiveKnowledge(g.config.get(), rebuildRevision(g.config.get()), g.root), /正在执行/)
  g.jobs.tick(atTwo); assert.equal(g.stats.scans, 0)
  hold.resolve(); await f.jobs.drain()
  g.jobs.tick(atTwo + 1); await g.jobs.drain()
  assert.equal(g.stats.scans, 0); assert.equal(g.config.get().lastDay, '2032-12-16')
  assert.equal(g.runtime().calls, 1)
  assert.equal(g.jobs.start(g.config.get()).running, true); await g.jobs.drain()
  assert.equal(g.stats.scans, 1)
})

test('已死亡进程的项目锁可回收，无法识别的外来锁不碰', async () => {
  const f = fixture(), lock = join(f.cwd, '.workbench/knowledge-review.lock')
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  assert.equal(child.status, 0)
  mkdirSync(lock); writeFileSync(join(lock, `${child.pid}.${randomUUID()}`), '')
  f.jobs.start(f.config.get()); await f.jobs.drain()
  assert.equal(f.stats.calls, 1); assert.equal(existsSync(lock), false)
  mkdirSync(lock); writeFileSync(join(lock, 'unknown'), 'keep')
  assert.throws(() => f.jobs.start(f.config.get()), /锁/)
  assert.deepEqual(readdirSync(lock), ['unknown'])
})

test('外部进程改配置后不继续发请求或接受结果，已计费调用仍保留', async () => {
  const f = fixture()
  f.stats.items.push({ sessionId: 'other', cwd: f.cwd, updatedAt: 1 })
  f.stats.request = () => openConfig(f.root).save({ review: {} })
  f.stats.response = JSON.stringify({ changes: [{ op: 'add', key: 'answer', category: 'preference', title: '偏好',
    text: '以后先给结论。', evidence: ['r1'] }] })
  f.jobs.start(f.config.get()); await f.jobs.drain()
  assert.equal(f.stats.calls, 1); assert.equal(f.runtime().calls, 1)
  assert.equal(f.runtime().pending, 2); assert.equal(f.runtime().runs[0].added, 0)
  assert.match(f.jobs.status(f.cwd).error, /其他进程/)
})
