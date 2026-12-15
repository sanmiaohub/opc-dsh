import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createWorkbench } from '../index.js'
import {
  CONNECTOR_SLOTS,
  CONNECTOR_GROUPS,
  normalizeConnectors,
  selectedEntries,
  selectedNames,
  rulesText,
  snapshotText,
} from '../src/connectors.js'
import { rulesText as rawRules } from '../src/connectors.js'

test('槽位定义：只有生产和测试，各3项（含日志），共6个独立标签', () => {
  assert.equal(CONNECTOR_SLOTS.length, 6)
  assert.deepEqual(
    CONNECTOR_SLOTS.map((s) => s.key),
    ['prod.db', 'prod.redis', 'prod.log', 'test.db', 'test.redis', 'test.log'],
  )
  assert.deepEqual(
    CONNECTOR_GROUPS.map((g) => [g.label, g.slots.length]),
    [['生产', 3], ['测试', 3]],
  )
  assert.equal(CONNECTOR_GROUPS.some((g) => g.key === 'local'), false)
  assert.equal(CONNECTOR_SLOTS.some((s) => s.group === 'local'), false)
  const labels = CONNECTOR_SLOTS.map((s) => s.label)
  assert.equal(new Set(labels).size, 6)
})

test('normalizeConnectors 校验槽位与连接器名', () => {
  assert.deepEqual(normalizeConnectors('not object'), {})
  assert.deepEqual(normalizeConnectors(['unknown_id']), {})
  // 旧版固定 id 映射
  assert.deepEqual(normalizeConnectors(['llxdf_elasticsearch']), { 'prod.log': 'llxdf_elasticsearch' })
  // 任意已配置名称都允许，不要求名字里带 mysql/redis
  assert.deepEqual(
    normalizeConnectors({ 'prod.db': 'company_prod_pg', 'prod.log': 'opensearch-main', 'test.db': 'qa_db_01' }),
    { 'prod.db': 'company_prod_pg', 'prod.log': 'opensearch-main', 'test.db': 'qa_db_01' },
  )
  // 旧版本地 id 不再映射；非法槽位、非法名称、空值被忽略
  assert.deepEqual(normalizeConnectors(['local_mysql']), {})
  assert.deepEqual(
    normalizeConnectors({ 'bogus.slot': 'x', 'prod.db': '', 'prod.redis': '../evil', 'local.db': 'local_mysql', 'test.log': '  ' }),
    {},
  )
})

test('规则文本只包含实际选中的连接器，不出现未选或写死的名字', () => {
  const picked = { 'prod.db': 'company_prod_pg', 'test.redis': 'qa_redis_02' }
  const text = rulesText(picked)
  assert.match(text, /生产数据库：company_prod_pg/)
  assert.match(text, /测试缓存：qa_redis_02/)
  assert.doesNotMatch(text, /MySQL|Redis|elasticsearch|llxfd|local_redis/u)
  assert.doesNotMatch(text, /生产日志/u)
  assert.match(text, /只读/u)
  // 全部为空时明确提示未启用
  assert.match(rulesText({}), /未启用任何数据连接器/u)
  assert.match(rulesText([]), /未启用任何数据连接器/u)
  // 测试日志可以单独选择，不影响生产环境规则
  const testLog = rulesText({ 'test.log': 'qa_es' })
  assert.match(testLog, /测试日志：qa_es/)
  assert.doesNotMatch(testLog, /生产连接器/u)
  assert.doesNotMatch(testLog, /本地/u)
})

test('快照与已选项列表按固定顺序、去重', () => {
  const picked = { 'prod.log': 'es1', 'prod.db': 'pg1', 'test.db': 'pg1', 'test.log': 'es2' }
  assert.deepEqual(selectedEntries(picked).map((e) => `${e.label}:${e.name}`), [
    '生产数据库:pg1',
    '生产日志:es1',
    '测试数据库:pg1',
    '测试日志:es2',
  ])
  assert.deepEqual(selectedNames(picked), ['pg1', 'es1', 'es2'])
  assert.equal(snapshotText(picked).split('\n').length, 4)
  assert.equal(snapshotText({}), '未启用')
})

function fixture(t, available) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'opc-conn-')))
  const root = join(tmp, 'store')
  const ws = join(tmp, 'ws')
  mkdirSync(ws)
  const agents = new Map()
  const ctx = {
    on() {}, effect() {}, agents: { list: () => [] },
    get(name) {
      if (name === 'mcpManager') return { list: () => available.map((n) => ({ name: n, status: { state: 'connected' } })) }
      return undefined
    },
    workspaceRegistry: { async resolveByPath(p) { return { id: p } } },
    workingDirectory: { get: (s) => s.cwd },
    sessionController: {
      async create({ workspaceId }) {
        const id = randomUUID()
        const agent = { id, session: { cwd: workspaceId }, sections: [], tools: new Map(), ctx: { inject: (_, fn) => ({ dispose: fn({ tools: { register: (d) => agent.tools.set(d.name, d) }, systemPrompt: { section: (s) => agent.sections.push(s) } }) }) } }
        agents.set(id, agent)
        return { sessionId: id }
      },
      async resolveAgent(id) { return { agent: agents.get(id) } },
      async rename() {},
      async prompt({ sessionId, content }) { agents.get(sessionId).prompt = content[0].text; return { accepted: true } },
    },
  }
  const host = createWorkbench(ctx, root)
  t.after(async () => { await host.close(); assert.equal(realpathSync(tmp), tmp); rmSync(tmp, { recursive: true }) })
  const call = (method, args, workspace = '') => host.invoke({ method, args, workspace })
  return { call, ws, agents }
}

test('snapshot 返回本机已配置连接器名称列表（动态，不写死）', async (t) => {
  const { call, ws } = fixture(t, ['company_prod_pg', 'opensearch-main', 'local_mysql', 'custom_redis'])
  await call('setWorkspace', ws)
  const snap = await call('snapshot')
  assert.deepEqual(snap.availableConnectors.map((c) => c.name), [
    'company_prod_pg', 'custom_redis', 'local_mysql', 'opensearch-main',
  ])
  assert.deepEqual(snap.connectorGroups.map((g) => g.slots.length), [3, 3])
  assert.deepEqual(snap.connectorGroups.map((g) => g.key), ['prod', 'test'])
  assert.deepEqual(snap.connectors, {})
})

test('选择任意槽位后保存、注入规则与 AGENTS.md 都使用实际名称', async (t) => {
  const { call, ws, agents } = fixture(t, ['company_prod_pg', 'opensearch-main', 'custom_redis'])
  await call('setWorkspace', ws)
  const saved = await call('setConnectors', { 'prod.db': 'company_prod_pg', 'prod.redis': 'custom_redis', 'prod.log': 'opensearch-main' }, ws)
  assert.equal(saved.ok, true)
  assert.deepEqual(saved.connectors, { 'prod.db': 'company_prod_pg', 'prod.redis': 'custom_redis', 'prod.log': 'opensearch-main' })
  assert.deepEqual((await call('snapshot')).connectors, saved.connectors)

  const task = await call('newAnalysis', '线上订单异常', ws)
  const text = agents.get(task.sessionId).sections[0].text
  assert.match(text, /生产数据库：company_prod_pg/)
  assert.match(text, /生产缓存：custom_redis/)
  assert.match(text, /生产日志：opensearch-main/)
  assert.doesNotMatch(text, /MySQL|Redis|elasticsearch/u)
})
