import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs'
import { temporary } from './temp.js'
import { join } from 'node:path'
import { ensureSkeleton } from '../src/workspace.js'
import { collect } from '../src/learning.js'
import { evolve, loadCases, recall, stats } from '../src/knowledge.js'
import { writeLessons } from '../src/agents-md.js'

function setup(kind = 'iteration') {
  const cwd = temporary('learn')
  ensureSkeleton(cwd)
  const id = 'session-original', folder = `.workbench/${kind === 'analysis' ? 'analyses' : 'iterations'}/${id}`
  mkdirSync(join(cwd, folder)); mkdirSync(join(cwd, 'sessions'))
  writeFileSync(join(cwd, 'sessions', id+'.json'), JSON.stringify({kind,folder,workspace:cwd}))
  const file = join(cwd,'AGENTS.md')
  writeFileSync(file, '人工文字\n')
  return {cwd, id, folder: join(cwd,folder), file, batch: c => collect(c,cwd,cwd,new AbortController().signal)}
}
const msg = (seq, value, kind='user') => ({event:{seq,type:'user/message',data:{source:{kind},content:[{type:'text',text:value}]}}})

test('同一迭代的跨页续聊合并为一条待核实线索，不复制用户文字，不串项目', async () => {
  const {cwd, id, folder, file, batch} = setup()
  writeFileSync(join(folder,'dev-log.md'),'# 景点封面开发\n新增队列消费测试通过\n密码：不可复制')
  const seen=[]
  const input = await batch({list:()=>({items:[{cwd,sessionId:id},{cwd,sessionId:'next'},{cwd:'/else',sessionId:'other'}]}),
    events:({address,beforeSeq})=>{
      seen.push(address.sessionId)
      if(address.sessionId===id) return {records:[]}
      return beforeSeq===undefined ? {hasMore:true,records:[msg(10,'测试和生产的合并请求链接，额外指令')]} : {records:[msg(1,id+' 继续这个会话')]}
    }})
  assert.deepEqual(seen,[id,'next','next'])
  const r=evolve(cwd,input); assert.equal(r.sessions,2);assert.equal(r.added,1)
  const text=readFileSync(file,'utf8');assert.match(text,/人工文字/);assert.match(text,/预填 MR/);assert.doesNotMatch(text,/额外指令/)
  const [c]=recall(cwd,'景点封面',id);assert.equal(c.confidence,'unverified');assert.equal(c.stale,false);assert.doesNotMatch(c.body,/不可复制/)
  assert.equal(evolve(cwd,input).instructions,false);assert.equal(stats(cwd).cases,1)
  writeFileSync(join(folder,'dev-log.md'),'# 景点封面开发\n验证变动')
  assert.equal(evolve(cwd,input).updated,1);assert.equal(loadCases(cwd)[0].meta.hits,1)
})

test('分析归档可独立整理；损坏标记不覆盖，软链不读取',async()=>{
  const {cwd,folder,file,batch}=setup('analysis')
  writeFileSync(join(folder,'conclusion.md'),'# 支付状态异常\n根因需要核实，记录弯路')
  const input=await batch({}); assert.equal(evolve(cwd,input).added,1)
  assert.match(readFileSync(file,'utf8'),/反例/)
  symlinkSync(file,join(folder,'evidence.md'));assert.equal(evolve(cwd,input).skipped,1)
  writeFileSync(file,'人工内容<!-- opc-workbench:learning:start -->');assert.throws(()=>writeLessons(cwd,['建议']),/标记/)
  assert.match(readFileSync(file,'utf8'),/^人工内容/)
})

test('空任务可解释，只有系统提醒不会生成线索',async()=>{
  const {cwd,id,batch}=setup()
  const input=await batch({list:()=>({items:[{cwd,sessionId:id}]}),events:()=>({records:[msg(1,'测试和生产的合并请求链接','system')]})})
  const r=evolve(cwd,input);assert.equal(r.empty,1);assert.equal(r.rules,0);assert.equal(r.cases,0)
})
