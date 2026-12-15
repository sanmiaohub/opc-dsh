/**
 * 极简 YAML frontmatter 解析。
 *
 * 只支持 SKILL.md 与案例文件实际用到的子集：
 *   key: value
 *   key: "quoted value"
 *   key: >      （折叠块，后续缩进行拼成一行）
 *   key:         （后续行列表，可写 - item 或 [a, b]）
 * 不引入外部依赖，避免插件在 profile 之外无法解析包。
 */
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u

function parseScalar(raw) {
  const value = raw.trim()
  if (value === '') return ''
  if (value === 'null' || value === '~') return null
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+(?:\.\d+)?$/u.test(value)) return Number(value)
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (inner === '') return []
    return inner.split(',').map((item) => parseScalar(item))
  }
  if (value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value) } catch { return value.slice(1, -1) }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'")
  return value
}

/** 拆分文件为 frontmatter 对象与正文。 */
export function splitFrontmatter(text) {
  const match = FRONTMATTER.exec(text)
  if (match === null) return { meta: {}, body: text.trim(), found: false }
  const block = match[1]
  const body = text.slice(match[0].length).trim()

  const meta = {}
  const lines = block.split(/\r?\n/u)
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    i += 1
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const at = line.indexOf(':')
    if (at === -1) continue
    const key = line.slice(0, at).trim()
    if (!/^[a-zA-Z][\w-]*$/u.test(key) || Object.hasOwn(Object.prototype, key)) continue
    const rest = line.slice(at + 1)

    if (rest.trim() === '>' || rest.trim() === '|') {
      const parts = []
      while (i < lines.length && /^\s+\S/u.test(lines[i])) {
        parts.push(lines[i].trim())
        i += 1
      }
      meta[key] = parts.join(rest.trim() === '|' ? '\n' : ' ')
      continue
    }

    if (rest.trim() === '') {
      const items = []
      while (i < lines.length && /^\s*-\s+/u.test(lines[i])) {
        items.push(parseScalar(lines[i].replace(/^\s*-\s+/u, '')))
        i += 1
      }
      if (items.length > 0) {
        meta[key] = items
        continue
      }
      meta[key] = ''
      continue
    }

    meta[key] = parseScalar(rest)
  }
  return { meta, body, found: true }
}

/** 序列化回 frontmatter 块（只用于写案例）。 */
export function toFrontmatter(meta) {
  const lines = []
  for (const [key, value] of Object.entries(meta)) {
    if (Array.isArray(value)) {
      if (value.length === 0) lines.push(`${key}: []`)
      else {
        lines.push(`${key}:`)
        for (const item of value) lines.push(`  - ${JSON.stringify(item)}`)
      }
    } else if (value === null || value === undefined) lines.push(`${key}: null`)
    else if (typeof value === 'number' || typeof value === 'boolean') lines.push(`${key}: ${value}`)
    else lines.push(`${key}: ${JSON.stringify(value)}`)
  }
  return lines.join('\n')
}
