import { lstatSync, realpathSync } from 'node:fs'
import { isIPv6 } from 'node:net'
import { resolve } from 'node:path'

const suffix = /\.(?:[cm]?[jt]sx?|vue|go|java|kt|cs|rs|swift|php|py|rb|cpp|cc|c|h|dart|uts|groovy|sql)$/iu
export const codeSuffix = suffix
const excluded = /secret|credential|passwd|password|token|cookie|certificat|private|keyring|\.min\.|(?:^|[._-])(?:env|keys?|pem|p12|pfx|crt|cert|node_modules|vendor|dist|build|target|coverage|out|unpackage)(?:[._-]|$)/iu

// A relative path is not one opaque token. Validate its components before
// resolving it, so normalization cannot hide traversal or a hidden directory.
export function sanitizePath(rel) {
  return typeof rel === 'string' && rel.length <= 260 && !rel.includes('..') && rel.split('/').every(part =>
    /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part) && !excluded.test(part) &&
    !/(?:api|access|ssh)key|^id_(?:rsa|ed25519)/iu.test(part) && !looksLikeSecret(part))
}

export function validateCodePath(cwd, rel, repos = []) {
  if (typeof cwd !== 'string' || !cwd || !sanitizePath(rel) || !suffix.test(rel) || !Array.isArray(repos)) return false
  const parts = rel.split('/')
  if (repos.length ? parts.length < 2 || !repos.some(repo => repo?.dir === parts[0]) : parts.length !== 1) return false
  try {
    const file = resolve(cwd, rel)
    if (realpathSync(file) !== file) return false
    const stat = lstatSync(file)
    return stat.isFile() && stat.nlink === 1
  } catch { return false }
}

const credential = /(?:密码|口令|密钥|令牌|身份证|手机号|凭证|authorization|pass(?:word|wd)?|pwd|secret|token|api[-_ ]?key|access[-_ ]?key(?:[-_ ]?id)?|cookie|private[-_ ]?key|credentials?|dsn|connection[-_ ]?string)["'`]?\s*(?::|=(?!=))|\bbearer\s+\S|\bsession-[\w-]+/iu
const signature = /-----BEGIN|-----END|(?<![a-z0-9])(?:sk-|ghp_|xox[baprs]-)[\w-]+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+/iu
const address = /(?:https?|mysql|rediss?|postgres(?:ql)?|mongodb(?:\+srv)?|amqp[s]?|sqlserver|jdbc|sqlite):\/\/|@tcp\(|\/(?:Users|home)\/|[\w.+-]@[\w.-]+|\d{11,}|\b(?:\d{1,3}\.){3}\d{1,3}\b/iu
const sql = /\b(?:insert\s+into|update\s+\S+\s+set|delete\s+from|drop\s+table)\b/iu

// Look for random-looking *individual* values, not a path, a snake_case
// identifier or a run of adjacent programming-language punctuation.
function opaque(value) {
  if (value.length < 32) return false
  if (/^[a-f0-9]{32,}$/iu.test(value) && /\d/u.test(value) && /[a-f]/iu.test(value)) return true
  if (/^[A-Za-z][a-z]+(?:[A-Z][a-z]+){2,}\d*$/u.test(value)) return false
  const mixed = /[A-Z]/u.test(value) && /[a-z]/u.test(value)
  if (!(mixed && /\d/u.test(value)) && !/[+=]/u.test(value) && !(mixed && value.length % 4 === 0)) return false
  const counts = new Map()
  for (const c of value) counts.set(c, (counts.get(c) ?? 0) + 1)
  let entropy = 0
  for (const count of counts.values()) {
    const p = count / value.length
    entropy -= p * Math.log2(p)
  }
  return entropy >= 4
}

export function looksLikeSecret(text) {
  if (typeof text !== 'string' || signature.test(text)) return true
  // A slash is always a path boundary, even for all-uppercase routes.
  for (const [token] of text.matchAll(/[A-Za-z0-9+_-]{30,}={0,2}/gu)) {
    if (token.split(/[-_]/u).some(opaque)) return true
    // A URL-safe random value may contain separators inside the key.
    // Don't join ordinary lowercase repository names or uppercase constants.
    if (/[-_]/u.test(token) && /[a-z]/u.test(token) && /[A-Z]/u.test(token) && /\d/u.test(token) && opaque(token)) return true
  }
  return false
}

export function isSensitive(text) {
  if (typeof text !== 'string') return true
  const normalized = text.normalize('NFKC').replace(/[\p{Cf}\x00-\x08\x0b-\x1f\x7f]/gu, '')
  if (credential.test(normalized) || looksLikeSecret(normalized) || address.test(normalized) || sql.test(normalized)) return true
  const select = normalized.search(/\bselect\s/iu)
  if (select >= 0 && /\sfrom\b/iu.test(normalized.slice(select + 6))) return true
  if (normalized.includes(':')) {
    for (const [host] of normalized.matchAll(/(?<![\w:])[a-f\d:]{3,}(?![\w:])/giu)) {
      if (isIPv6(host)) return true
    }
  }
  return false
}

export function redactLine(line, mode = 'text') {
  if (isSensitive(line)) return ''
  if (mode === 'text') return line
  if (mode !== 'code') return ''
  // Retain bounded enum constants in declarations/comparisons, but never
  // send arbitrary string arguments or messages from source code.
  const masked = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/gu, (literal, offset) => {
    const value = literal.slice(1, -1)
    if (value.length <= 260 && /^\/api(?:\/(?:[\w-]+|:[\w-]+|\{[\w-]+\}))+\/?$/iu.test(value)) return value
    return /^[A-Z][A-Z_0-9]{0,30}$/u.test(value) && /(?:=|:|\bcase)\s*$/u.test(line.slice(0, offset)) ? value : '…'
  })
  return /["'`]/u.test(masked) ? '' : masked
}
