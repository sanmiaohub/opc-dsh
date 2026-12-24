// Explicit offline check: node checks/replay.js <configured workspace> (Node >= 22.15).
// DSH v4 compressed JSONL only. Do not open stores: they can migrate or repair data.
import { readFileSync, readdirSync, realpathSync, lstatSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { collectSources } from '../src/sources.js'

function read(file) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(file) !== file) throw Error()
  return readFileSync(file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
}

async function replay(workspace) {
  const cwd = resolve(workspace), root = join(homedir(), '.dsh')
  const config = JSON.parse(read(join(root, 'opc-workbench', 'config.json'))).spaces[cwd]
  if (!config?.repos?.length || config.evidence !== true || config.taskOnly || realpathSync(cwd) !== cwd) throw Error()
  const folder = join(root, 'sessions', `--${cwd.slice(1).replaceAll('/', '-')}--`)
  if (realpathSync(folder) !== folder) throw Error()
  const counts = { completedSessions: 0, incompleteSessions: 0, subagents: 0, failed: 0, empty: 0,
    codeSessions: 0, schemaSessions: 0, csvSessions: 0, csvResults: 0, csvEvidence: 0, chunks: 0,
    rawSchemaCalls: 0, rawSchemaErrors: 0, rawSchemaEmpty: 0, rawGrepFiles: 0, rawGrepAbsolute: 0 }
  const diagnostics = {}
  for (const dir of readdirSync(folder, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue
    const path = join(folder, dir.name)
    if (readdirSync(path).some(name => /^session\.v(?:[5-9]|\d{2,})\.jsonl/u.test(name))) throw Error()
    const text = zstdDecompressSync(read(join(path, 'session.v4.jsonl.zstd')), { maxOutputLength: 256 * 1024 ** 2 }).toString()
    if (!text.endsWith('\n')) throw Error()
    const [header, ...events] = text.trimEnd().split('\n').map(line => JSON.parse(line))
    if (header.cwd !== cwd) continue
    if (header.origin === 'subagent' || header.origin?.kind === 'subagent') { counts.subagents++; continue }
    if (header.id !== dir.name || !/^[\w-]{1,160}$/u.test(header.id)) throw Error()
    if (!events.some(e => e.type === 'turn/end' && e.data?.reason?.kind === 'completed')) {
      counts.incompleteSessions++; continue
    }
    counts.completedSessions++
    const calls = new Set(events.filter(e => e.type === 'tool/call' && e.data.name?.endsWith('get_schema_info')).map(e => e.seq))
    const searches = new Set(events.filter(e => e.type === 'tool/call' && e.data.name === 'grep').map(e => e.seq))
    // Raw counts include replies outside the collector's eligible turns.
    counts.rawSchemaCalls += calls.size
    const csv = new Set()
    for (const e of events) {
      if (e.type !== 'tool/result') continue
      const source = e.sourceEventSeqs?.[0], meta = e.data.meta
      if (searches.has(source) && meta?.shape === 'matches' && Array.isArray(meta.files)) {
        for (const file of meta.files) if (typeof file?.path === 'string') {
          counts.rawGrepFiles++
          if (isAbsolute(file.path)) counts.rawGrepAbsolute++
        }
      }
      if (!calls.has(source)) continue
      const body = e.data.message?.content?.[0]?.text?.trim() ?? ''
      if (/^error\b/iu.test(body)) counts.rawSchemaErrors++
      else if (!body.includes('\n') && /\bno results\b/iu.test(body)) counts.rawSchemaEmpty++
      const first = body.split('\n', 1)[0]
      const fields = first?.split(',').map(v => v.trim().replace(/^"|"$/gu, '').toLowerCase())
      if (fields?.includes('column_name') && fields.includes('data_type')) csv.add(`${header.id}#observation:seq-${e.seq}`)
    }
    counts.csvResults += csv.size
    const controller = {
      list: () => ({ items: [{ cwd, sessionId: header.id }] }),
      events: () => ({ cursor: events.at(-1).seq, hasMore: false, records: events.map(event => ({ event })) }),
    }
    const batch = await collectSources(controller, cwd, {}, undefined, { evidence: true, archives: false,
      repos: config.repos, connectors: config.connectors, revoked: config.revoked, diagnostics })
    if (batch.total !== 1) throw Error()
    counts.failed += batch.failed
    counts.empty += batch.empty
    counts.chunks += batch.sources.length
    const rows = batch.sources.flatMap(b => b.rows.filter(r => r.role === 'observation'))
    const schema = rows.filter(r => r.proof.kind === 'schema')
    const kept = new Set(schema.filter(r => csv.has(r.ref)).map(r => r.ref))
    if (rows.some(r => r.proof.kind === 'code')) counts.codeSessions++
    if (schema.length) counts.schemaSessions++
    if (kept.size) counts.csvSessions++
    counts.csvEvidence += kept.size
  }
  for (const key of ['codeCalls', 'codeKept', 'codeBlockedPath', 'codeBlockedProjection', 'codeBlockedRule',
    'codeBlockedSuffix', 'codeLimited', 'schemaCalls', 'schemaParseFailed', 'schemaUnavailable', 'schemaExpired',
    'schemaLimited', 'schemaKept', 'chunksWithEvidence']) {
    counts[key] = Number.isSafeInteger(diagnostics[key]) ? diagnostics[key] : 0
  }
  return counts
}

try {
  const counts = await replay(process.argv[2])
  console.log(JSON.stringify(counts))
  if (counts.failed || !counts.completedSessions) process.exitCode = 1
} catch {
  console.log(JSON.stringify({ replayFailed: 1 }))
  process.exitCode = 1
}
