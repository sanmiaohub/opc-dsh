import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { createWorkbench } from '../index.js'
import { openConfig } from '../src/config.js'
import { ensureSkeleton } from '../src/workspace.js'
import { formats, workspaceFormat } from '../src/schema.js'
import { history, saveReview } from '../src/memory.js'
import { knowledgeJob } from '../src/jobs.js'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const store = dir => join(dir, 'config.json')
const marker = cwd => join(cwd, '.workbench/schema.json')
const write = (path, data) => writeFileSync(path, JSON.stringify(data))
function fixture(t, root) {
  const host = createWorkbench({ on() {}, effect() {}, agents: { list: () => [] } }, root)
  t.after(() => host.close())
  return host
}

test('Host 清单、界面快照与更新日志共用版本，不需要先配置项目', async t => {
  const root = temporary('version'), host = fixture(t, root)
  const { plugin, schema } = await host.invoke({ method: 'snapshot' })
  assert.equal(plugin.version, manifest.version)
  assert.equal(plugin.dshRange, manifest.engines.dsh)
  assert.equal(plugin.releases[0].version, manifest.version)
  assert.ok(plugin.releases[0].items.length)
  assert.equal(schema.config, null)
  assert.deepEqual(readdirSync(root), [])
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(!client.includes(manifest.version))
  for (const text of ['snap.plugin.version', '关于插件', '更新日志', 'review.pluginVersion']) assert.ok(client.includes(text))
})

test('旧版多空间首次保存前逐字节备份，重新打开不重复迁移', () => {
  const root = temporary('legacy'), path = store(root)
  const old = JSON.stringify({ active: '/a', other: 1, spaces: {
    '/a': { workspace: '/a', repos: [], connectors: ['llxfd_mysql_prod'], review: { limit: 8 } },
    '/b': { workspace: '/b', daily: false, repos: [], connectors: {} },
  } }, null, 4) + '\n'
  writeFileSync(path, old)
  const first = openConfig(root)
  assert.equal(first.format(), 0)
  assert.equal(readFileSync(path, 'utf8'), old)
  assert.equal(readdirSync(root).length, 1)
  first.save({ daily: true })
  assert.equal(first.format(), formats.config)
  assert.equal(json(path).other, 1)
  assert.equal(json(path).schemaVersion, formats.config)
  assert.equal(first.get().review.limit, 8)
  assert.equal(first.get().connectors['prod.db'], 'llxfd_mysql_prod')
  const reopened = openConfig(root)
  assert.equal(reopened.get('/b').daily, false)
  reopened.save({ daily: false })
  const copies = readdirSync(root).filter(p => p.endsWith('.bak'))
  assert.equal(copies.length, 1)
  assert.equal(readFileSync(join(root, copies[0]), 'utf8'), old)
})

test('旧版单空间升级保留项目及配置；运行中外部升级不能被写回覆盖', () => {
  const root = temporary('single'), path = store(root)
  write(path, { workspace: '/legacy', daily: false, repos: [], connectors: [] })
  const config = openConfig(root)
  config.save({ lastDay: '2026-01-01' })
  assert.equal(json(path).spaces['/legacy'].daily, false)
  const future = { schemaVersion: 99, spaces: {} }
  write(path, future)
  assert.throws(() => config.save({}), /其他进程/)
  assert.deepEqual(json(path), future)
})

test('未知配置格式不走损坏重置路径，也不在目标项目创建文件', async t => {
  const root = temporary('future'), cwd = temporary('untouched')
  for (const value of [99, null, '1', 0]) {
    const raw = { schemaVersion: value, spaces: {}, data: 'keep' }
    write(store(root), raw)
    const host = fixture(t, root)
    assert.match((await host.invoke({ method: 'snapshot' })).warning, /不兼容/)
    await assert.rejects(host.invoke({ method: 'setWorkspace', workspace: '', args: cwd }), /不兼容/)
    assert.deepEqual(readdirSync(cwd), [])
    assert.deepEqual(readdirSync(root), ['config.json'])
    assert.deepEqual(json(store(root)), raw)
  }
})

test('工作空间仅在初始化时补登记，保留旧归档，重复执行无改动', async t => {
  const root = temporary('old'), cwd = temporary('archive')
  mkdirSync(join(cwd, '.workbench/iterations'), { recursive: true })
  const doc = join(cwd, '.workbench/iterations/notes.md')
  writeFileSync(doc, '原有归档')
  openConfig(root).save({}, cwd)
  const host = fixture(t, root)
  assert.equal((await host.invoke({ method: 'snapshot' })).schema.workspace, 0)
  assert.ok(!existsSync(marker(cwd)))
  ensureSkeleton(cwd)
  assert.equal(workspaceFormat(cwd), formats.workspace)
  assert.deepEqual(ensureSkeleton(cwd), [])
  assert.equal(readFileSync(doc, 'utf8'), '原有归档')
})

test('未知工作空间拒绝页面、后台、任务工具和复盘写入，但允许切换到兼容项目', async t => {
  const root = temporary('host'), cwd = temporary('future-project'), other = temporary('other')
  mkdirSync(join(cwd, '.workbench'))
  const future = { generator: 'opc-workbench', schemaVersion: 999 }
  write(marker(cwd), future)
  openConfig(root).save({ daily: true }, cwd)
  const host = fixture(t, root)
  const snap = await host.invoke({ method: 'snapshot' })
  assert.equal(snap.configured, false)
  assert.match(snap.warning, /不兼容/)
  await assert.rejects(host.invoke({ method: 'consolidateNow', workspace: cwd }), /不兼容/)
  await assert.rejects(host.tick(Date.UTC(2026, 3, 1, 5)), /不兼容/)
  await assert.rejects(knowledgeJob(cwd, 'evolve'), /不兼容/)
  assert.throws(() => saveReview(cwd, { summary: 'test', changes: [] }), /不兼容/)
  assert.deepEqual(readdirSync(join(cwd, '.workbench')), ['schema.json'])
  assert.deepEqual(json(marker(cwd)), future)
  assert.ok((await host.invoke({ method: 'setWorkspace', workspace: cwd, args: other })).ok)
})

test('工作空间标记损坏或指向外部文件时不补写', () => {
  const cwd = temporary('invalid'), target = temporary('link')
  for (const dir of [cwd, target]) mkdirSync(join(dir, '.workbench'))
  writeFileSync(marker(cwd), '{')
  symlinkSync(marker(cwd), marker(target))
  assert.throws(() => ensureSkeleton(cwd), /损坏/)
  assert.throws(() => ensureSkeleton(target), /无效/)
  assert.equal(readFileSync(marker(cwd), 'utf8'), '{')
})

test('复盘编号、生成版本和账本格式独立；不伪造历史版本，不覆盖未来账本', () => {
  const cwd = temporary('report')
  ensureSkeleton(cwd)
  const file = join(cwd, '.workbench/evolution/memory.json')
  const old = saveReview(cwd, { summary: 'old', changes: [] })
  delete old.pluginVersion
  write(file, { version: formats.reviews, reviews: [old] })
  const current = saveReview(cwd, { summary: 'new', changes: [] })
  assert.notEqual(old.id, current.id)
  assert.equal(current.pluginVersion, manifest.version)
  assert.deepEqual(history(cwd)[1], old)
  const future = { version: 99, reviews: [] }
  write(file, future)
  assert.throws(() => saveReview(cwd, { summary: 'oops', changes: [] }), /不兼容/)
  assert.deepEqual(json(file), future)
})
