import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { normalizeConnectors } from './connectors.js'
import { formats } from './schema.js'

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
  let source = null, legacy = false, blocked = ''
  function readSource() {
    try { return readFileSync(file, 'utf8') }
    catch (err) { if (err.code === 'ENOENT') return null; throw err }
  }
  function assertWritable() {
    if (blocked) throw Error(blocked)
    if (readSource() !== source) throw Error('配置已被其他进程修改，请重启 DSH 后重试，未覆盖')
  }

  try {
    source = readSource()
    const raw = source === null ? {} : JSON.parse(source)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('invalid config shape')
    legacy = source !== null && !Object.hasOwn(raw, 'schemaVersion')
    const multi = raw.spaces && typeof raw.spaces === 'object' && !Array.isArray(raw.spaces)
    const plain = v => v && typeof v === 'object' && !Array.isArray(v)
    const invalidSpaces = multi && Object.entries(raw.spaces).some(([cwd, item]) =>
      !plain(item) || (item.workspace !== undefined && item.workspace !== cwd) ||
      (item.repos !== undefined && (!Array.isArray(item.repos) || item.repos.some(r => !plain(r)))))
    const unknownLegacy = legacy && !multi && Object.keys(raw).length &&
      typeof raw.workspace !== 'string' && !Array.isArray(raw.connectors)
    if (invalidSpaces || unknownLegacy || (source !== null && !legacy && (raw.schemaVersion !== formats.config || !multi))) {
      blocked = `配置格式不兼容（支持 v${formats.config}），请使用匹配版本的插件，未覆盖`
    } else if (multi) {
      db = { ...raw, active: typeof raw.active === 'string' ? raw.active : '', spaces: raw.spaces }
      if (!Object.hasOwn(db.spaces, db.active)) db.active = ''
    } else {
      if (typeof raw.workspace === 'string' && raw.workspace) {
        db = { active: raw.workspace, spaces: { [raw.workspace]: raw } }
      } else if (Array.isArray(raw.connectors)) {
        // 兼容旧版尚未绑定工作空间但已保存过连接器的配置
        pendingConnectors = raw.connectors.filter((id) => typeof id === 'string')
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      try {
        copyFileSync(file, `${file}.corrupt.${Date.now()}`)
        corruptWarning = `配置文件损坏，已备份并重置为空配置（原文件：${file}）`
      } catch { blocked = '配置损坏且无法备份，已停止写入' }
      db = { active: '', spaces: {} }
    }
  }

  // 归一化连接器：旧版字符串数组会迁移成槽位映射，未知槽位被忽略。
  for (const [path, space] of Object.entries(db.spaces)) {
    if (space && typeof space === 'object') {
      space.workspace ??= path
      space.repos ??= []
      space.connectors = normalizeConnectors(space.connectors)
      delete space.users
    }
  }
  pendingConnectors = normalizeConnectors(pendingConnectors)

  const get = (path = db.active) => (path && Object.hasOwn(db.spaces, path) ? db.spaces[path] : undefined)
  const warning = () => blocked || corruptWarning

  function save(patch, path = db.active, activate = true) {
    assertWritable()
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
    const next = { ...db, schemaVersion: formats.config, active: activate ? path : db.active, spaces: { ...db.spaces, [path]: record } }
    mkdirSync(root, { recursive: true, mode: 0o700 })
    if (legacy) writeFileSync(`${file}.pre-v${formats.config}.${randomUUID()}.bak`, source, { flag: 'wx', mode: 0o600 })
    const tmp = `${file}.${randomUUID()}.tmp`
    const serialized = JSON.stringify(next, null, 2)
    writeFileSync(tmp, serialized, { flag: 'wx', mode: 0o600 })
    assertWritable()
    renameSync(tmp, file)
    legacy = false
    source = serialized
    db = next
    pendingConnectors = {}
    corruptWarning = ''
    return record
  }

  return { get, save, list: () => Object.values(db.spaces), warning, assertWritable, format: () => blocked || corruptWarning || source === null ? null : legacy ? 0 : formats.config }
}
