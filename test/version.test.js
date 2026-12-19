import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, readdirSync, mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { createWorkbench } from '../index.js'
import { openConfig } from '../src/config.js'
import { ensureSkeleton } from '../src/workspace.js'
import { formats, workspaceFormat } from '../src/schema.js'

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

test('启动时自动转换已登记项目，保留任务原件和绑定范围，不修改当前项目', async t => {
  const cwd = temporary('automatic'), root = temporary('profile'), other = temporary('second')
  const config = openConfig(root)
  config.save({daily:false}, cwd); config.save({daily:true}, other)
  ensureSkeleton(cwd)
  const file = join(cwd, '.workbench/iterations/original.md')
  writeFileSync(file, '独立的历史资料')
  fixture(t, root)
  assert.equal(openConfig(root).get().workspace, other)
  assert.equal(openConfig(root).get(cwd).taskOnly, true)
  assert.equal(openConfig(root).get(cwd).daily, false)
  assert.equal(workspaceFormat(cwd), 3)
  assert.equal(readFileSync(file, 'utf8'), '独立的历史资料')
  assert.deepEqual(ensureSkeleton(cwd), [])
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
  await assert.rejects(host.invoke({ method:'reviewNow', workspace:cwd }), /不兼容/)
  await host.tick(Date.now())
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

test('未来的知识运行账本不重置、不覆盖、不静默继续', async t => {
  const cwd = temporary('future-runtime'), root = temporary('future-profile')
  const host = fixture(t, root)
  await host.invoke({ method: 'setWorkspace', workspace: '', args: cwd })
  const file = join(cwd, '.workbench/knowledge/runtime.json')
  const raw = JSON.stringify({ version: 900, calls: 19 })
  writeFileSync(file, raw)
  const snap = await host.invoke({ method: 'snapshot' })
  assert.equal(snap.v2.migration.ready, false)
  await assert.rejects(host.invoke({ method: 'reviewNow', workspace: cwd }))
  assert.equal(readFileSync(file, 'utf8'), raw)
})
