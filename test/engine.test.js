import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { temporary } from './temp.js'
import { runReview } from '../src/engine.js'

function setup() {
  const cwd = temporary('engine')
  mkdirSync(join(cwd,'.workbench'))
  const requests = [], saved = [], steps = []
  const task = { id:'alpha', kind:'iteration', folder:'.workbench/iterations/alpha', sessions:[{
    id:'s1', users:['以后交付请先给结论','password: p4ss','隐私 a@b.com'], answers:['已完成开发，尚未上线'],
    toolStats:{ success:4, raw:'sensitive raw response' } }] }
  const state = () => JSON.parse(readFileSync(join(cwd,'.workbench/evolution/engine-state.json'),'utf8'))
  const output = p => ({ summary:'已核对开发结果', changes:[{type:'preference',title:'交付格式',text:'以后交付请先给结论',taskId:p.tasks[0].taskId,
    evidence:[p.tasks[0].rows[0].ref], certain:true, explicit:true }] })
  const model = (respond = output, reason = 'stop') => ({async *stream(req) {
    requests.push(req)
    const payload = JSON.parse(req.messages[0].content[0].text)
    const raw = JSON.stringify(respond(payload))
    yield {type:'reasoning-delta',text:'not output'}
    yield {type:'text-delta',text:raw.slice(0,10)}
    yield {type:'text-delta',text:raw.slice(10)}
    yield {type:'block-end',block:{type:'text',text:raw}}
    yield {type:'usage',usage:{inputTokens:65,outputTokens:20}}
    yield {type:'finish',reason:{kind:reason}}
  }})
  const options = { cwd, llm:model(), batch:{tasks:[task],skipped:0}, settings:{provider:'mock',model:'fake',limit:20,auto:true},
    progress:s => steps.push(s), save:async r => {saved.push(r);return {id:'review-'+saved.length}} }
  return {options, task, requests, saved, steps, model, output, state}
}

test('原生无工具调用；脱敏、用量、材料变化、已保存任务不重复',async()=>{
  const {options,task,requests,saved,steps,state}=setup()
  task.sessions[0].userSeqs = [27, 38, 48]
  const dir=join(options.cwd, task.folder)
  mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'dev-log.md'),'新增任务消费者\n令牌: do-not-leak')
  await runReview(options)
  const req=requests[0], text=req.messages[0].content[0].text
  assert.equal(req.tools,undefined);assert.equal(req.model,'fake');assert.equal(req.provider,'mock');assert.ok(req.signal)
  assert.match(text,/新增任务消费者/);assert.match(text,/dev-log.md:L1/);assert.match(text,/#user:seq-27/);assert.doesNotMatch(text,/p4ss|a@b|sensitive raw|do-not-leak/)
  assert.equal(saved[0].changes[0].explicit,true);assert.equal(saved[0].auto,true);assert.deepEqual(saved[0].usage,{inputTokens:65,outputTokens:20})
  assert.match((await runReview(options)).message,/未调用/);assert.equal(requests.length,1)
  task.sessions[0].answers.push('新证据');await runReview(options);assert.equal(requests.length,2)
  assert.equal(state().calls,2);assert.equal(state().outputTokens,40);assert.ok(steps.length>2)
})

test('深度复盘跨任务并读取知识反馈、独立于增量标记', async()=>{
  const {options,requests}=setup()
  options.batch.tasks.push({id:'beta',kind:'analysis',sessions:[{id:'s2',users:['请核对原因'],answers:[]}]})
  options.library=[{title:'历史案例',feedback:{invalid:1}}];options.previous=[{summary:'之前的结论'}]
  await runReview({...options,deep:true});const raw=requests[0].messages[0].content[0].text
  assert.match(raw,/历史案例/);assert.match(raw,/invalid/);assert.match(raw,/之前的结论/);assert.equal(JSON.parse(raw).tasks.length,2)
  await runReview({...options,deep:true});assert.equal(requests.length,1)
  options.library[0].feedback.invalid++;await runReview({...options,deep:true});assert.equal(requests.length,2)
  await runReview(options);assert.equal(requests.length,4)
})

test('伪造引用、截断回复和保存失败均不推进增量标记；失败计入上限',async()=>{
  const {options,model,output,requests,state,saved}=setup()
  options.settings.limit=3
  await assert.rejects(runReview({...options,llm:model(p=>{const r=output(p);r.changes[0].evidence=['unknown'];return r})}),/依据/)
  await assert.rejects(runReview({...options,llm:model(output,'max-tokens')}),/未正常/)
  await assert.rejects(runReview({...options,save:async()=>{throw Error('写入失败')}}),/写入失败/)
  assert.match((await runReview(options)).message,/上限/);assert.equal(requests.length,3);assert.equal(saved.length,0);assert.deepEqual(state().marks,{})
})

