import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { authorizedSource, collectSources } from '../src/sources.js'
import { temporary } from './temp.js'

test('按来源统计归档与真实会话；旧格式、空内容分开，复扫不重复产出', async () => {
  const cwd = temporary('review-discovery'), dir = join(cwd, '.workbench/iterations/task')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'design.md'), '业务规则\nCookie：隐私值\nsession-hidden\n密码：' + '不外发'.repeat(800) + '\n实现方案')
  writeFileSync(join(dir, 'requirements.md'), '   ')
  writeFileSync(join(dir, 'deploy.md'), '-----BEGIN PRIVATE KEY-----\n不外发')
  writeFileSync(join(dir, 'dev-log.md'), 'token=不外发')
  const event = (seq, type, data) => ({ type: 'event', event: { type, seq, time: 10, data, surfaceOp: 'append' } })
  const records = [event(0, 'turn/start', { turn: 1 }),
    event(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '查询原因' }] }),
    event(2, 'assistant/message', { turn: 1, step: 1, message: { content: [
      { type: 'reasoning', text: '不外发' }, { type: 'text', text: '排障经验' }] } }),
    event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } })]
  const controller = {
    list: () => ({ items: [{ sessionId: 'old', cwd, formatStatus: 'migration-required' },
      { sessionId: 'empty', cwd }, { sessionId: 's', cwd }] }),
    events: ({ address }) => address.sessionId === 'empty' ? { records: [], cursor: 0 } : { records, cursor: 3 },
  }
  const collect = cursors => collectSources(controller, cwd, cursors, undefined, { archives: true })
  const { sources, total, archives, migrationRequired, skipped, empty, failed } = await collect()
  assert.deepEqual([total, archives, migrationRequired, skipped, empty, failed], [7, 4, 1, 5, 4, 0])
  assert.deepEqual(sources.flatMap(s => s.rows.map(row => row.text)), ['查询原因', '排障经验', '业务规则', '实现方案'])
  const next = await collect(Object.fromEntries(sources.map(s => [s.id, s.cursor])))
  assert.equal(next.unchanged, 2)
  assert.deepEqual(next.sources, [])
})

test('限定会话、仅任务授权及禁用归档时，不采集也不放行归档', async () => {
  const cwd = temporary('review-scopes'), dir = join(cwd, '.workbench/analyses/task')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'conclusion.md'), '未授权正文')
  const id = 'archive:analyses/task/conclusion.md'
  for (const options of [{ archives: true, taskOnly: true }, { archives: true, sessionIds: new Set(['s']) }, { archives: false }]) {
    assert.equal(authorizedSource(cwd, id, options), false)
    const result = await collectSources({ list: () => ({ items: [] }) }, cwd, {}, undefined, options)
    assert.equal(result.archives, 0)
    assert.deepEqual(result.sources, [])
  }
})
