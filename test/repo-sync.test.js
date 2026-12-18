import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createWorkbench } from '../index.js'
import { openConfig } from '../src/config.js'
import { deriveDir, pullRepo } from '../src/git.js'
import { syncDay } from '../src/repo-sync.js'
import { ensureSkeleton } from '../src/workspace.js'
import { temporary } from './temp.js'

const slot = Date.parse('2032-12-15T17:30:00Z')
const git = (cwd, ...args) => execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.invalid',
  '-c','core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', timeout: 10000 }).trim()
function fixture(t) {
  const cwd = temporary('checkout'), root = temporary('profile'), source = temporary('upstream')
  const env = { GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' }
  for (const [name, value] of Object.entries(env)) {
    const old = process.env[name]
    process.env[name] = value
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old })
  }
  ensureSkeleton(cwd)
  function commit(text, path = source) {
    writeFileSync(join(path, 'version'), text)
    git(path, 'add', 'version'); git(path, 'commit', '-qm', text)
    return git(path, 'rev-parse', '--short', 'HEAD')
  }
  git(source, 'init', '-q', '-b', 'release/live')
  const initial = commit('one')
  async function link(name, clone = true) {
    const url = `git@example.invalid:org/${name}.git`, dir = deriveDir(url), prodBranch = 'release/live'
    git(source, 'config', '--global', '--add', `url.file://${source}.insteadOf`, url)
    if (clone) assert.equal((await pullRepo(url, prodBranch, dir, cwd)).ok, true)
    return { url, dir, prodBranch, testBranch: 'absent', lastCommit: initial, lastPullAt: 123 }
  }
  function boot() {
    const host = createWorkbench({ on() {}, effect() {}, agents: { list: () => [] }, sessionController: { list: async () => ({ items: [] }) } }, root)
    t.after(() => host.close())
    const call = (method, args, workspace = cwd) => host.invoke({ method, args, workspace })
    async function wait(method = 'syncStatus') {
      for (let i = 0; i < 500; i++) {
        const s = await call(method)
        if (!s.running) return s
        await delay(10)
      }
      assert.fail('后台任务未结束')
    }
    return { host, call, wait }
  }
  return { cwd, root, source, initial, commit, link, boot, read: () => openConfig(root).get(cwd) }
}

test('北京时间 01:30 起仅补当天，跨日不沿用昨天的任务', () => {
  assert.equal(syncDay(slot - 1), '')
  assert.equal(syncDay(slot), '2032-12-16')
  assert.equal(syncDay(slot + 22 * 3600000), '2032-12-16')
  assert.equal(syncDay(slot + 23 * 3600000), '')
})

test('按项目开启，退到后台也补跑；同日重复调度和重启不重复拉取，次日按原生产分支快进', async t => {
  const { cwd, root, initial, commit, link, boot, read } = fixture(t)
  const repo = await link('project'), other = temporary('other')
  const fetched = join(cwd, repo.dir, '.git', 'FETCH_HEAD')
  writeFileSync(fetched, 'previous fetch\n')
  openConfig(root).save({ daily: false, repos: [repo] }, cwd)
  const { host, call, wait } = boot(), first = await call('syncStatus')
  assert.equal(first.enabled, false)
  const next = commit('two')
  await host.tick(slot); assert.equal(read().lastSync, undefined)
  await call('setAutoSync', { enabled: true, revision: first.revision })
  await assert.rejects(call('syncRepos', first), /刷新/)
  await host.tick(slot - 1); assert.equal((await call('syncStatus')).running, false)
  await Promise.all([host.tick(slot), host.tick(slot + 60000)])
  assert.equal((await call('syncStatus')).running, true)
  await assert.rejects(call('removeRepo', repo.url), /同步/)
  await assert.rejects(call('reviewNow'), /同步/)
  await call('setWorkspace', other)
  await assert.rejects(call('syncStatus'), /切换/)
  await call('setDaily', false, other)
  await call('setWorkspace', cwd, other)
  const done = await wait()
  assert.equal(done.last.updated, 1); assert.equal(done.last.scheduled, true)
  assert.equal(read().repos[0].sync.previous, initial); assert.equal(read().repos[0].lastCommit, next)
  assert.equal(readFileSync(fetched, 'utf8'), 'previous fetch\n')
  assert.equal(read().daily, false)
  await host.close()
  const b = boot(), final = commit('three')
  await b.host.tick(slot + 3600000)
  assert.equal((await b.wait()).last.id, done.last.id)
  await b.call('setWorkspace', other)
  await b.host.tick(slot + 90000000)
  for (let i = 0; i < 500 && read().lastSync.id === done.last.id; i++) await delay(10)
  assert.equal(openConfig(root).get().workspace, other)
  assert.equal(read().repos[0].lastCommit, final)
  assert.equal(read().lastSyncDay, '2032-12-17')
  await b.call('setWorkspace', cwd, other)
  await b.call('setAutoSync', { enabled: false, revision: done.revision })
  const previousId = read().lastSync.id
  await b.host.tick(slot + 2 * 86400000); assert.equal((await b.wait()).last.id, previousId)
  assert.equal(read().lastSyncDay, '2032-12-17')
})

