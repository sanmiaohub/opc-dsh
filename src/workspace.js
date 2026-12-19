/**
 * 工作空间初始化。
 *
 * 选定目录时立即建好 .workbench/ 与 .dsh/skills/ 骨架，让用户马上看到结构，
 * 也避免整理流程首次写技能时缺父目录。
 * AGENTS.md 等到首次拉取成功后再生成。
 */
import { existsSync, mkdirSync, statSync, accessSync, constants, realpathSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceFormat, registerWorkspace } from './schema.js'

/** 校验工作空间目录：必须存在、是目录、可写。不存在不自动创建。 */
export function validateWorkspace(path) {
  if (typeof path !== 'string' || path.trim() === '') {
    return { ok: false, message: '请填写工作空间目录' }
  }
  const abs = path.trim()
  if (!abs.startsWith('/')) {
    return { ok: false, message: '请填写绝对路径' }
  }
  if (!existsSync(abs)) {
    return { ok: false, message: '目录不存在' }
  }
  if (!statSync(abs).isDirectory()) {
    return { ok: false, message: '不是目录' }
  }
  try {
    accessSync(abs, constants.W_OK | constants.X_OK)
    return { ok: true, path: realpathSync(abs) }
  } catch { return { ok: false, message: '工作空间不可写' } }
}

/** 建 .workbench/ 与 .dsh/skills/ 骨架。幂等。 */
export function ensureSkeleton(workspace) {
  workspaceFormat(workspace)
  const created = []
  const dirs = [
    join(workspace, '.workbench'),
    ...['analyses', 'iterations'].map(name => join(workspace, '.workbench', name)),
    join(workspace, '.dsh'),
    join(workspace, '.dsh', 'skills'),
  ]
  for (const dir of dirs) {
    const info = lstatSync(dir, {throwIfNoEntry:false})
    if (info && !info.isDirectory()) throw new Error(`不是普通目录：${dir}`)
    if (!info) {
      mkdirSync(dir, { mode: 0o700 })
      created.push(dir)
    }
  }
  const marker = registerWorkspace(workspace)
  if (marker) created.push(marker)
  return created
}
