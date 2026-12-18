import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// On-disk contracts evolve independently of the package version and review IDs.
// Registration still makes a V1 skeleton. Only an explicit knowledge migration
// can write V2, whose marker also prevents older plugins from writing V1 data.
export const formats = Object.freeze({ config: 1, workspace: 1, knowledge: 2, reviews: 1, engine: 1, feedback: 1 })
const marker = cwd => join(cwd, '.workbench', 'schema.json')
const stat = path => lstatSync(path, { throwIfNoEntry: false })

// Missing marker = a legacy workspace. A read or a snapshot never performs migration.
export function workspaceFormat(cwd) {
  if (realpathSync(cwd) !== cwd) throw Error('工作空间路径已变化')
  const dir = stat(join(cwd, '.workbench'))
  if (!dir) return 0
  if (!dir.isDirectory()) throw Error('工作台目录不是普通目录')
  const file = marker(cwd), info = stat(file)
  if (!info) return 0
  if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw Error('工作空间版本文件无效，未写入')
  let data
  try { data = JSON.parse(readFileSync(file, 'utf8')) } catch { throw Error('工作空间版本文件损坏，未写入') }
  if (data?.generator !== 'opc-workbench' || ![formats.workspace, formats.knowledge].includes(data.schemaVersion)) {
    throw Error('工作空间格式不兼容（支持 v1、v2），请使用匹配版本的插件，未写入')
  }
  return data.schemaVersion
}

// v0 → v1 is additive: no changes to legacy cases, archives or ledger bytes.
export function registerWorkspace(cwd) {
  if (workspaceFormat(cwd)) return
  const path = marker(cwd)
  const data = { generator: 'opc-workbench', schemaVersion: formats.workspace }
  try {
    writeFileSync(path, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 })
    return path
  } catch (err) {
    if (err.code !== 'EEXIST' || !workspaceFormat(cwd)) throw err
  }
}
