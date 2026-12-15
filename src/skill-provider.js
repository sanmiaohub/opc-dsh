/**
 * 把包内 skills/ 下的 SKILL.md 注册进 DSH 技能注册表。
 *
 * runtime 层低于 project 层，所以工作空间里的同名技能可以覆盖这里。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { splitFrontmatter } from './frontmatter.js'

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
/** 第三方插件贡献的技能使用 custom 来源，等级与自定义技能目录一致。 */
const SKILL_SOURCE = 'custom'
const SKILL_RANK = 300

function parseSkillFile(file) {
  const raw = readFileSync(file, 'utf8')
  const parsed = splitFrontmatter(raw)
  if (!parsed.found) throw new Error(`${file} 缺少 YAML frontmatter`)
  const name = typeof parsed.meta.name === 'string' ? parsed.meta.name.trim() : ''
  const description = typeof parsed.meta.description === 'string' ? parsed.meta.description.trim() : ''
  if (!SKILL_NAME.test(name)) throw new Error(`${file} 的 name 非法：${name || '(空)'}`)
  if (description === '') throw new Error(`${file} 缺少 description`)
  return { name, description, content: parsed.body }
}

/**
 * 一个 provider 承载包内全部通用技能。
 * @param {string} skillsDir 包内 skills 目录绝对路径
 */
export function createSkillProvider(skillsDir) {
  const entries = []
  if (existsSync(skillsDir)) {
    for (const dir of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue
      const file = join(skillsDir, dir.name, 'SKILL.md')
      if (!existsSync(file)) continue
      entries.push(parseSkillFile(file))
    }
  }
  const providerName = 'opc-workbench'
  const candidate = (entry) => ({
    name: entry.name,
    description: entry.description,
    invocation: { modelInvocable: true, userInvocable: true },
    source: SKILL_SOURCE,
    provider: providerName,
    rank: SKILL_RANK,
    locator: entry.name,
  })

  return {
    name: providerName,
    list() {
      return Promise.resolve(entries.map(candidate))
    },
    get(skill) {
      const skillName = typeof skill === 'string' ? skill : skill?.name
      const hit = entries.find((entry) => entry.name === skillName)
      if (hit === undefined) return Promise.resolve(undefined)
      return Promise.resolve({
        name: hit.name,
        description: hit.description,
        invocation: { modelInvocable: true, userInvocable: true },
        source: SKILL_SOURCE,
        provider: providerName,
        content: hit.content,
      })
    },
  }
}
