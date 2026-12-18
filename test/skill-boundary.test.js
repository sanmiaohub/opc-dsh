import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createSkillProvider } from '../src/skill-provider.js'
import { renderManaged } from '../src/agents-md.js'
import { instructions } from '../src/sessions.js'

const skill = (name) => readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8')

test('迭代与分析技能明确代码改动必须走独立迭代副本', async () => {
  const iteration = skill('wb-iteration')
  const analysis = skill('wb-analysis')
  assert.match(iteration, /唯一允许改动代码的迭代开发流程/)
  assert.match(iteration, /禁止直接改工作空间仓库或切换其分支/)
  assert.match(iteration, /任何代码改动都必须走迭代/)
  assert.match(iteration, /\.workbench\/iterations\/<id>\/repos\/<repo\.dir>/)
  assert.match(iteration, /不要使用与工作空间主仓库共享分支引用的 `git worktree`/)
  assert.match(iteration, /主仓库只保留配置的生产分支/)
  assert.match(analysis, /只读问题分析技能/)
  assert.match(analysis, /用户要求修复或开发时必须先切换到 wb-iteration/)
  assert.match(analysis, /不得直接改工作空间主仓库/)

  const provider = createSkillProvider(new URL('../skills/', import.meta.url).pathname)
  const listed = await provider.list()
  assert.match(listed.find((item) => item.name === 'wb-iteration').description, /独立工作副本/)
  assert.match(listed.find((item) => item.name === 'wb-analysis').description, /只读/)
  const hit = await provider.get('wb-iteration')
  assert.match(hit.content, /硬性边界/)
})

test('任务说明与 AGENTS.md 托管区都注入强制迭代边界', async () => {
  const iteration = instructions({ kind: 'iteration', folder: '.workbench/iterations/task-1', connectors: {} })
  assert.match(iteration, /独立 Git 仓库副本/)
  assert.match(iteration, /禁止修改、切换或创建分支、提交、推送工作空间里的主仓库/)
  assert.match(iteration, /主仓库只保留生产分支/)
  const analysis = instructions({ kind: 'analysis', folder: '.workbench/analyses/task-1', connectors: {} })
  assert.match(analysis, /只读分析/)
  assert.match(analysis, /不得原地改工作空间主仓库/)
  assert.match(analysis, /调用 wb-iteration/)
  const agents = await renderManaged({ workspace: '/tmp/opc-workspace', repos: [], connectors: {} })
  assert.match(agents, /工作台开发规则（必须遵守）/)
  assert.match(agents, /禁止直接编辑、切换或创建分支、提交、推送/)
  assert.match(agents, /按 `wb-iteration`/)
  assert.match(agents, /独立 Git 仓库副本/)
  assert.match(agents, /不要使用与主仓库共享分支引用的 `git worktree`/)
  assert.match(agents, /主仓库只保留配置的生产分支/)
})