test('手动同步跳过缺失、脏仓、分叉、其他分支、错误来源；抓取失败不阻断后续仓库', async t => {
  const { cwd, root, initial, commit, link, boot, read } = fixture(t)
  const repos = []
  for (const name of ['missing','dirty','diverged','feature','origin','bad','good']) repos.push(await link(name, name !== 'missing'))
  const path = i => join(cwd, repos[i].dir)
  writeFileSync(join(path(1), 'new'), 'unsaved')
  const local = commit('local', path(2))
  git(path(3), 'switch', '-qc', 'dev')
  git(path(4), 'remote', 'set-url', 'origin', repos[3].url)
  git(path(5), 'switch', '-qc', 'missing') // local branch matches, only the remote ref is missing
  repos[5].prodBranch = 'missing'
  const remote = commit('remote')
  openConfig(root).save({ daily: false, repos }, cwd)
  const { call, wait } = boot(), args = await call('syncStatus')
  await assert.rejects(call('syncRepos', {}), /重新确认/)
  await call('syncRepos', args)
  await assert.rejects(call('syncRepos', args), /正在同步/)
  const { last } = await wait(), result = read().repos
  assert.equal(last.skipped, 5); assert.equal(last.failed, 1); assert.equal(last.updated, 1)
  assert.equal(last.scheduled, false); assert.equal(existsSync(path(0)), false)
  assert.equal(readFileSync(join(path(1), 'new'), 'utf8'), 'unsaved')
  assert.equal(git(path(2), 'rev-parse', '--short', 'HEAD'), local)
  assert.equal(git(path(3), 'branch', '--show-current'), 'dev')
  assert.match(result[4].lastError, /origin/); assert.match(result[5].lastError, /抓取失败/)
  for (const repo of result.slice(0, 6)) {
    assert.equal(repo.lastPullAt, 123); assert.equal(repo.lastCommit, initial)
  }
  assert.equal(result[6].lastCommit, remote); assert.equal(result[6].lastError, null)
  await call('syncRepos', args); assert.equal((await wait()).last.unchanged, 1)
  assert.equal(existsSync(join(cwd, 'AGENTS.md')), false)
})

test('停止只完成当前仓库，不重复补跑；V2 日程等同步结束后才扫描', async t => {
  const { cwd, root, link, boot, read } = fixture(t)
  const repos = [await link('one'), await link('two')]
  openConfig(root).save({ repos, autoSync: true, daily: true }, cwd)
  const { host, call, wait } = boot(), s = await call('snapshot')
  await call('migrateKnowledge', { confirm: true, expectedSettings: s.evolution.settings, expectedDaily: true })
  const now = slot + 3600000
  await host.tick(now)
  assert.equal((await call('stopSync')).stopping, true)
  assert.equal(read().lastDay, '')
  const first = await wait()
  assert.equal(first.last.stopped, 1); assert.equal(first.last.unchanged, 1)
  assert.equal(read().repos[1].sync, undefined)
  await host.tick(now + 60000); await wait('reviewStatus')
  assert.equal(read().lastDay, '2032-12-16'); assert.equal(read().lastSync.id, first.last.id)
  assert.equal((await call('snapshot')).v2.runtime.calls, 0)
})

test('忽略文件冲突、未完成操作和链接目录均不覆盖；移除最后一个仓库关闭自动同步', async t => {
  const { cwd, root, source, link, commit, boot, read, initial } = fixture(t)
  const a = await link('ignored'), b = await link('inflight'), c = await link('alias', false)
  const file = join(cwd, a.dir, 'local.txt')
  writeFileSync(join(cwd, a.dir, '.git', 'info', 'exclude'), 'local.txt\n')
  writeFileSync(file, 'local')
  writeFileSync(join(cwd, b.dir, '.git', 'BISECT_START'), 'release/live')
  symlinkSync(source, join(cwd, c.dir))
  writeFileSync(join(source, 'local.txt'), 'incoming'); git(source, 'add', 'local.txt'); commit('new')
  openConfig(root).save({ autoSync: true, daily: false, repos: [a, b, c] }, cwd)
  const { host, call, wait } = boot()
  await host.tick(slot); await wait()
  assert.equal(readFileSync(file, 'utf8'), 'local')
  assert.equal(git(join(cwd, a.dir), 'rev-parse', '--short', 'HEAD'), initial)
  const result = read().repos
  assert.match(result[1].lastError, /未完成/); assert.match(result[2].lastError, /独立/)
  for (const r of result) await call('removeRepo', r.url)
  assert.equal(read().autoSync, false); assert.equal(read().lastSync, null)
})

test('配置在批次中被外部修改时保留外部版本、报告异常并停止自动重试', async t => {
  const { cwd, root, link, boot, read } = fixture(t)
  openConfig(root).save({ repos: [await link('first'), await link('second')], autoSync: true, daily: false }, cwd)
  const { host, wait, call } = boot()
  await host.tick(slot)
  openConfig(root).save({ autoSync: false }, cwd)
  assert.match((await wait()).error, /未保存/)
  await host.tick(slot + 60000)
  assert.match((await call('syncStatus')).error, /未保存/)
  assert.equal(read().autoSync, false); assert.equal(read().lastSync, undefined)
})
