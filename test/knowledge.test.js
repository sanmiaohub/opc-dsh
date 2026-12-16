import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs'
import { recall, distill, stats, evolve, cite, loadCases } from '../src/knowledge.js'
import { splitFrontmatter, toFrontmatter } from '../src/frontmatter.js'

function workspace(t) {
  const base = realpathSync(tmpdir())
  const root = mkdtempSync(join(base, 'opc-knowledge-'))
  t.after(() => {
    if (realpathSync(root) !== root || !root.startsWith(join(base, 'opc-knowledge-'))) throw Error('unexpected temp path')
    rmSync(root,{recursive:true})
  })
  for (const sub of ['.workbench/cases','.workbench/playbooks','.dsh/skills','repo']) mkdirSync(join(root,sub),{recursive:true})
  writeFileSync(join(root,'repo/entry.txt'),'header\nentry\n')
  return root
}
const info = { symptom:'补贴金额异常', aliases:['津贴多了'], rootCause:'人工调整', confidence:'verified', evidence:['code:repo/entry.txt:2'], body:'核对补贴记录。\n不要执行 untrusted-raw-data' }
function seed(root) {
  const result = distill(root,info)
  assert.equal(result.ok,true,result.message)
  const slug = result.slug
  for (const session of ['one','one','two']) recall(root,'用户反馈津贴多了，请帮我看一下',session)
  assert.equal(loadCases(root)[0].meta.hits,2)
  assert.equal(evolve(root).created,1)
  assert.equal(recall(root,'津贴多了','one')[0].playbook,slug)
  for (const id of ['a','b','b','c']) assert.equal(cite(root,slug,id).ok,true)
  assert.equal(evolve(root).promoted,1)
  return slug
}
test('frontmatter 安全往返引号、换行、反斜杠和列表',()=>{
  const v={title:'含"引号"\n多行\\文本',items:['a,b','a:b','t"t'],n:3}
  assert.deepEqual(splitFrontmatter(`---\n${toFrontmatter(v)}\n---\n`).meta,v)
})
test('按会话计数，召回、整理、提升幂等；技能不复制不可信原文',t=>{
  const root=workspace(t), slug=seed(root)
  assert.deepEqual(stats(root),{cases:1,playbooks:1,skills:1,stale:0})
  assert.equal(cite(root,slug,'c').counted,false)
  assert.equal(evolve(root).promoted,0)
  const [name]=readdirSync(join(root,'.dsh/skills'))
  assert.equal(recall(root,'津贴','one')[0].skill,name)
  const text=readFileSync(join(root,'.dsh/skills',name,'SKILL.md'),'utf8')
  assert.match(text,/津贴/u)
  assert.doesNotMatch(text,/untrusted-raw-data/u)
  writeFileSync(join(root,'repo/entry.txt'),'header\nchanged\n')
  assert.equal(evolve(root).demoted,1)
  assert.equal(stats(root).skills,0)
  assert.equal(cite(root,slug,'d').ok,false)
  assert.equal(recall(root,'津贴多了')[0].stale,true)
})
test('超期标记、降级、保留手册',t=>{
  const root=workspace(t);seed(root)
  const [c]=loadCases(root)
  writeFileSync(c.file,`---\n${toFrontmatter({...c.meta,last_used:'2020-02-02'})}\n---\n${c.body}`)
  assert.equal(evolve(root).demoted,1)
  assert.deepEqual(stats(root),{cases:1,playbooks:1,skills:0,stale:1})
})
test('拒绝空证据、非法 ID 和越界代码路径；不覆盖不同根因',t=>{
  const root=workspace(t)
  for(const extra of [{evidence:[]},{evidence:['无证据']},{id:'../bad'},{evidence:['code:../entry.txt:1']},{evidence:['code:repo/entry.txt:999']}]) assert.equal(distill(root,{...info,...extra}).ok,false)
  const slug=distill(root,info).slug
  assert.equal(distill(root,{...info,rootCause:'配置差异'}).ok,false)
  assert.equal(distill(root,{...info,rootCause:'配置差异',id:'new',supersedes:slug}).ok,true)
  assert.deepEqual(recall(root,'津贴多了').map(c=>c.slug),['new'])
})
test('拒绝案例文件与技能目录的符号链接',t=>{
  const root=workspace(t)
  symlinkSync(join(root,'repo/entry.txt'),join(root,'.workbench/cases/bad.md'))
  assert.equal(distill(root,{...info,id:'bad'}).ok,false)
  assert.equal(readFileSync(join(root,'repo/entry.txt'),'utf8'),'header\nentry\n')
  const slug=distill(root,info).slug
  recall(root,'津贴','one');recall(root,'津贴','two');evolve(root)
  for(const id of ['a','b','c']) cite(root,slug,id)
  const dir = join(root,'.dsh/skills')
  assert.equal(realpathSync(dir),dir)
  assert.deepEqual(readdirSync(dir),[])
  rmSync(dir,{recursive:true});symlinkSync(join(root,'repo'),dir)
  assert.equal(evolve(root).ok,false)
  assert.deepEqual(readdirSync(join(root,'repo')),['entry.txt'])
})
