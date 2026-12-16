import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, readFileSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createWorkbench } from '../index.js'
import { checkBranches, deriveDir, pullRepo, repoState } from '../src/git.js'
import { writeAgentsMd } from '../src/agents-md.js'
import { temporary } from './temp.js'

const url = 'git@example.invalid:sample/project.git', dir = deriveDir(url)

test('已取消的 Git 操作拒绝执行；生成文档过程中取消不会写回', async () => {
  const cwd = temporary('git-cancel'), controller = new AbortController()
  const { signal } = controller
  const file = join(cwd, 'AGENTS.md')
  writeFileSync(file, '人工说明')
  const writing = writeAgentsMd({ workspace: cwd, repos: [], connectors: {} }, signal)
  controller.abort()
  for (const request of [writing, checkBranches(url, 'main', 'test', cwd, signal),
    pullRepo(url, 'main', dir, cwd, signal), repoState(dir, cwd, signal)]) {
    await assert.rejects(request, err => err === signal.reason)
  }
  assert.equal(readFileSync(file, 'utf8'), '人工说明')
})

test('克隆期间关闭工作台会打断 Git，不执行后续命令或写入配置和项目说明', async t => {
  const root = temporary('git-host'), cwd = temporary('git-workspace')
  const host = createWorkbench({ agents: { list: () => [] }, on() {}, effect() {} }, root)
  const path = process.env.PATH
  t.after(async () => { process.env.PATH = path; await host.close() })
  await host.invoke({ method: 'setWorkspace', workspace: '', args: cwd })
  const config = join(root, 'config.json'), before = readFileSync(config)
  // Only our local stand-in can be resolved. No real remote, SSH or Git configuration.
  writeFileSync(join(root, 'git'), `#!/bin/sh
case "$3" in
  check-ref-format) exit 0 ;;
  ls-remote) printf 'abc\\trefs/heads/main\\nabc\\trefs/heads/test\\n' ;;
  clone) echo ready > "$PATH/started"; exec /bin/sleep 4 ;;
  *) echo "$3" >> "$PATH/unexpected"; exit 1 ;;
esac
`, { mode: 0o700 })
  process.env.PATH = root
  const marker = join(root, 'started')
  writeFileSync(marker, '')
  const watcher = watch(marker)
  t.after(() => watcher.close())
  const started = once(watcher, 'change', { signal: AbortSignal.timeout(3000) })
  const pending = host.invoke({ method: 'pull', workspace: cwd, args: { url, prodBranch: 'main', testBranch: 'test' } })
  const stopped = assert.rejects(pending, { name: 'AbortError' })
  await started
  await Promise.all([host.close(), stopped])
  assert.ok(!existsSync(join(root, 'unexpected')))
  assert.deepEqual(readFileSync(config), before)
  assert.ok(!existsSync(join(cwd, 'AGENTS.md')))
})
