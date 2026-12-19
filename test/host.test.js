import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, realpathSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createWorkbench, route } from '../index.js'
import { dueDay } from '../src/jobs.js'

function fixture(t) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(),'opc-host-')))
  const root = join(tmp,'store'), a=join(tmp,'a'), b=join(tmp,'b')
  mkdirSync(a);mkdirSync(b)
  const agents=new Map(), dispose=[]
  const ctx={
    on(){}, effect(fn){dispose.push(fn())}, agents:{list:()=>[]},
    workspaceRegistry:{async resolveByPath(path){return {id:path}}},
    workingDirectory:{get:s=>s.cwd},
    sessionController:{
      async list(){return {items:[]}},
      async create({workspaceId,agentPreset}) {
        assert.equal(agentPreset,'standard')
        const id=randomUUID(), tools=new Map(), sections=[]
        const agent={id,tools,sections,session:{cwd:workspaceId},ctx:{inject(_,fn){return {dispose:fn(this)}},tools:{register:d=>tools.set(d.name,d)},systemPrompt:{section:s=>sections.push(s)}}}
        agents.set(id,agent);return {sessionId:id}
      },async resolveAgent(id){return {agent:agents.get(id)}}, async rename(){},
      async prompt({sessionId,content}){agents.get(sessionId).prompt=content[0].text;return {accepted:true}},
    }
  }
  const host=createWorkbench(ctx,root)
  t.after(async()=>{await host.close();for(const d of dispose)await d();assert.equal(realpathSync(tmp),tmp);assert.ok(tmp.startsWith(join(realpathSync(tmpdir()),'opc-host-')));rmSync(tmp,{recursive:true})})
  const call=(method,args,workspace='')=>host.invoke({method,args,workspace})
  return {host,call,a,b,agents}
}

test('工作空间隔离、草稿过期与原生会话绑定',async t=>{
  const {a,b,call,agents}=fixture(t)
  assert.equal((await call('snapshot')).configured,false)
  await call('setWorkspace',a)
  for(const path of ['.dsh/skills','.workbench/knowledge/runtime.json','.workbench/iterations']) assert.ok(existsSync(join(a,path)))
  await call('setConnectors',{ 'prod.db': 'llxfd_mysql_prod', 'prod.log': 'llxdf_elasticsearch' },a)
  const task=await call('newAnalysis','核对订单',a)
  const first=agents.get(task.sessionId)
  assert.equal(first.prompt,'核对订单');assert.match(first.sections[0].text,/llxfd_mysql_prod/)
  assert.doesNotMatch(first.sections[0].text,/测试数据库：/)
  assert.ok(existsSync(join(a,task.folder)))
  const next=await call('newIteration','创建迭代',a)
  assert.notEqual(task.sessionId,next.sessionId)
  assert.match(agents.get(next.sessionId).sections[0].text,/wb-iteration/)
  await call('setWorkspace',b,a)
  await assert.rejects(call('newAnalysis','旧草稿',a),/刷新/)
  assert.deepEqual((await call('snapshot')).connectors,{})
  assert.equal(first.tools.has('wb_distill'),false)
  assert.equal(first.tools.has('wb_recall'),false)
  assert.equal((await call('getIndex',undefined,b)).text,'')
  await call('setWorkspace',a,b)
  assert.equal((await call('snapshot')).v2.migration.ready,true)
  for (const method of ['migrateKnowledge','setEvidence','restoreKnowledge','factAction','factHistory','consolidateNow','reviewAction','knowledgeAction','feedback']) {
    await assert.rejects(call(method,{},a),/未知|无效|不支持/)
  }
})
test('北京时间 02:00 边界、关闭开关与手动整理独立',async t=>{
  const {host,call,a}=fixture(t)
  assert.equal(dueDay(Date.parse('2026-12-15T17:59Z')),'')
  assert.equal(dueDay(Date.parse('2026-12-15T18:00Z')),'2026-12-16')
  await call('setWorkspace',a);await call('setDaily',false,a)
  await host.tick(Date.parse('2032-12-15T18:00Z'))
  assert.equal((await call('snapshot')).lastEvolution,undefined)
  await call('setDaily',true,a);await host.tick(Date.parse('2032-12-15T18:00Z'))
  const s=await call('snapshot')
  assert.equal(s.lastDay,'2032-12-16')
  assert.equal(s.v2.runtime.calls,0)
})
test('页面请求：所有者、JSON 和分块中文',async()=>{
  const {handler}=route(async x=>x.args)
  const data=Buffer.from(JSON.stringify({method:'newAnalysis',args:'中文'}))
  const req={method:'POST',headers:{'content-type':'application/json'},async *[Symbol.asyncIterator](){yield data.subarray(0,-3);yield data.subarray(-3)}}
  const res={writeHead(n){this.status=n},end(t){this.body=JSON.parse(t)}}
  await handler(req,res);assert.equal(res.status,403)
  await handler(req,res,{principal:{kind:'owner'}});assert.equal(res.body.result,'中文')
})
