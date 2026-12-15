import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const pulling = new Set()
const segment = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u

// GitLab SSH URI 与 scp 简写。不要把地址当作文件路径，保留全部命名空间。
export function projectPath(url) {
  const value = typeof url === 'string' ? url.trim().replace(/\/+$/u, '') : ''
  const uri = /^ssh:\/\/(?:[\w.-]+@)?[\w][\w.-]*(?::(\d{1,5}))?\/(.+)$/u.exec(value)
  const scp = /^[\w][\w.-]*@[\w][\w.-]*:(.+)$/u.exec(value)
  const path = (uri?.[2] ?? scp?.[1] ?? '').replace(/\.git$/u, '')
  if ((uri?.[1] && (+uri[1] < 1 || +uri[1] > 65535)) || !path.includes('/') ||
      !path.split('/').every(part => segment.test(part) && !part.endsWith('.'))) {
    throw new Error('请填写有效的 GitLab SSH 仓库地址（含分组和仓库名）')
  }
  return path
}

export function deriveDir(url) {
  return projectPath(url).replaceAll('/', '-')
}

export function isSshUrl(url) {
  try { projectPath(url); return true } catch { return false }
}

async function git(cwd, args, timeout = 120000) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) delete env[key]
  if (!env.GIT_SSH_COMMAND && !env.GIT_SSH) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=15'
  try {
    const result = await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, timeout, maxBuffer: 1024 * 1024 })
    return result.stdout.trim()
  } catch (error) {
    const detail = error.killed ? 'Git 操作超时' : error.code === 'ENOENT' ? '找不到 git 或工作目录' :
      error.stderr?.trim().split('\n').slice(-3).join(' ').slice(0, 400) || 'Git 操作失败'
    throw new Error(detail, { cause: error })
  }
}

async function validateBranch(cwd, name, role) {
  if (typeof name === 'string' && name && !name.startsWith('-') && name !== 'HEAD' && !name.startsWith('refs/')) {
    try { await git(cwd, ['check-ref-format', `refs/heads/${name}`]); return }
    catch (error) { if (error.cause?.code !== 1) throw error }
  }
  throw new Error(`${role}分支名称无效，请填写分支短名`)
}

export async function checkBranches(url, prodBranch, testBranch, cwd) {
  const errorResult = { ok: false, prod: false, test: false }
  try {
    projectPath(url)
    await validateBranch(cwd, prodBranch, '生产')
    await validateBranch(cwd, testBranch, '测试')
    const prodRef = `refs/heads/${prodBranch}`
    const testRef = `refs/heads/${testBranch}`
    const output = await git(cwd, ['ls-remote', '--heads', '--', url.trim(), prodRef, testRef], 30000)
    const refs = new Set(output.split('\n').map(line => line.split('\t')[1]))
    const prod = refs.has(prodRef), test = refs.has(testRef)
    const missing = []
    if (!prod) missing.push(`生产分支 ${prodBranch}`)
    if (!test) missing.push(`测试分支 ${testBranch}`)
    return { ok: prod && test, prod, test, kind: missing.length ? 'missing-branch' : 'ok',
      message: missing.length ? `不存在：${missing.join('、')}` : '' }
  } catch (error) {
    if (error.cause?.code === 128) return { ...errorResult, kind: 'unreachable', message: '仓库无法访问，请检查地址、SSH 权限和网络' }
    return { ...errorResult, kind: 'check-failed', message: error.message }
  }
}

async function stat(path) {
  try { return await lstat(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

// 禁止让 git -C 向上误认父仓库，也不接管其它仓库的关联工作树。
async function checkoutExists(target) {
  const info = await stat(target)
  if (!info) return false
  if (!info.isDirectory() || !(await stat(join(target, '.git')))?.isDirectory() ||
      await realpath(await git(target, ['rev-parse', '--show-toplevel'])) !== target) {
    throw new Error('目标目录已占用或并非独立的 Git 仓库，未修改')
  }
  return true
}

async function cleanProduction(target, url, branch) {
  if (await git(target, ['config', '--local', '--get-all', 'remote.origin.url']) !== url) throw new Error('目标仓库的 origin 不匹配，未更新')
  if (await git(target, ['branch', '--show-current']) !== branch) throw new Error(`当前不是生产分支 ${branch}，未切换分支或更新`)
  if (await git(target, ['status', '--porcelain', '--untracked-files=normal'])) throw new Error('仓库有未提交改动，未更新')
}

async function pull(url, prod, target, root) {
  const exists = await checkoutExists(target)
  let message = '已克隆'
  if (exists) {
    await cleanProduction(target, url, prod)
    // 更新浅克隆时不要再加 --depth=1，否则新增提交与本地 HEAD 间的祖先关系会丢失。
    await git(target, ['fetch', '--no-tags', '--no-recurse-submodules', 'origin', `refs/heads/${prod}`])
    const next = await git(target, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])
    await cleanProduction(target, url, prod)
    if (await git(target, ['rev-parse', 'HEAD']) === next) message = '已是最新'
    else {
      try { await git(target, ['merge-base', '--is-ancestor', 'HEAD', next]) }
      catch { throw new Error('本地生产分支领先或已分叉，无法快进，已保留本地提交') }
      await git(target, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', next])
      message = '已快进更新'
    }
  } else {
    await git(root, ['clone', '--depth', '1', '--single-branch', '--branch', prod, '--', url, target], 300000)
    if (await git(target, ['branch', '--show-current']) !== prod) throw new Error('检出结果不是指定的生产分支，请检查远端分支')
  }
  return { ok: true, message, commit: await git(target, ['rev-parse', '--short', 'HEAD']) }
}

export async function pullRepo(url, prodBranch, dir, workspace) {
  try {
    if (dir !== deriveDir(url) || !isAbsolute(workspace)) throw new Error('仓库目录或工作空间不匹配')
    const root = await realpath(workspace)
    const target = join(root, dir)
    await validateBranch(root, prodBranch, '生产')
    if (pulling.has(target)) throw new Error('该仓库正在拉取，请稍候')
    pulling.add(target)
    try { return await pull(url.trim(), prodBranch, target, root) }
    finally { pulling.delete(target) }
  } catch (error) { return { ok: false, message: error.message } }
}

export async function repoState(dir, workspace) {
  const unknown = { branch: '?', head: '?' }
  if (!segment.test(dir) || !isAbsolute(workspace)) return unknown
  try {
    const target = join(await realpath(workspace), dir)
    if (!await checkoutExists(target)) return unknown
    const [branch, head] = await Promise.all([git(target, ['branch', '--show-current']), git(target, ['rev-parse', '--short', 'HEAD'])])
    return { branch: branch || 'HEAD detached', head }
  } catch { return unknown }
}
