import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { currentCode as readCode, proofCurrent as check } from '../src/observations.js'

const repos = [{ dir: 'repo' }, { dir: 'linked' }]
const proofCurrent = (cwd, item) => check(cwd, item, {}, repos)
const currentCode = (cwd, item) => readCode(cwd, item, repos)

const raw = 'if (total > 2) return "private example";'
function proof(path = 'repo/app.js', line = 1) {
  const hash = createHash('sha256').update(JSON.stringify([path, line, [raw]])).digest('hex')
  return { kind: 'code', scope: 'workspace', path, label: `${path}:${line}`, line, end: line, at: Date.now(), hash }
}
function fixture() {
  const cwd = temporary('knowledge-integrity'), file = join(cwd, 'repo/app.js')
  mkdirSync(join(cwd, 'repo'))
  writeFileSync(file, raw)
  return { cwd, file }
}

test('证据实时重验：仅掩码后的代码进入验证，字面量漂移也立即失效，不跨工作区或缓存旧内容', () => {
  const { cwd, file } = fixture(), item = proof()
  assert.equal(check(cwd, item), false)
  assert.equal(check(cwd, item, {}, [{ dir: 'other' }]), false)
  assert.equal(proofCurrent(cwd, item), true)
  assert.equal(currentCode(cwd, item), 'if (total > 2) return …;')
  writeFileSync(file, raw.replace('private example', 'changed'))
  assert.equal(proofCurrent(cwd, item), false)
  assert.equal(currentCode(cwd, item), undefined)
  assert.equal(proofCurrent(fixture().cwd, item), true)
  assert.equal(proofCurrent(cwd, item), false)
  writeFileSync(file, raw)
  assert.equal(proofCurrent(cwd, item), true)
})

test('即使摘要匹配，也拒绝非法路径、注释内代码、伪造行号或不一致证据标识', () => {
  const { cwd, file } = fixture()
  const item = proof()
  for (const bad of [proof('repo/../repo/app.js'), proof('repo/app.js', 999), { ...item, label: 'other.js:1' },
    { ...item, scope: 'prod' }, { ...item, end: 10 }, { ...item, hash: '' }]) assert.equal(proofCurrent(cwd, bad), false)
  for (const path of ['repo/.git/app.js', 'repo/credentials.js', 'repo/app.txt']) {
    mkdirSync(join(cwd, path, '..'), { recursive: true })
    writeFileSync(join(cwd, path), raw)
    assert.equal(proofCurrent(cwd, proof(path)), false)
  }
  writeFileSync(file, `/*\n${raw}\n*/`)
  assert.equal(proofCurrent(cwd, proof('repo/app.js', 2)), false)
})

test('文件和父目录软链接、硬链接均不能提供证据，即使原始行完全相同', () => {
  const { cwd, file } = fixture(), other = fixture()
  symlinkSync(other.file, join(cwd, 'copy.js'))
  symlinkSync(join(other.cwd, 'repo'), join(cwd, 'linked'))
  assert.equal(proofCurrent(cwd, proof('copy.js')), false)
  assert.equal(proofCurrent(cwd, proof('linked/app.js')), false)
  linkSync(file, join(cwd, 'duplicate.js'))
  assert.equal(proofCurrent(cwd, proof()), false)
  assert.equal(proofCurrent(cwd, proof('duplicate.js')), false)
})
