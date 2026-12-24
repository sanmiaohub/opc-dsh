import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { selectedEntries } from './connectors.js'
import { codeSuffix, isSensitive, redactLine, validateCodePath } from './redact.js'

const hash = value => createHash('sha256').update(value).digest('hex')
const natural = n => Number.isSafeInteger(n) && n >= 0
const positive = n => natural(n) && n > 0
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const identifier = name => typeof name === 'string' && /^[a-zA-Z_][a-zA-Z_0-9]{0,63}$/u.test(name) &&
  !isSensitive(name) && !/credential|passw(?:or)?d|secret|token|cookie|authorization|(?:private|api|access)_?key/iu.test(name)
const tableName = name => typeof name === 'string' && name.split('.').length <= 2 && name.split('.').every(identifier)
const dataType = /^(?:bigint|int|integer|tinyint|smallint|mediumint|decimal|float|double|boolean|bit|char|varchar|text|longtext|mediumtext|datetime|date|timestamp|time|json|blob|enum|set)$/iu
const increment = (stats, key) => { if (stats) stats[key] = (stats[key] ?? 0) + 1 }
export const schemaTTL = 7 * 86400000

// Both persisted proofs and tool arguments are untrusted. Never follow links,
// accept a non-regular file, or allocate according to an unbounded file read.
function codeFile(cwd, path, repos) {
  if (!validateCodePath(cwd, path, repos)) return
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
      const marker = /\.sql$/iu.test(path) ? /\/\*/u.exec(raw) : /\/\*|<!--|"""|'''|`/u.exec(raw)
      if (!marker) continue
      lines[i] = ''
      const end = marker[0] === '/*' ? '*/' : marker[0] === '<!--' ? '-->' : marker[0]
      if (!raw.includes(end, marker.index + marker[0].length)) close = end
    }
    return lines
  } finally { closeSync(fd) }
}

// Only emit DDL coordinates and optional column/type; no expressions, data,
// comments or defaults. Never treat a SQL file as general application code.
function ddl(line) {
  const match = /^\s*(CREATE|ALTER)\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(`?\w+`?(?:\.`?\w+`?)?)\s+(?:\(\s*|(?:ADD|MODIFY)\s+(?:COLUMN\s+)?)`?(\w+)?`?(?:\s+(\w+))?/iu.exec(line)
  if (!match || isSensitive(line)) return
  const table = match[2].replaceAll('`', '')
  if (!tableName(table)) return
  const column = identifier(match[3]) && dataType.test(match[4]) ? ` ${match[3]}:${match[4]}` : ''
  return `${match[1].toUpperCase()} TABLE ${table}${column}`
}

function project(line, path, reason) {
  if (!line || line.length > 1200) return
  if (/\.sql$/iu.test(path)) return ddl(line)
  const clean = redactLine(line, 'code')
  if (!clean || /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]|\/\*|\*\/|^\s*\*|\b(?:logger|log|console|print|printf|trace|cookie|authorization|dsn|connectionstring|apikey|credential)\b/iu.test(line)) {
    if (reason) reason.key = 'codeBlockedRule'
    return
  }
  const out = clean.replace(/(?:\/\/|#).*$/u, '').trim().replace(/\s+/gu, ' ')
  if (!/[\p{L}_]/u.test(out) || !/[(){}=<>;:!]|\b(?:import|return|if|else|throw|break|continue)\b/u.test(out) || /["'`]|<!--|-->|^\s*--/u.test(out)) return
  return out
}

function codeHash(path, line, lines) {
  return hash(JSON.stringify([path, line, lines]))
}

function readCode(cwd, args, meta, at, answer, options, reason) {
  if (typeof args.file_path !== 'string' || args.file_path.length > 1024 || args.file_path.split(/[\\/]/u).includes('..') ||
      !meta || resolve(cwd, args.file_path) !== meta.path || !positive(meta.offset) || (args.offset ?? 1) !== meta.offset ||
      (args.limit !== undefined && !positive(args.limit)) ||
      !positive(meta.totalLines) || !Array.isArray(meta.lines) || !meta.lines.length || meta.lines.length > 4096 ||
      meta.lines.length > (args.limit ?? 2000) || meta.offset + meta.lines.length - 1 > meta.totalLines) return
  const path = relative(cwd, meta.path).split(sep).join('/')
  if (!codeSuffix.test(path)) { reason.key = 'codeBlockedSuffix'; return }
  const lines = codeFile(cwd, path, options.repos)
  if (!lines) return
  reason.key = 'codeBlockedProjection'
  // Pick one bounded run that actually appeared in this read, preferring
  // control flow and identifiers also mentioned by this turn's final answer.
  const terms = new Set(answer.slice(0, 8192).toLowerCase().match(/[a-z_][a-z_0-9]{3,}/gu))
  let best, run = []
  for (const [i, item] of meta.lines.entries()) {
    if (item?.number !== meta.offset + i || typeof item.text !== 'string' || item.number > 1000000) return
    const raw = lines[item.number - 1], changed = item.text !== raw
    const old = project(item.text, path, reason)
    const code = old && (changed ? (options.refresh === true && project(raw, path, reason)) : old)
    if (!code) { run = []; continue }
    const score = 1 + (/\b(?:if|return|throw|case)\b/u.test(code) ? 2 : 0) +
      (code.toLowerCase().match(/[a-z_][a-z_0-9]{3,}/gu) ?? []).filter(t => terms.has(t)).length * 4
    run.push({ code, raw, changed, score, number: item.number })
    while (run.length > 16 || run.reduce((n, l) => n + l.code.length + 1, -1) > 1200) run.shift()
    const total = run.reduce((n, l) => n + l.score, 0)
    if (!best || total > best.total) best = { total, lines: [...run] }
  }
  if (!best) return
  return codeItem(path, best.lines, at)
}

function codeItem(path, selected, at) {
  const line = selected[0].number
  return { text: selected.map(l => l.code).join(' '), proof: {
    kind: 'code', scope: 'workspace', label: `${path}:${line}`, path, line, end: selected.at(-1).number,
    hash: codeHash(path, line, selected.map(l => l.raw)), at: selected.some(l => l.changed) ? Date.now() : at,
  } }
}

// DSH search metadata is a locator only. Never copy search text or run the
// supplied pattern. Bound disk work independently of the number of hits.
function grepCode(cwd, args, meta, options, reason) {
  if (typeof args.pattern !== 'string' || !args.pattern || meta?.shape !== 'matches' || !Array.isArray(meta.files)) return
  const base = args.path ?? '.'
  if (typeof base !== 'string' || base.split(/[\\/]/u).includes('..')) return
  const root = resolve(cwd, base)
  if (root !== cwd && !root.startsWith(cwd + sep)) return
  for (const file of meta.files.slice(0, 8)) {
    if (typeof file?.path !== 'string' || file.path.length > 1024 || file.path.split(/[\\/]/u).includes('..') || !Array.isArray(file.matches)) continue
    const path = relative(cwd, resolve(cwd, file.path)).split(sep).join('/')
    const target = resolve(cwd, path)
    if (target !== root && !target.startsWith(root + sep)) continue
    if (!codeSuffix.test(path)) { reason.key = 'codeBlockedSuffix'; continue }
    reason.key = 'codeBlockedPath'
    const lines = codeFile(cwd, path, options.repos)
    if (!lines) continue
    reason.key = 'codeBlockedProjection'
    for (const hit of file.matches.slice(0, 64)) {
      const number = hit?.lineNumber
      if (!positive(number) || number > lines.length) continue
      const raw = lines[number - 1], code = project(raw, path, reason)
      if (code) return codeItem(path, [{ raw, code, number }], Date.now())
    }
  }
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
function inspectCode(cwd, proof, repos) {
  try {
    const { path, line, end } = proof
    if (proof.kind !== 'code' || proof.scope !== 'workspace' || !positive(line) || !positive(end) || end < line ||
        end - line >= 16 || end > 1000000 || proof.label !== `${path}:${line}` || !/^[a-f0-9]{64}$/u.test(proof.hash)) return
    const lines = codeFile(cwd, path, repos)?.slice(line - 1, end)
    if (!lines) return
    if (lines.length !== end - line + 1 || codeHash(path, line, lines) !== proof.hash) return { status: 'stale' }
    const code = lines.map(l => project(l, path))
    if (code.every(Boolean) && code.join(' ').length <= 1200) return { status: 'current', text: code.join(' ') }
  } catch { /* Missing, unreadable or replaced files no longer prove anything. */ }
}

export const currentCode = (cwd, proof, repos) => inspectCode(cwd, proof, repos)?.text
export const codeStatus = (cwd, proof, repos) => inspectCode(cwd, proof, repos)?.status ?? 'unavailable'

// No network access. An external proof is an observation *at that time*,
// not proof that the underlying state or connection settings are unchanged.
export function proofCurrent(cwd, proof, connectors, repos) {
  try {
    if (!positive(proof?.at) || proof.at > Date.now()) return false
    if (proof.kind !== 'code') return bindings(connectors).some(e => e.key === proof.slot && e.group === proof.scope &&
      e.key.split('.')[1] === groups[proof.kind] && hash(e.name) === proof.connectorHash)
    return !!currentCode(cwd, proof, repos)
  } catch { return false }
}

const count = n => natural(n) || (typeof n === 'string' && /^(?:0|[1-9]\d{0,14})$/u.test(n))
const amount = n => Number(n) > 999999 ? '至少一百万' : String(n)
const rowsOf = v => Array.isArray(v) ? v : record(v) && Array.isArray(v.rows) && !v.error && !v.truncated && v.success !== false ? v.rows : []

const mysqlHeader = 'column_name,data_type,is_nullable,column_default,column_comment'

// Parse CSV records, not physical lines: a quoted comment may itself contain
// newlines, delimiters and apparent field definitions. Reject partial records.
function csv(text, delimiter) {
  const rows = []
  let field = '', row = [], quoted = false, closed = false, mysql = false
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i] ?? '\n'
    if (quoted) {
      if (ch !== '"') field += ch
      else if (text[i + 1] === '"') { field += '"'; i++ }
      else { quoted = false; closed = true }
    } else if (mysql && row.length === 4 && !closed && ch !== '\n' && ch !== '"' && !/\s/u.test(ch)) {
      // This last field is unquoted, so the entire remainder of the line is
      // comment text (possibly containing literal commas and quotes).
      const newline = text.indexOf('\n', i)
      i = (newline < 0 ? text.length : newline) - 1
    } else if (ch === delimiter || ch === '\n') {
      row.push(field.trim()); field = ''; closed = false
      if (row.length > 64) return []
      if (ch === '\n') {
        if (!rows.length) mysql = row.length === 5 && row.join(',').toLowerCase() === mysqlHeader
        rows.push(row); row = []
      }
    } else if (closed) {
      if (!/\s/u.test(ch)) return []
    } else if (ch === '"') {
      if (field.trim()) return []
      quoted = true; field = ''
    } else field += ch
  }
  return quoted ? [] : rows
}

function schemaRows(text) {
  try { return rowsOf(JSON.parse(text)) } catch { /* Try delimited schema only. */ }
  const lines = text.replaceAll('\r\n', '\n').split('\n')
  let rows
  if (/^[|+]/u.test(text) || lines[0].includes('|')) {
    rows = lines.filter(s => !/^\s*\+[-+]+\+\s*$/u.test(s)).map(s => s.trim().replace(/^\||\|$/gu, '').split('|').map(v => v.trim()))
    if (rows[1]?.every(v => /^:?-+:?$/u.test(v))) rows.splice(1, 1)
  } else rows = csv(text.replaceAll('\r\n', '\n'), lines[0].includes('\t') ? '\t' : ',')
  const header = rows.shift()?.map(v => v.toLowerCase())
  if (!header || new Set(header).size !== header.length) return []
  // Some MySQL renderers don't escape punctuation or line breaks in the
  // trailing default/comment. Only tolerate this for the known arrangement:
  // neither trailing field can ever shift a projected coordinate.
  if (header.length === 5 && header.join(',') === mysqlHeader) {
    rows = rows.filter(row => row.length >= 5 && /^(?:YES|NO)$/iu.test(row[2]))
  } else if (rows.some(row => row.length !== header.length)) return []
  const name = header.indexOf('column_name'), type = header.indexOf('data_type'), table = header.indexOf('table_name')
  if (name < 0 || type < 0) return []
  return rows.map(row => ({ column_name: row[name], data_type: row[type], table_name: row[table] }))
}

// The MCP protocol persists rendered content, not a typed result object.
function aggregate(tool, args, text) {
  if (tool === 'type' && typeof args.key === 'string' && args.key) {
    const type = text.startsWith('"') ? JSON.parse(text) : text
    if (!/^(?:none|string|list|set|zset|hash|stream)$/u.test(type)) return
    return { kind: 'redis', label: 'Redis 类型', text: `单个已隐去名称的键返回类型 ${type}` }
  }
  if (tool === 'get_schema_info' && tableName(args.table_name)) {
    const rows = schemaRows(text), columns = []
    if (!rows.length || rows.length > 512) return
    for (const r of rows) {
      if (!record(r)) return
      const name = r.COLUMN_NAME ?? r.column_name, type = r.DATA_TYPE ?? r.data_type
      const table = r.TABLE_NAME ?? r.table_name
      if ((table !== undefined && table !== args.table_name.split('.').at(-1)) || !identifier(name) ||
          typeof type !== 'string' || !dataType.test(type)) continue
      columns.push(`${name}:${type}`)
      if (columns.join(', ').length > 550) break
    }
    if (columns.length) return { kind: 'schema', label: args.table_name, text: `${args.table_name} 已观察到的部分字段及类型：${columns.join(', ')}` }
  }
  if (tool === 'get_schema_info') return
  const value = JSON.parse(text)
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

function observation(cwd, call, result, answer, routes, options) {
  const { arguments: raw, name, callId, turn, step } = call.data, { message, meta } = result.data
  if (typeof raw !== 'string' || raw.length > 16384 || turn !== result.data.turn || step !== result.data.step ||
      typeof callId !== 'string' || !callId || callId !== message.toolCallId || message.source?.kind !== 'tool' ||
      message.source.callId !== callId || call.time > result.time || !positive(call.time)) return
  const args = JSON.parse(raw)
  if (!record(args)) return
  const stats = options.diagnostics
  if (name === 'read' || name === 'grep') {
    increment(stats, 'codeCalls')
    const reason = { key: 'codeBlockedPath' }
    let item
    try {
      item = name === 'read' ? readCode(cwd, args, meta, result.time, answer.text, options, reason) :
        grepCode(cwd, args, meta, options, reason)
    } finally { if (!item) increment(stats, reason.key) }
    return item
  }
  const route = routes.get(name)
  if (!route) return
  if (options.revoked?.[hash(route.name)] >= call.time) return
  const schema = route.tool === 'get_schema_info', text = message.content[0].text.trim()
  if (schema) {
    increment(stats, 'schemaCalls')
    if (!text.includes('\n') && !/^[{[]/u.test(text) && /^error\b|\bno results\b/iu.test(text)) {
      increment(stats, 'schemaUnavailable')
      return
    }
  }
  let item
  try { item = aggregate(route.tool, args, text) }
  finally { if (schema && !item) increment(stats, 'schemaParseFailed') }
  if (schema && item && Date.now() - result.time >= schemaTTL) {
    increment(stats, 'schemaExpired')
    return
  }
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
  // History arrives newest first. Keep only answer sinks in the sliding
  // three-turn window, never carry external counters across a turn boundary.
  let turn, answer, answerStep, sinks = []
  const pending = new Map()
  return {
    get active() { return sinks.length > 0 },
    visit(event, entry, past = false) {
      const { type, data, seq } = event
      if (type === 'turn/end' || type === 'turn/start' || (type === 'user/message' && data?.source?.kind === 'user')) {
        pending.clear(); answer = undefined
        if (type === 'turn/end') sinks = sinks.filter(s => ++s.age < 3)
        turn = type === 'turn/end' && data?.reason?.kind === 'completed' ? data.turn : undefined
        return
      }
      if (!natural(turn) || data?.turn !== turn || !natural(data.step)) return
      if (entry?.role === 'answer' && !answer) {
        answer = entry; answerStep = data.step
        if (!past) sinks.push({ entry, age: 0, size: 0, keys: new Set() })
        return
      }
      if (!answer || data.step >= answerStep || !sinks.length) return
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
          const item = observation(cwd, event, result, answer, routes, options)
          if (!item) return
          const { kind, hash, slot } = item.proof
          const key = hash ?? (kind === 'schema' ? `${slot}:${item.text}` : result.seq)
          let kept = false
          for (const sink of sinks) {
            if (sink.age && kind !== 'code' && kind !== 'schema') continue
            if (sink.keys.has(key) || sink.keys.size >= 6 || sink.size + item.text.length > 2400) continue
            sink.keys.add(key); sink.size += item.text.length
            sink.entry.observations ??= []
            sink.entry.observations.unshift({ role: 'observation', answerSeq: sink.entry.seq,
              ref: `${id}#observation:seq-${result.seq}`, ...item })
            kept = true
          }
          if (kind === 'code' || kind === 'schema') increment(options.diagnostics, `${kind}${kept ? 'Kept' : 'Limited'}`)
        } catch { /* Missing files, stale links and unrecognized response shapes carry no proof. */ }
      }
    },
  }
}
