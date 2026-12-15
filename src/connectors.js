/**
 * 连接器槽位与规则文本。
 *
 * 连接器的选择不是权限收窄，而是给 AI 增加「什么时候该用哪个连接器」的判断规则。
 * 页面上的可选项来自 DSH 已配置的 MCP 连接器（由 mcpManager 动态读取），不写死名称。
 * 只区分生产与测试两套环境，不提供本地环境。
 *
 * 数据形状：connectors 是「槽位键 → 连接器名」的映射，例如
 *   { "prod.db": "llxfd_mysql_prod", "prod.log": "llxdf_elasticsearch" }
 * 兼容旧版字符串数组：normalizeConnectors 会把已知旧 id 映射到对应槽位。
 */

/** 每个环境下的选择槽位。label 用于页面展示与规则文本。 */
export const CONNECTOR_SLOTS = [
  { key: 'prod.db', group: 'prod', label: '生产数据库' },
  { key: 'prod.redis', group: 'prod', label: '生产缓存' },
  { key: 'prod.log', group: 'prod', label: '生产日志' },
  { key: 'test.db', group: 'test', label: '测试数据库' },
  { key: 'test.redis', group: 'test', label: '测试缓存' },
  { key: 'test.log', group: 'test', label: '测试日志' },
]

const SLOT_BY_KEY = new Map(CONNECTOR_SLOTS.map((slot) => [slot.key, slot]))

/** 页面展示顺序：生产 → 测试。 */
export const CONNECTOR_GROUPS = [
  {
    key: 'prod',
    label: '生产',
    slots: CONNECTOR_SLOTS.filter((slot) => slot.group === 'prod'),
  },
  {
    key: 'test',
    label: '测试',
    slots: CONNECTOR_SLOTS.filter((slot) => slot.group === 'test'),
  },
]

/** 旧版固定 id 到默认槽位的映射，仅用于兼容已有配置。 */
const LEGACY_SLOT = {
  llxfd_mysql_prod: 'prod.db',
  local_redis_prod: 'prod.redis',
  llxdf_elasticsearch: 'prod.log',
  llxfd_mysql_test: 'test.db',
  local_redis_test: 'test.redis',
}

/** 合法连接器名（MCP server key）。 */
export const CONNECTOR_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u

/** 把字符串数组或映射统一归一化为「槽位键 → 连接器名」的纯对象。 */
export function normalizeConnectors(value) {
  const out = {}
  if (Array.isArray(value)) {
    for (const id of value) {
      if (typeof id !== 'string') continue
      const slot = LEGACY_SLOT[id]
      if (slot) out[slot] = id
    }
    return out
  }
  if (value === null || typeof value !== 'object') return out
  for (const [slotKey, rawName] of Object.entries(value)) {
    if (!SLOT_BY_KEY.has(slotKey)) continue
    if (typeof rawName !== 'string') continue
    const name = rawName.trim()
    if (CONNECTOR_NAME_RE.test(name)) out[slotKey] = name
  }
  return out
}

/** 已选择的槽位条目，按生产→测试、槽位固定顺序排列。 */
export function selectedEntries(selected) {
  const map = normalizeConnectors(selected)
  return CONNECTOR_SLOTS.filter((slot) => map[slot.key]).map((slot) => ({
    ...slot,
    name: map[slot.key],
  }))
}

/** 去重后的已选连接器名列表，供权限/只读边界判断使用。 */
export function selectedNames(selected) {
  return [...new Set(selectedEntries(selected).map((entry) => entry.name))]
}

/** 注入到新会话的数据源规则。只列实际已选项；不写死任何连接器名称。 */
export function rulesText(selected) {
  const picked = selectedEntries(selected)
  if (picked.length === 0) {
    return [
      '## 数据源约束（产研工作台）',
      '本项目未启用任何数据连接器。不要调用数据库、缓存或日志连接器，',
      '只依据仓库代码和用户提供的信息作答；需要查数据时请用户先在工作台选择连接器并新建会话。',
    ].join('\n')
  }
  const hasProd = picked.some((entry) => entry.group === 'prod')
  const hasTest = picked.some((entry) => entry.group === 'test')
  const hasLog = picked.some((entry) => entry.key.endsWith('.log'))
  const list = picked.map((entry) => `- ${entry.label}：${entry.name}`).join('\n')

  const rules = []
  if (hasProd) {
    rules.push('分析线上问题、核对生产数据时，应主动用生产连接器查证，不要只凭代码推断，也不要用测试连接器替代生产连接器。')
    rules.push('生产连接器只做只读查询与诊断：禁止写入、修改、删除、DDL、清缓存、改索引或配置。')
  }
  if (hasTest) {
    rules.push('测试连接器默认只读；仅当用户明确要求修改测试数据时才可写入，不得拿生产环境做验证。')
  }
  rules.push('先拿到实际返回再下结论；回答注明用了哪个连接器、哪个库表/索引或键、什么过滤条件。未实际调用不得说「已核实」。')
  if (hasLog) {
    rules.push('使用日志连接器前先核对环境、索引及时间范围，不能把生产日志与测试日志混用。')
  }
  rules.push('从数据或日志得到线索后，回到对应仓库代码核对逻辑。')
  rules.push('凭据、连接串、密钥不得写进回答或任何产物。')

  return [
    '## 数据源约束（产研工作台）',
    '',
    '本项目已选择的数据连接器如下。这是使用规则，不是权限清单：',
    list,
    '',
    ...rules.map((rule, index) => `${index + 1}. ${rule}`),
  ].join('\n')
}

/** AGENTS.md 里的连接器快照（只列实际已选项）。 */
export function snapshotText(selected) {
  const picked = selectedEntries(selected)
  if (picked.length === 0) return '未启用'
  return picked.map((entry) => `- ${entry.label}：\`${entry.name}\``).join('\n')
}

/** 兼容旧调用方的扁平视图（仅用于展示/规则生成，不再决定页面可选性）。 */
export const CONNECTORS = CONNECTOR_SLOTS.map((slot) => ({ id: slot.key, group: slot.group, label: slot.label, use: slot.label }))
