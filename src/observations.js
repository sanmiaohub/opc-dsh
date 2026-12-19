import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { selectedEntries } from './connectors.js'
import { sensitive } from './engine.js'

const hash = value => createHash('sha256').update(value).digest('hex')
const natural = n => Number.isSafeInteger(n) && n >= 0
const positive = n => natural(n) && n > 0
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const identifier = name => typeof name === 'string' && /^[a-zA-Z_][a-zA-Z_0-9]{0,63}$/u.test(name) &&
  !sensitive.test(name) && !/credential|passwd|token|cookie|authorization|private_?key|access_?key/iu.test(name)
const tableName = name => typeof name === 'string' && name.split('.').length <= 2 && name.split('.').every(identifier)
const codeSuffix = /\.(?:[cm]?[jt]sx?|vue|go|java|kt|cs|rs|swift|php|py|rb|cpp|cc|c|h|dart)$/iu
const excluded = /config|settings|secret|credential|passwd|password|token|certificat|private|keyring|\.min\.|(?:^|\/)(?:env|keys?|auth|node_modules|vendor|dist|build)(?:[./_-]|$)/iu

// Both persisted proofs and tool arguments are untrusted. Never follow links,
// accept a non-regular file, or allocate according to an unbounded file read.
function codeFile(cwd, path) {
  if (typeof path !== 'string' || path.length > 140 || !codeSuffix.test(path) || excluded.test(path) || sensitive.test(path) ||
      !path.split('/').every(p => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(p))) return
  const file = resolve(cwd, path)
  if (relative(cwd, file).split(sep).join('/') !== path || realpathSync(file) !== file) return
  const s = lstatSync(file)
  if (!s.isFile() || s.nlink !== 1 || !s.size || s.size > 512 * 1024) return
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const same = t => t.isFile() && t.nlink === 1 && t.dev === s.dev && t.ino === s.ino && t.size === s.size && t.mtimeMs === s.mtimeMs
    if (!same(fstatSync(fd)) || realpathSync(file) !== file) return
    const bytes = Buffer.alloc(s.size)
    if (readSync(fd, bytes, 0, bytes.length, 0) !== s.size || !same(fstatSync(fd))) return
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (/\0|-----BEGIN|-----END/u.test(text)) return
    const lines = text.split(/\r?\n/u)
    // A line in a block comment, docstring or multi-line query can look
    // exactly like executable code. Mask uncertain ranges, even when the
    // requested window starts *after* the opener.
    let close
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]
      if (close) {
        lines[i] = ''
        if (raw.includes(close)) close = undefined
        continue
      }
      const marker = /\/\*|<!--|"""|'''|`/u.exec(raw)
      if (!marker) continue
      lines[i] = ''
      const end = marker[0] === '/*' ? '*/' : marker[0] === '<!--' ? '-->' : marker[0]
      if (!raw.includes(end, marker.index + marker[0].length)) close = end
    }
    return lines
  } finally { closeSync(fd) }
}

// Expose normalized control flow, not literal strings, comments, SQL, log
// arguments, credentials or an entire source listing. Hash the *unmasked*
// lines locally so even a change hidden by this projection invalidates it.
function project(line) {
  if (line.length > 240 || sensitive.test(line) || /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]|\/\*|\*\/|^\s*\*|\b(?:select|insert|delete|update|alter|drop|from|where|values|logger|log|console|print|printf|trace|cookie|authorization|dsn|connectionstring|apikey|credential)\b/iu.test(line)) return
  const out = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/gu, '…')
    .replace(/(?:\/\/|#).*$/u, '').trim().replace(/\s+/gu, ' ')
  if (!/[\p{L}_]/u.test(out) || !/[(){}=<>;:!]|\b(?:return|if|else|throw|break|continue)\b/u.test(out) || /["'`]|<!--|-->|^\s*--/u.test(out)) return
  return out
}

function codeHash(path, line, lines) {
  return hash(JSON.stringify([path, line, lines]))
}

function readCode(cwd, args, meta, at, answer, refresh) {
  if (typeof args.file_path !== 'string' || args.file_path.length > 1024 || args.file_path.split(/[\\/]/u).includes('..') ||
      !meta || resolve(cwd, args.file_path) !== meta.path || !positive(meta.offset) || (args.offset ?? 1) !== meta.offset ||
      (args.limit !== undefined && !positive(args.limit)) ||
      !positive(meta.totalLines) || !Array.isArray(meta.lines) || !meta.lines.length || meta.lines.length > 4096 ||
      meta.lines.length > (args.limit ?? 2000) || meta.offset + meta.lines.length - 1 > meta.totalLines) return
  const path = relative(cwd, meta.path).split(sep).join('/'), lines = codeFile(cwd, path)
  if (!lines) return
  // Pick one bounded run that actually appeared in this read, preferring
  // control flow and identifiers also mentioned by this turn's final answer.
  const terms = new Set(answer.slice(0, 8192).toLowerCase().match(/[a-z_][a-z_0-9]{3,}/gu))
  let best, run = []
  for (const [i, item] of meta.lines.entries()) {
    if (item?.number !== meta.offset + i || typeof item.text !== 'string' || item.number > 1000000) return
    const raw = lines[item.number - 1], changed = item.text !== raw
    const old = project(item.text)
    const code = old && (changed ? (refresh && raw && project(raw)) : old)
    if (!code) { run = []; continue }
    const score = 1 + (/\b(?:if|return|throw|case)\b/u.test(code) ? 2 : 0) +
      (code.toLowerCase().match(/[a-z_][a-z_0-9]{3,}/gu) ?? []).filter(t => terms.has(t)).length * 4
    run.push({ code, raw, changed, score, number: item.number })
    while (run.length > 8 || run.reduce((n, l) => n + l.code.length + 1, 0) > 680) run.shift()
    const total = run.reduce((n, l) => n + l.score, 0)
    if (!best || total > best.total) best = { total, lines: [...run] }
  }
  if (!best) return
  const selected = best.lines, line = selected[0].number
  return { text: selected.map(l => l.code).join(' '), proof: {
    kind: 'code', scope: 'workspace', label: `${path}:${line}`, path, line, end: selected.at(-1).number,
    hash: codeHash(path, line, selected.map(l => l.raw)), at: selected.some(l => l.changed) ? Date.now() : at,
  } }
}

const tools = {
  db: ['get_schema_info', 'execute_sql'], redis: ['type', 'llen', 'dbsize'], log: ['search_documents'],
}
const groups = { schema: 'db', database: 'db', redis: 'redis', log: 'log' }

function bindings(connectors) {
  const entries = selectedEntries(connectors)
  return entries.filter(e => entries.filter(other => other.name === e.name).length === 1)
}

// DSH 0.3.0-rc.4 dsh-mcp-client publicToolName. Do not infer the server
// by splitting at '__': configured names may contain underscores or dots.
function publicName(server, tool) {
  const joined = `mcp__${server}__${tool}`, name = joined.replace(/[^A-Za-z0-9_-]/gu, '_')
  return name === joined && name.length <= 64 ? name : `${name.slice(0, 51)}_${hash(`${server}\0${tool}`).slice(0, 12)}`
}

// Reconstruct only the same bounded, masked lines the verifier saw. Legacy
// conversion uses this to reject unrelated claims carrying a valid file hash.
export function currentCode(cwd, proof) {
  try {
    const { path, line, end } = proof
    if (proof.kind !== 'code' || proof.scope !== 'workspace' || !positive(line) || !positive(end) || end < line ||
        end - line >= 8 || end > 1000000 || proof.label !== `${path}:${line}`) return
    const lines = codeFile(cwd, path)?.slice(line - 1, end)
    if (lines?.length === end - line + 1 && lines.every(project) && codeHash(path, line, lines) === proof.hash) {
      return lines.map(project).join(' ')
    }
  } catch { /* Missing, unreadable or replaced files no longer prove anything. */ }
}

// No network access. An external proof is an observation *at that time*,
// not proof that the underlying state or connection settings are unchanged.
export function proofCurrent(cwd, proof, connectors) {
  try {
    if (!positive(proof?.at) || proof.at > Date.now()) return false
    if (proof.kind !== 'code') return bindings(connectors).some(e => e.key === proof.slot && e.group === proof.scope &&
      e.key.split('.')[1] === groups[proof.kind] && hash(e.name) === proof.connectorHash)
    return !!currentCode(cwd, proof)
  } catch { return false }
}

const count = n => natural(n) || (typeof n === 'string' && /^(?:0|[1-9]\d{0,14})$/u.test(n))
const amount = n => Number(n) > 999999 ? '至少一百万' : String(n)
const rowsOf = v => Array.isArray(v) ? v : record(v) && Array.isArray(v.rows) && !v.error && !v.truncated && v.success !== false ? v.rows : []

// The MCP protocol persists rendered content, not a typed result object.
// Recognize only narrow, unambiguous JSON shapes; never quote arbitrary text.
function aggregate(tool, args, text) {
  if (tool === 'type' && typeof args.key === 'string' && args.key) {
    const type = text.startsWith('"') ? JSON.parse(text) : text
    if (!/^(?:none|string|list|set|zset|hash|stream)$/u.test(type)) return
    return { kind: 'redis', label: 'Redis 类型', text: `单个已隐去名称的键返回类型 ${type}` }
  }
  const value = JSON.parse(text)
  if (tool === 'get_schema_info' && tableName(args.table_name)) {
    const rows = rowsOf(value), columns = []
    if (!rows.length || rows.length > 512) return
    for (const r of rows) {
      if (!record(r)) return
      const name = r.COLUMN_NAME ?? r.column_name, type = r.DATA_TYPE ?? r.data_type
      const table = r.TABLE_NAME ?? r.table_name
      if ((table !== undefined && table !== args.table_name.split('.').at(-1)) || !identifier(name) ||
          typeof type !== 'string' || !/^(?:bigint|int|integer|tinyint|smallint|mediumint|decimal|float|double|boolean|bit|char|varchar|text|longtext|mediumtext|datetime|date|timestamp|time|json|blob|enum|set)$/iu.test(type)) continue
      columns.push(`${name}:${type}`)
      if (columns.join(', ').length > 550) break
    }
    if (columns.length) return { kind: 'schema', label: args.table_name, text: `${args.table_name} 已观察到的部分字段及类型：${columns.join(', ')}` }
  }
  if (tool === 'execute_sql' && typeof args.query === 'string') {
    const match = /^\s*select\s+count\(\*\)(?:\s+(?:as\s+)?(\w+))?\s+from\s+([\w.]+)\s*;?\s*$/iu.exec(args.query)
    const rows = rowsOf(value)
    if (!match || !tableName(match[2]) || rows.length !== 1 || !record(rows[0])) return
    const keys = Object.keys(rows[0]), key = keys[0]
    if (keys.length !== 1 || key.toLowerCase() !== (match[1] ?? 'count(*)').toLowerCase() || !count(rows[0][key])) return
    return { kind: 'database', label: match[2], text: `${match[2]} 当时全表记录数：${amount(rows[0][key])}` }
  }
  if (tool === 'dbsize' && !Object.keys(args).length && count(value)) return { kind: 'redis', label: 'Redis 总量', text: `当时数据库键总数：${amount(value)}` }
  if (tool === 'llen' && typeof args.name === 'string' && args.name && count(value)) return { kind: 'redis', label: 'Redis 列表长度', text: `单个已隐去名称的列表长度：${amount(value)}` }
  if (tool === 'search_documents' && typeof args.index === 'string' && args.index && record(args.body) && !args.cluster &&
      value?.timed_out === false && value._shards?.failed === 0 && !value.error && !value.terminated_early &&
      value.hits?.total?.relation === 'eq' && natural(value.hits.total.value)) {
    return { kind: 'log', label: 'ES 匹配统计', text: `当次检索命中总数：${amount(value.hits.total.value)}（查询条件已隐去）` }
  }
}

function observation(cwd, call, result, answer, routes, refresh) {
  const { arguments: raw, name, callId, turn, step } = call.data, { message, meta } = result.data
  if (typeof raw !== 'string' || raw.length > 16384 || turn !== result.data.turn || step !== result.data.step ||
      typeof callId !== 'string' || !callId || callId !== message.toolCallId || message.source?.kind !== 'tool' ||
      message.source.callId !== callId || call.time > result.time || !positive(call.time)) return
  const args = JSON.parse(raw)
  if (!record(args)) return
  if (name === 'read') return readCode(cwd, args, meta, result.time, answer.text, refresh)
  const route = routes.get(name)
  if (!route) return
  const item = aggregate(route.tool, args, message.content[0].text.trim())
  if (item) return { text: item.text, proof: { kind: item.kind, label: item.label, scope: route.group,
    slot: route.key, connectorHash: hash(route.name), at: result.time } }
}

// Consume the same reverse, pinned history stream as the text collector. The
// tool runtime records sourceEventSeqs:[callSeq] on every real result. Pair by
// that pointer *and* the call id and turn/step, not by proximity or chat text.
export function observeTurn(cwd, id, options) {
  const routes = new Map()
  for (const entry of bindings(options.connectors)) for (const tool of tools[entry.key.split('.')[1]]) {
    const key = publicName(entry.name, tool)
    routes.set(key, routes.has(key) ? null : { ...entry, tool })
  }
  let turn, answer, answerStep, size = 0
  const pending = new Map()
  return {
    get active() { return !!answer },
    visit(event, entry) {
      const { type, data, seq } = event
      if (type === 'turn/end' || type === 'turn/start' || (type === 'user/message' && data?.source?.kind === 'user')) {
        pending.clear(); answer = undefined; size = 0
        turn = type === 'turn/end' && data?.reason?.kind === 'completed' ? data.turn : undefined
        return
      }
      if (!natural(turn) || data?.turn !== turn || !natural(data.step)) return
      if (entry?.role === 'answer' && !answer) { answer = entry; answerStep = data.step; return }
      if (!answer || data.step >= answerStep || (answer.observations?.length ?? 0) >= 6) return
      if (type === 'tool/result') {
        const [pointer] = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
        if (!natural(pointer) || pointer >= seq || event.sourceEventSeqs.length !== 1) return
        if (pending.has(pointer)) { pending.set(pointer, null); return }
        const message = data.message, content = message?.content
        if (pending.size >= 16 || event.surfaceOp !== 'append' || data.error !== undefined || !positive(event.time) ||
            event.time > Date.now() || message?.role !== 'tool' || message.isError !== false || !Array.isArray(content) ||
            content.length !== 1 || content[0]?.type !== 'text' || typeof content[0].text !== 'string' ||
            !content[0].text || content[0].text.length > 98304) return
        pending.set(pointer, event)
      } else if (type === 'tool/call') {
        const result = pending.get(seq)
        pending.delete(seq)
        if (!result) return
        try {
          const item = observation(cwd, event, result, answer, routes, options.refresh === true)
          if (!item || size + item.text.length > 2400) return
          if (item.proof.kind !== 'code' && options.revoked?.[item.proof.connectorHash] >= event.time) return
          size += item.text.length
          answer.observations ??= []
          answer.observations.unshift({ role: 'observation', answerSeq: answer.seq,
            ref: `${id}#observation:seq-${result.seq}`, ...item })
        } catch { /* Missing files, stale links and unrecognized response shapes carry no proof. */ }
      }
    },
  }
}
