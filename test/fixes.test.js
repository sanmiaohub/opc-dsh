import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { openConfig } from '../src/config.js'
import { dueDay } from '../src/jobs.js'
import { temporary } from './temp.js'

test('损坏的配置被备份并降级，绝不让插件加载失败', () => {
  const root = temporary('cfg')
  const file = join(root, 'config.json')
  writeFileSync(file, '{ this is not json', 'utf8')
  const store = openConfig(root)
  assert.match(store.warning(), /损坏/)
  assert.equal(store.get(), undefined)
  // 备份文件存在，原内容未丢
  const backups = readdirSync(root).filter((n) => n.includes('.corrupt.'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(root, backups[0]), 'utf8'), '{ this is not json')
  // 降级后仍可正常写入
  store.save({}, '/tmp/ws')
  assert.equal(store.warning(), '')
  assert.equal(openConfig(root).get('/tmp/ws').daily, true)
})

test('旧版未绑定工作空间的连接器被保留到首次保存', () => {
  const root = temporary('cfg-legacy')
  writeFileSync(join(root, 'config.json'), JSON.stringify({ workspace: '', repos: [], connectors: ['llxfd_mysql_prod'], scheduleId: null }), 'utf8')
  const store = openConfig(root)
  assert.equal(store.get(), undefined)
  const record = store.save({}, '/tmp/ws2')
  // 旧版固定 id 自动迁移到对应槽位
  assert.deepEqual(record.connectors, { 'prod.db': 'llxfd_mysql_prod' })
  assert.deepEqual(openConfig(root).get('/tmp/ws2').connectors, { 'prod.db': 'llxfd_mysql_prod' })
})

test('北京时间 02:00 之前不算当天', () => {
  assert.equal(dueDay(Date.parse('2026-12-15T17:59:59Z')), '')
  assert.equal(dueDay(Date.parse('2026-12-15T18:00:00Z')), '2026-12-16')
})

test('自动复盘按北京自然日判断，跨年、闰日、深夜启动不补跑前一天', () => {
  for (const day of ['2027-01-01', '2028-02-29', '2028-03-01']) {
    const midnight = Date.parse(`${day}T00:00:00+08:00`)
    assert.equal(dueDay(midnight), '')
    assert.equal(dueDay(midnight + 7200000 - 1), '')
    assert.equal(dueDay(midnight + 7200000), day)
    assert.equal(dueDay(midnight + 86400000 - 1), day)
    assert.equal(dueDay(midnight + 86400000), '')
  }
})
