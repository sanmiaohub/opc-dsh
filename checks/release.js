import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { pluginInfo } from '../src/version.js'

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const { version, releases } = pluginInfo
const tag = `v${version}`
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const compare = (a, b) => {
  const parts = b.split('.')
  return a.split('.').reduce((result, n, i) => result || Number(n) - Number(parts[i]), 0)
}
const assert = (ok, text) => { if (!ok) throw Error(text) }
assert(stable.test(version), '本地发布使用主版本.次版本.修订号')
assert(releases[0]?.version === version, '更新日志首项必须对应当前插件版本')
for (const [i, r] of releases.entries()) {
  assert(stable.test(r.version) && r.items.length, '请按格式填写更新日志标题和变更项')
  if (i) assert(compare(releases[i - 1].version, r.version) > 0, '版本需倒序且不重复')
}
const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
assert(!/OPC (?:产研工作台|workbench) v\d+\.\d+\.\d+/.test(client), '界面不能写死插件版本')
console.log(`${pluginInfo.name} ${tag} · DSH ${pluginInfo.dshRange} · 清单和日志一致`)
if (process.argv.includes('--tag')) {
  assert(realpathSync(git('rev-parse', '--show-toplevel')) === root, '只能在独立的插件仓库打标签')
  assert(!git('status', '--porcelain', '--untracked-files=all'), '请先核对并提交所有改动')
  const tags = git('tag', '--list', 'v*').split('\n').filter(t => stable.test(t.slice(1)))
  assert(!tags.includes(tag), `${tag} 已存在，禁止覆盖`)
  assert(tags.every(t => compare(version, t.slice(1)) > 0), '版本号必须大于已发布版本')
  assert(!git('tag', '--points-at', 'HEAD', '--list', 'v*'), '当前提交已发布')
  git('tag', '-a', tag, '-m', `OPC workbench ${tag}`)
  console.log(`已创建本地标签 ${tag}，未推送`)
}
