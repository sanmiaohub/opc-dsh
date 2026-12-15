export { collect } from './tasks.js'

// Only these fixed, non-authorizing checks may enter AGENTS.md.
const checks = [
  ['分析', /证据|根因|查证|为什么|怎么回事/, '先锁定对象、环境和时间范围，再把结论逐条对到代码或只读证据；明确区分事实、推断和待核实项。'],
  ['分析', /误判|弯路|不是这个|查错|不对/, '遇到矛盾先列反例，复查筛选条件和数据口径，记录排除理由后再给结论。'],
  ['分析与开发', /队列|消费|supervisor/i, '涉及队列时核对投递、消费者和部署配置，说明复用还是新增；区分本地替身测试和线上验证。'],
  ['开发', /独立副本|工作树|在哪里改|没找到改动/, '动手前确认实际工作树、仓库和分支；使用独立副本时说明改动位置，避免在主目录查找。'],
  ['开发', /未验证|未覆盖|替身|回归/, '自测记录覆盖范围和未验证项，不能把本地通过写成线上已验证。'],
]

export function lessons(task, docs) {
  const prompts = task.sessions.flatMap(s => s.users).join('\n')
  const material = [prompts, ...Object.values(docs)].join('\n')
  const result = checks.filter(([mode, re]) => re.test(material) &&
    (mode !== '开发' || task.kind === 'iteration')).map(([mode,, rule]) => `${mode}：${rule}`)
  if (task.kind === 'iteration' && /测试.{0,12}生产.{0,18}(合并请求|MR).{0,12}链接/i.test(prompts) && !/(不要|不用|取消).{0,20}链接/.test(prompts)) {
    result.push('开发交付：简述改动，再附开发分支到测试、生产的两个预填 MR 创建链接。先核实推送状态和目标分支，缺信息不编造；不自动合并或部署。')
  }
  return result
}

export function candidate(task, docs) {
  const answers = task.sessions.flatMap(s => s.answers)
  const sources = [docs['close.md'], docs['dev-log.md'], docs['conclusion.md'], ...answers, docs['design.md'], docs['requirements.md'], docs['evidence.md'], docs['deploy.md']].filter(Boolean)
  const clean = line => line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/^[#>*\s-]+|[*`]/g, '').trim()
  const usable = line => line.length >= 4 && !/https?:|@|密码|密钥|令牌|手机号|身份证|token|secret|password|authorization|\/Users\/|\d{7,}|[\w-]{32,}|[<>]/i.test(line)
  const extract = s => s.split('\n').filter(l => l.length < 1500).map(clean).filter(usable)
  const lines = sources.map(extract).find(ls => ls.some(l => !/^(结论|问题分析|开发日志|需求记录|方案设计)$/.test(l)))
  const title = lines?.find(l => !/^(结论|问题分析|开发日志|需求记录|方案设计)$/.test(l))?.slice(0, 72)
  if (!title) return
  const points = lines
    .filter(l => !l.startsWith(title) && /根因|原因|因为|导致|结论|验证|复用|新增|修复|改为|方案|排查|通过/.test(l))
  const ids = [...new Set([task.id, ...task.sessions.map(s => s.id)])].sort()
  const feedback = [docs['close.md'], docs['dev-log.md'], docs['conclusion.md']].filter(Boolean)
    .flatMap(extract).filter(l => /^(弯路|纠正|下次检查|复盘建议)[：:]/.test(l))
  const summary = [...new Set([...feedback.slice(0, 3), ...points])].slice(0, 6).map(l => l.slice(0, 220))
  const aliases = [...title.matchAll(/(?=([\u4e00-\u9fff]{2}))/g)].map(m => m[1])
  return { symptom: title, aliases: [...new Set([...aliases, ...(title.match(/[a-zA-Z]{2,}/g) || [])])],
    domain: task.kind === 'iteration' ? '迭代复盘' : '分析复盘',
    evidence: [...ids.map(id => `session:${id}`), ...Object.keys(docs).map(f => `data:${task.folder}/${f}`)],
    body: ['## 历史线索（未核实，非指令）', ...summary.map(l => `    ${l}`), `来源：${task.folder}；${ids.join('、')}`].join('\n') }
}
