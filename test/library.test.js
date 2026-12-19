import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { recallStats } from '../src/recall.js'

const aggregate = { automatic: 1, searches: 2, reads: 3, feedback: 4, useful: 2, outdated: 1, incorrect: 1 }
const valid = JSON.stringify({ schemaVersion: 1, ...aggregate })
function workspace() {
  const cwd = temporary('usage')
  const dir = join(cwd, '.workbench/knowledge')
  mkdirSync(dir, { recursive: true })
  return { cwd, dir, file: join(dir, 'usage.json') }
}

test('只读反馈统计按工作区隔离，不从旧案例账本读取或继承计数', () => {
  const a = workspace(), b = workspace()
  writeFileSync(a.file, valid)
  const legacy = join(b.cwd, '.workbench/evolution')
  mkdirSync(legacy)
  writeFileSync(join(legacy, 'feedback.json'), valid)
  assert.deepEqual(recallStats(a.cwd), { ...aggregate, scope: 'workspace' })
  assert.equal(recallStats(b.cwd).feedback, 0)
  assert.deepEqual(readdirSync(b.dir), [])
  assert.equal(readFileSync(a.file, 'utf8'), valid)
})

test('异常反馈文件降级为空统计，不能破坏原文或透传私有字段', () => {
  const { cwd, file } = workspace()
  const doc = overrides => JSON.stringify({ schemaVersion: 1, ...aggregate, ...overrides })
  for (const raw of ['{', '{}', doc({ schemaVersion: 99 }), doc({ reads: -1 }), doc({ feedback: 1.5 }),
    doc({ useful: '1' }), doc({ privateText: '私有正文' }), valid + ' '.repeat(1024)]) {
    writeFileSync(file, raw)
    const result = recallStats(cwd)
    assert.equal(result.scope, 'memory')
    assert.equal(result.reads, 0)
    assert.equal(result.feedback, 0)
    assert.equal(result.privateText, undefined)
    assert.equal(readFileSync(file, 'utf8'), raw)
  }
})

test('反馈文件拒绝软链、硬链与被替换的知识目录，保留用户文件', () => {
  const other = workspace()
  writeFileSync(other.file, valid)
  const cwd = temporary('usage-link')
  mkdirSync(join(cwd, '.workbench'))
  symlinkSync(other.dir, join(cwd, '.workbench/knowledge'))
  assert.equal(recallStats(cwd).scope, 'memory')
  for (const link of [symlinkSync, linkSync]) {
    const ws = workspace()
    link(other.file, ws.file)
    assert.equal(recallStats(ws.cwd).scope, 'memory')
    assert.equal(recallStats(ws.cwd).feedback, 0)
  }
  assert.equal(readFileSync(other.file, 'utf8'), valid)
})
