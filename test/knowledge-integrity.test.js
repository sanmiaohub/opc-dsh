import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, writeFileSync, linkSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { ensureSkeleton } from '../src/workspace.js'
import { distill, cite, recall, evolve, loadCases, loadPlaybooks, skillName, scanAsync, stats } from '../src/knowledge.js'
import { knowledgeAction, library } from '../src/library.js'
import { knowledgeJob } from '../src/jobs.js'

const base = { id:'pay', symptom:'支付延迟', rootCause:'队列积压', confidence:'verified', evidence:['code:example.txt:1'], body:'检查队列' }
const read = p => readFileSync(p, 'utf8')
function fixture() {
  const cwd = temporary('knowledge-integrity')
  ensureSkeleton(cwd)
  const code = join(cwd,'example.txt'), index = join(cwd,'.workbench/INDEX.md')
  const skill = join(cwd,'.dsh/skills',skillName('pay'),'SKILL.md')
  writeFileSync(code,'first\n')
  const { file } = distill(cwd,base)
  for (const id of ['s1','s2']) recall(cwd,base.symptom,id)
  assert.equal(evolve(cwd).created,1)
  for (const id of ['t1','t2','t3']) assert.ok(cite(cwd,'pay',id).ok)
  assert.equal(evolve(cwd).promoted,1)
  return { cwd, code, index, file, skill }
}

test('索引冲突与中途写入失败均保留原案和派生物，不残留替代案', () => {
  for (const failLate of [false,true]) {
    const {cwd,index,file,skill} = fixture()
    const book = loadPlaybooks(cwd)[0].file
    if (failLate) linkSync(skill,join(cwd,'another.md'))
    else appendFileSync(index,'人工备注')
    const paths = [file,book,index,skill], before = paths.map(read)
    const result = distill(cwd,{...base,id:'fresh',rootCause:'其他原因',supersedes:'pay'})
    assert.equal(result.ok,false)
    assert.deepEqual(paths.map(read),before)
    assert.deepEqual(loadCases(cwd).map(c=>c.slug),['pay'])
  }
})

test('拒绝同 ID 不同症状；重复沉淀保留命中，实质改动后重新累计', () => {
  const {cwd,skill} = fixture()
  assert.equal(distill(cwd,{...base,symptom:'库存不同步'}).ok,false)
  assert.ok(distill(cwd,base).ok)
  assert.equal(loadCases(cwd)[0].meta.hits,2)
  assert.equal(loadPlaybooks(cwd)[0].meta.citations,3)
  assert.ok(distill(cwd,{...base,body:'修订队列排查步骤'}).ok)
  assert.equal(existsSync(skill),false)
  assert.equal(loadCases(cwd)[0].meta.hits,0)
  assert.equal(loadPlaybooks(cwd)[0].meta.citations,0)
  assert.equal(cite(cwd,'pay','t4').ok,false)
  for (const id of ['s1','s2']) assert.equal(recall(cwd,base.symptom,id)[0].playbook,null)
  assert.equal(evolve(cwd).promoted,0)
  assert.equal(cite(cwd,'pay','t1').citations,1)
})

test('人工编辑标记进入知识库快照，清空旧命中', () => {
  const {cwd} = fixture()
  knowledgeAction(cwd,{id:'case:pay',action:'edit',body:'人工复核中'})
  const item = library(cwd).find(r=>r.id==='case:pay')
  assert.ok(item.userEdited)
  assert.equal(item.hits,0)
})

test('替代原案立即停用手册和领域技能，不等到下一次整理', () => {
  const {cwd,skill} = fixture()
  assert.ok(distill(cwd,{...base,id:'fresh',rootCause:'其他原因',supersedes:'pay'}).ok)
  assert.equal(existsSync(skill),false)
  assert.equal(loadPlaybooks(cwd)[0].meta.active,false)
})

for (const action of ['cite','recall','evolve']) test(`${action} 实时检查证据漂移且不跨轮缓存`, async () => {
  const {cwd,code,skill} = fixture()
  assert.ok((await knowledgeJob(cwd,'evolve')).ok)
  writeFileSync(code,'other\n')
  if (action === 'cite') assert.equal(cite(cwd,'pay','more').ok,false)
  if (action === 'recall') {
    const [hit] = recall(cwd,base.symptom,'more')
    assert.ok(hit.stale)
    assert.equal(hit.confidence,'unverified')
    assert.equal(hit.playbook,null)
    assert.equal(hit.skill,null)
  }
  if (action === 'evolve') assert.equal((await knowledgeJob(cwd,'evolve')).drifted,1)
  assert.equal(existsSync(skill),false)
  assert.equal(loadPlaybooks(cwd)[0].meta.active,false)
  assert.ok(distill(cwd,base).ok)
  assert.equal(loadCases(cwd)[0].meta.hits,0)
})

test('匿名召回不计晋升次数，旧计数缺少独立会话也不能生成手册', () => {
  const cwd = temporary('no-session'); ensureSkeleton(cwd)
  writeFileSync(join(cwd,'example.txt'),'first\n')
  const {file} = distill(cwd,base)
  recall(cwd,base.symptom); recall(cwd,base.symptom)
  assert.equal(loadCases(cwd)[0].meta.hits,0)
  writeFileSync(file,read(file).replace('hits: 0','hits: 2'))
  assert.equal(loadCases(cwd)[0].meta.hits,2)
  assert.equal(evolve(cwd).created,0)
})

test('异步整理分批让出事件循环，保留期间人工修改，支持取消', async () => {
  const {cwd,index} = fixture()
  for (let i=0;i<100;i++) writeFileSync(join(cwd,`.workbench/cases/item${i}.md`),`---\nid: item${i}\n---\n示例`)
  const pending = scanAsync(cwd,'evolve')
  appendFileSync(index,'人工注释')
  const result = await pending
  assert.equal(result.ok,false)
  assert.match(result.message,/索引已变化/)
  assert.match(read(index),/人工注释/)
  const controller = new AbortController()
  const statsJob = scanAsync(cwd,'stats',undefined,controller.signal)
  controller.abort()
  await assert.rejects(statsJob,{name:'AbortError'})
  assert.deepEqual(await knowledgeJob(cwd,'stats'),stats(cwd))
})
