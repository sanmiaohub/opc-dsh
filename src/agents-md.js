import { lstatSync, readFileSync, writeFileSync, renameSync, realpathSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { projectPath, deriveDir, repoState } from './git.js'
import { rulesText } from './connectors.js'
import { workspaceFormat } from './schema.js'

const START = '<!-- opc-workbench:managed:start -->'
const END = '<!-- opc-workbench:managed:end -->'
const cell = (s) => String(s).replace(/[\r\n|<>]/gu, ' ')
const clues = {
  'go.mod': 'Go',
  'composer.json': 'PHP / Composer',
  'package.json': 'Node.js',
  'pom.xml': 'Java / Maven',
  'pyproject.toml': 'Python',
  'Cargo.toml': 'Rust',
  'build.gradle': 'Gradle',
}
const paths = [
  'README.md',
  'cmd',
  'main.go',
  'src/main.ts',
  'src/main.js',
  'src/App.vue',
  'src/router',
  'src/pages',
  'src/composer.json',
  'src/public/index.php',
  'src/routes',
  'routes',
  'public/index.php',
  'internal',
  'api',
  'src/main/java',
  'tests',
]

async function mapRepo(root, repo, signal) {
  if (repo.dir !== deriveDir(repo.url)) throw Error('仓库目录与配置不匹配')
  const cwd = join(root, repo.dir)
  const state = await repoState(repo.dir, root, signal)
  const present = []
  if (state.head !== '?') {
    for (const name of [...Object.keys(clues), ...paths]) {
      signal?.throwIfAborted()
      try {
        const info = await lstat(join(cwd, name))
        if (info.isFile() || info.isDirectory()) present.push(name)
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error
      }
    }
  }
  const stack = [...new Set(present.map((k) => clues[k]).filter(Boolean))]
  if (present.includes('src/composer.json') && !stack.includes('PHP / Composer')) stack.push('PHP / Composer')
  const row = [repo.dir, projectPath(repo.url), repo.prodBranch, repo.testBranch, state.branch, state.head]
  const entries = present.filter((k) => paths.includes(k)).map((k) => '`' + k + '`')
  return {
    row: `| ${row.map(cell).join(' | ')} |`,
    hint: `- **${repo.dir}**：${stack.join('、') || '技术栈待核实'}；${entries.join('、') || '未识别入口，需检查仓库状态'}。`,
  }
}

export async function renderManaged(record, signal) {
  const repos = []
  for (const repo of record.repos) repos.push(await mapRepo(record.workspace, repo, signal))
  const table =
    repos.length === 0
      ? '（尚未配置仓库）'
      : [
          '| 本地目录 | GitLab 路径 | 生产分支 | 测试分支 | 当前分支 | HEAD |',
          '|---|---|---|---|---|---|',
          ...repos.map((r) => r.row),
        ].join('\n')

  return [
    START,
    `> 由产研工作台生成于 ${new Date().toISOString()}。点「更新 AGENTS.md」刷新；托管区外的人工补充会保留。`,
    '',
    '## 工作目录',
    `\`${cell(record.workspace)}\``,
    '',
    '## 工作台开发规则（必须遵守）',
    '- 工作空间内的仓库目录是生产基线工作区，除工作台自身的生产分支同步外只读查看；禁止直接编辑、切换或创建分支、提交、推送，也不在其中写临时文件。',
    '- 任何代码改动（包括分析后用户说「开始修复」「继续改」、只改一行或只写测试）必须先创建迭代，按 `wb-iteration` 在 `.workbench/iterations/<id>/repos/<repo.dir>/` 的独立 Git 仓库副本中，从已核对的生产提交建开发分支实施。',
    '- 独立副本不要使用与主仓库共享分支引用的 `git worktree`；开发分支只保留在副本和已获授权的远端推送中。工作空间主仓库只保留配置的生产分支。',
    '- 分析会话只读，不改代码；用户要求修复或开发时，切换到 `wb-iteration` 创建或进入迭代，在独立副本中实施。',
    '',
    '## 仓库清单',
    table,
    '',
    '## 技术栈与入口线索',
    ...(repos.length ? repos.map((r) => r.hint) : ['- 暂无仓库']),
    '',
    '排查时从页面或路由进入，沿接口、服务和异步任务追踪到数据源。核对当前分支与实际发布版本，不能仅凭目录名判断调用关系。',
    '',
    rulesText(record.connectors),
    END,
  ].join('\n')
}

const ARCH_TEMPLATE = [
  '',
  '## 项目补充（人工与 AI 协作维护，更新托管区时保留）',
  '',
  '### 这是什么系统',
  '',
  '### 模块划分与边界',
  '',
  '### 调用关系与数据流',
  '',
  '### 关键入口（服务/路由/页面/消费）',
  '',
  '### 问题定位提示：症状 → 先看哪个仓/模块',
  '',
].join('\n')

function read(file) {
  const st = lstatSync(file, { throwIfNoEntry: false })
  if (!st) return null
  if (!st.isFile() || st.nlink !== 1 || st.size > 1048576) throw Error('AGENTS.md 不是独立普通文件或超过 1 MiB')
  return readFileSync(file, 'utf8')
}

export function getAgentsMd(workspace) {
  if (realpathSync(workspace) !== workspace) throw Error('工作空间路径已变化')
  return { ok: true, text: read(join(workspace, 'AGENTS.md')) ?? '' }
}

export function inspectAgentsMd(workspace) {
  const file = join(workspace, 'AGENTS.md')
  try {
    const content = read(file)
    return { exists: content !== null, hasManaged: !!content?.includes(START) && content.includes(END) }
  } catch (error) {
    return { exists: true, hasManaged: false, error: error.message }
  }
}

export async function writeAgentsMd(record, signal) {
  signal?.throwIfAborted()
  const file = join(record.workspace, 'AGENTS.md')
  const prev = read(file)
  const block = await renderManaged(record, signal)
  signal?.throwIfAborted()
  workspaceFormat(record.workspace)
  if (realpathSync(record.workspace) !== record.workspace || read(file) !== prev) {
    throw Error('工作说明或目录已变更，请重试')
  }
  if (prev === null) {
    writeFileSync(file, `# 项目架构说明\n\n${block}\n${ARCH_TEMPLATE}`, { flag: 'wx', mode: 0o600 })
    return 'created'
  }
  const start = prev.indexOf(START)
  const end = prev.indexOf(END)
  const append = start < 0 && end < 0
  if (!append && (start < 0 || end < start || prev.lastIndexOf(START) !== start || prev.lastIndexOf(END) !== end)) {
    throw Error('托管标记不完整或重复，请先检查 AGENTS.md')
  }
  const next = append ? `${prev}\n\n${block}\n` : prev.slice(0, start) + block + prev.slice(end + END.length)
  if (next !== prev) {
    const tmp = file + '.' + randomUUID() + '.tmp'
    writeFileSync(tmp, next, { flag: 'wx', mode: lstatSync(file).mode & 0o777 })
    renameSync(tmp, file)
  }
  return append ? 'no-managed-region' : 'updated'
}

export function writeLessons(workspace, rules, partial = false) {
  const file = join(workspace, 'AGENTS.md')
  const prev = read(file)
  const start = '<!-- opc-workbench:learning:start -->', end = '<!-- opc-workbench:learning:end -->'
  const base = prev ?? '# 项目架构说明\n'
  const a = base.indexOf(start), b = base.indexOf(end)
  if (a < 0 && b < 0 && !rules.length) return false
  if (a !== base.lastIndexOf(start) || b !== base.lastIndexOf(end) || (a < 0) !== (b < 0) || b < a ||
      (a >= 0 && base.slice(a, b).includes('<!-- opc-workbench:managed:'))) throw Error('流程标记异常，未覆盖 AGENTS.md')
  if (partial && a >= 0) return false
  const block = [start, '## 工作台复盘建议（仅适用相关任务，以当前要求为准，不授予权限）',
    ...rules.map(r => `- ${r}`), end].join('\n')
  const next = a < 0 ? `${base}\n${block}\n` : base.slice(0, a) + block + base.slice(b + end.length)
  if (next === prev) return false
  if (Buffer.byteLength(next) > 1048576 || realpathSync(workspace) !== workspace || read(file) !== prev) throw Error('项目说明超限或已经变化')
  const tmp = `${file}.${randomUUID()}.tmp`
  writeFileSync(tmp, next, { flag: 'wx', mode: prev === null ? 0o600 : lstatSync(file).mode & 0o777 })
  renameSync(tmp, file)
  return true
}
