import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync } from 'node:fs'
import { temporary } from './temp.js'
import { join } from 'node:path'
import { collectSources } from '../src/sources.js'
import { saveBinding } from '../src/sessions.js'

const msg = (seq, text, kind = 'user') => ({ event: { seq, type: 'user/message',
  data: { source: { kind }, content: [{ type: 'text', text }] } } })

test('旧任务授权仅采集已绑定的原会话和续聊，不读取其他工作区、普通会话和无原任务的关联', async () => {
  const root = temporary('learn-private'), cwd = temporary('learn')
  const original = { kind: 'iteration', folder: '.workbench/iterations/task', workspace: cwd }
  saveBinding(root, 'task', original)
  saveBinding(root, 'linked', { ...original, taskId: 'task', linkedOnly: true })
  saveBinding(root, 'orphan', { ...original, folder: '.workbench/iterations/gone', taskId: 'gone', linkedOnly: true })
  const seen = []
  const result = await collectSources({
    list: () => ({ items: ['task', 'linked', 'ordinary', 'orphan'].map(sessionId => ({ sessionId, cwd }))
      .concat({ cwd: root, sessionId: 'outside' }) }),
    events: ({ address, beforeSeq }) => {
      seen.push(address.sessionId)
      if (address.sessionId === 'task') return { records: [msg(1, '景点封面开发')] }
      return beforeSeq === undefined ? { cursor: 10, hasMore: true, records: [msg(10, '测试和生产 MR 链接')] }
        : { cursor: 10, records: [msg(1, '继续'), msg(2, '系统提醒', 'system')] }
    },
  }, cwd, {}, undefined, { root, taskOnly: true })
  assert.deepEqual(seen, ['task', 'linked', 'linked'])
  assert.deepEqual(result.sources.flatMap(s => s.rows.map(r => r.text)), ['景点封面开发', '继续', '测试和生产 MR 链接'])
  assert.deepEqual(readdirSync(cwd), [])
})

test('归档独立读取，过滤敏感行，不读证据软链，不写入人工说明或建立旧索引', async () => {
  const cwd = temporary('learn-archive'), folder = join(cwd, '.workbench/analyses/task')
  const file = join(cwd, 'AGENTS.md'), before = '人工内容<!-- opc-workbench:learning:start -->'
  mkdirSync(folder, { recursive: true })
  writeFileSync(file, before)
  writeFileSync(join(folder, 'conclusion.md'), '# 支付状态异常\n根因需要核实，记录弯路\n密码：不可复制')
  symlinkSync(file, join(folder, 'evidence.md'))
  const result = await collectSources({ list: () => ({ items: [] }) }, cwd)
  assert.deepEqual(result.sources.flatMap(s => s.rows.map(r => r.text)), ['# 支付状态异常', '根因需要核实，记录弯路'])
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.deepEqual(readdirSync(join(cwd, '.workbench')), ['analyses'])
})

test('只有系统提醒的会话不生成提炼材料', async () => {
  const cwd = temporary('learn-empty')
  const result = await collectSources({ list: () => ({ items: [{ cwd, sessionId: 'task' }] }),
    events: () => ({ records: [msg(1, '测试和生产 MR 链接', 'system')] }) }, cwd)
  assert.deepEqual(result.sources, [])
  assert.equal(result.skipped, 1)
})
