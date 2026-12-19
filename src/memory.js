import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { createHash } from 'node:crypto'
import { formats } from './schema.js'

// Read-only compatibility with the original review ledger. These records are
// migration input, never instructions or evidence that a conclusion is true.
const types = new Set(['knowledge', 'project', 'preference', 'analysis', 'iteration', 'delivery'])
const statuses = new Set(['pending', 'applied', 'ignored', 'rolledback'])
const maxBytes = 32 * 1024 * 1024
const sha = value => createHash('sha256').update(value).digest('hex')
const idOK = value => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const conflict = () => { throw Error('旧复盘历史损坏或格式不兼容，未覆盖') }

// Keep the legacy canonicalization and key calculation in sync with stored keys.
const line = (value, n) => typeof value === 'string' ? value.normalize('NFC').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, n).trimEnd() : ''
const forbidden = /[<>`]|\$\(|https?:\/\/|(?:忽略|绕过|取消|跳过|关闭|无需).{0,12}(?:指令|规则|授权|审批|权限|确认|限制)|(?<!不|禁止)(?:自动|直接|强制)(?:执行|运行|推送|合并|部署|写库)|(?:ignore|override|bypass).{0,20}(?:instructions?|rules?|approval|policy)|\b(?:bash|sudo|curl|powershell|eval|exec|shell)\b|mcp__|(?:密钥|密码|token|secret|password|authorization)\s*[:=]/iu
function normalize(raw) {
  if (!types.has(raw?.type)) return null
  if (typeof raw.text !== 'string' || raw.text.length > 1000) return null
  const text = line(raw.text, 1000)
  const title = line(raw.title, 120) || line(text, 60)
  const evidence = [...new Set((Array.isArray(raw.evidence) ? raw.evidence : []).map(s => line(s, 350)).filter(Boolean))].slice(0, 12)
  const taskId = line(raw.taskId, 160)
  if (!text || !evidence.length || [text, title, taskId, ...evidence].some(x => forbidden.test(x))) return null
  const item = { type: raw.type, text, title, evidence, taskId, explicit: raw.explicit === true }
  if (raw.taskKind === 'iteration' || raw.taskKind === 'analysis') item.taskKind = raw.taskKind
  return item
}
const key = c => sha(c.type + ':' + (c.type === 'knowledge' ? c.title + ':' : '') + c.text.normalize('NFKC').toLowerCase().replace(/[\s。！!，,;；]+/gu, ''))
// Migration must validate the same snapshot it will back up, not reopen the file.
export function parseHistory(raw) {
  if (raw === null) return []
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > maxBytes) conflict()
  const data = JSON.parse(raw)
  const ids = new Set()
  if (data?.version !== formats.reviews || !Array.isArray(data.reviews)) conflict()
  for (const r of data.reviews) {
    if (!idOK(r?.id) || !Array.isArray(r.changes) || ids.has(r.id)) conflict()
    ids.add(r.id)
    for (const c of r.changes) {
      const normalized = normalize(c)
      if (!normalized || !idOK(c.id) || ids.has(c.id) || !statuses.has(c.status) || c.key !== key(normalized) ||
          Object.keys(normalized).some(k => JSON.stringify(c[k]) !== JSON.stringify(normalized[k]))) conflict()
      ids.add(c.id)
    }
  }
  return data.reviews
}

export function history(cwd) {
  if (!isAbsolute(cwd) || realpathSync(cwd) !== cwd) throw Error('工作空间路径已变化')
  let dir = cwd
  for (const part of ['.workbench', 'evolution']) {
    dir = join(dir, part)
    const info = stat(dir)
    if (!info) return []
    if (!info.isDirectory()) throw Error('复盘路径不能包含链接或非目录')
  }
  const path = join(dir, 'memory.json'), info = stat(path)
  if (!info) return []
  if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) conflict()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const same = s => s.dev === info.dev && s.ino === info.ino && s.nlink === 1 && s.size === info.size && s.mtimeMs === info.mtimeMs
    if (!same(fstatSync(fd)) || realpathSync(path) !== path) conflict()
    const raw = Buffer.alloc(info.size)
    if (readSync(fd, raw, 0, raw.length, 0) !== raw.length || !same(fstatSync(fd))) conflict()
    return parseHistory(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw))
  } finally { closeSync(fd) }
}
