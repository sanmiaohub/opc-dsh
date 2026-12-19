import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { linkSync, mkdirSync, readFileSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { temporary } from './temp.js'
import { history } from '../src/memory.js'

const body = '{"version":1,"reviews":[]}'
const dir = cwd => join(cwd, '.workbench/evolution')
const file = cwd => join(dir(cwd), 'memory.json')

test('工作区、工作台、归档目录或账本为软链时均不读取外部账本；硬链接同样拒绝', () => {
  const outside = temporary('old-outside')
  mkdirSync(dir(outside), { recursive: true })
  writeFileSync(file(outside), body)
  for (const rel of ['', '.workbench', '.workbench/evolution', '.workbench/evolution/memory.json']) {
    const root = temporary('old-links'), cwd = join(root, 'workspace')
    mkdirSync(join(cwd, rel, '..'), { recursive: true })
    symlinkSync(join(outside, rel), join(cwd, rel))
    assert.throws(() => history(cwd))
  }
  const cwd = temporary('old-hardlink')
  mkdirSync(dir(cwd), { recursive: true })
  linkSync(file(outside), file(cwd))
  assert.throws(() => history(cwd))
  assert.equal(readFileSync(file(outside), 'utf8'), body)
})

test('不得容忍被替换解码仍可解析的无效 UTF-8，拒绝超过 32 MiB 的账本', () => {
  const cwd = temporary('old-size')
  mkdirSync(dir(cwd), { recursive: true })
  const bytes = Buffer.concat([Buffer.from('{"summary":"'), Buffer.from([0xff]), Buffer.from('",' + body.slice(1))])
  writeFileSync(file(cwd), bytes)
  assert.throws(() => history(cwd))
  assert.deepEqual(readFileSync(file(cwd)), bytes)
  const size = 32 * 1024 * 1024 + 1
  truncateSync(file(cwd), size)
  assert.throws(() => history(cwd), /未覆盖/)
  assert.equal(statSync(file(cwd)).size, size)
})
