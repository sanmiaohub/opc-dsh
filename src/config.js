import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { normalizeConnectors } from './connectors.js'

export const defaultRoot = join(homedir(), '.dsh', 'opc-workbench')

/**
 * 打开工作台配置存储。
 * 绝不在插件初始化阶段因为配置文件损坏而抛异常导致 DSH 加载失败：
 * 遇到损坏文件时先备份，再降级为空配置并通过 warning() 向页面告警。
 */
export function openConfig(root = defaultRoot) {
  const file = join(root, 'config.json')
  let db = { active: '', spaces: {} }
  let pendingConnectors = {}
  let corruptWarning = ''

  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (raw && typeof raw === 'object' && raw.spaces && typeof raw.spaces === 'object' && !Array.isArray(raw.spaces)) {
      db = { active: typeof raw.active === 'string' ? raw.active : '', spaces: raw.spaces }
      if (db.active && !db.spaces[db.active]) db.active = ''
    } else if (raw && typeof raw === 'object') {
      if (typeof raw.workspace === 'string' && raw.workspace) {
        db = { active: raw.workspace, spaces: { [raw.workspace]: raw } }
      } else if (Array.isArray(raw.connectors)) {
        // 兼容旧版尚未绑定工作空间但已保存过连接器的配置
        pendingConnectors = raw.connectors.filter((id) => typeof id === 'string')
      }
    } else {
      throw new Error('invalid config shape')
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      try {
        copyFileSync(file, `${file}.corrupt.${Date.now()}`)
      } catch {
        // 忽略备份失败，仍优先保证宿主可启动
      }
      corruptWarning = `配置文件损坏，已备份并重置为空配置（原文件：${file}）`
      db = { active: '', spaces: {} }
    }
  }

  // 归一化连接器：旧版字符串数组会迁移成槽位映射，未知槽位被忽略。
  for (const space of Object.values(db.spaces)) {
    if (space && typeof space === 'object') {
      space.connectors = normalizeConnectors(space.connectors)
      delete space.users
    }
  }
  pendingConnectors = normalizeConnectors(pendingConnectors)

  const get = (path = db.active) => (path ? db.spaces[path] : undefined)
  const warning = () => corruptWarning

  function save(patch, path = db.active) {
    if (!path) throw new Error('请先选择工作空间')
    const existing = get(path)
    const initialConnectors = existing ? undefined : pendingConnectors
    const record = {
      repos: [],
      connectors: initialConnectors ?? {},
      daily: true,
      ...existing,
      ...patch,
      workspace: path,
    }
    record.connectors = normalizeConnectors(record.connectors)
    const next = { active: path, spaces: { ...db.spaces, [path]: record } }
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${randomUUID()}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
    db = next
    pendingConnectors = {}
    corruptWarning = ''
    return record
  }

  return { get, save, warning }
}