test('答复不能冒充用户偏好；拒绝含秘密的模型输出',async()=>{
  const {options,model,output,saved}=setup()
  await assert.rejects(runReview({...options,llm:model(p=>({...output(p),summary:'api_key: sensitive'}))}),/不合规/)
  await runReview({...options,llm:model(p=>{const r=output(p);r.changes[0].evidence=['alpha/s1#answer:1'];return r})})
  assert.equal(saved[0].changes[0].explicit,false)
})

test('缺失确定性判断、字符串和不确定项均被过滤，不影响同批有效建议',async()=>{
  const {options,model,output,saved}=setup()
  await runReview({...options,llm:model(p=>{
    const r=output(p)
    r.changes=[undefined,'true',false,true].map(certain=>({...r.changes[0],certain}))
    return r
  })})
  assert.equal(saved[0].rejected,3)
  assert.equal(saved[0].changes.length,1)
})

test('取消和并发：不写入未完成结果，后续可重试',async()=>{
  const {options,saved}=setup(), abort=new AbortController()
  const running=runReview({...options,signal:abort.signal,llm:{async *stream(){abort.abort();yield {type:'text-delta',text:'x'}}}})
  await assert.rejects(runReview(options),/正在复盘/);await assert.rejects(running,{name:'AbortError'})
  assert.equal(saved.length,0);await runReview(options);assert.equal(saved.length,1)
})

test('拒绝跨目录、复盘状态软链，空任务不开销模型', async()=>{
  const {options,requests}=setup()
  assert.match((await runReview({...options,batch:{tasks:[]}})).message,/暂无/)
  await assert.rejects(runReview({...options,batch:{tasks:[{id:'a',kind:'iteration',folder:'../b'}]}}),/目录/)
  symlinkSync(join(options.cwd,'elsewhere'), join(options.cwd,'.workbench/evolution/engine-state.json'))
  await assert.rejects(runReview(options),/状态/);assert.equal(requests.length,0)
})

test('深度标记涵盖知识正文、核实状态与人工处置，不被本轮自动产出反复触发', async () => {
  const { options, requests } = setup()
  const entry = { id: 'case:source', title: '订单', rootCause: '已核对', body: '旧记录', status: 'unverified' }
  const deep = { ...options, library: [entry], previous: [], deep: true }
  await runReview(deep)
  const change = { id: 'one', type: 'knowledge', text: 'AI 线索', status: 'applied' }
  deep.previous.push({ changes: [change] })
  deep.library.push({ id: 'case:ai-one', type: 'case', status: 'unverified', body: 'AI 线索' })
  await runReview(deep); assert.equal(requests.length, 1)
  entry.body = '人工修订'; await runReview(deep)
  assert.match(requests[1].messages[0].content[0].text, /人工修订/)
  entry.status = 'verified'; await runReview(deep)
  change.status = 'rolledback'; deep.library.pop(); await runReview(deep)
  await runReview(deep); assert.equal(requests.length, 4)
})

test('不完整材料不能自动生效，助手回答和截取的偏好不是用户确认', async () => {
  const {options, task, saved, model, output} = setup()
  task.partial = true; task.sessions[0].users = ['以后交付请先给结论，但仅限本次']
  await runReview({ ...options, llm: model(p => {
    const r = output(p); r.changes[0].evidence.push('alpha/s1#answer:1'); return r
  }) })
  assert.equal(saved[0].auto, false)
  assert.equal(saved[0].changes[0].explicit, false)
  assert.equal(saved[0].changes[0].sourceTexts[1], '')
})

test('进行中只出摘要，完结后即使内容未变仍能自动应用且只重评一次', async () => {
  const {options, task, saved} = setup()
  task.status = '进行中'
  await runReview(options)
  task.status = '已完成'
  await runReview(options)
  await runReview(options)
  assert.deepEqual(saved.map(r => r.auto), [false, true])
})

test('模型只引用旧要求时，不用它覆盖后来的用户纠正', async () => {
  const {options, task, saved, model, output} = setup()
  task.sessions[0].users = ['以后交付请先给结论', '我改主意了，今后先说依据']
  await runReview({ ...options, llm: model(p => {
    const r = output(p); r.changes[0].evidence = ['alpha/s1#user:1']; return r
  }) })
  assert.equal(saved[0].changes[0].explicit, false)
})
