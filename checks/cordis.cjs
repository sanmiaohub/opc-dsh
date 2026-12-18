// Isolated in-memory Cordis; never loads the desktop profile or creates a live Session.
const assert = require('node:assert/strict')
const {createRequire} = require('node:module')
const r = createRequire(process.env.DSH_INSTALL_DIR+'/package.json')
const {Context}=r('@deepseek-ai/cordis')
const host=require('../index.js')
const { mkdtempSync, realpathSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { runReview } = require('../src/engine.js')
const { models } = require('../src/reviews.js')
const { ensureSkeleton } = require('../src/workspace.js')
const { saveReview } = require('../src/memory.js')
const ctx=new Context()
let endpoint
ctx.provide('systemPrompt',{section:()=>()=>{},context:()=>()=>{},tools:()=>()=>{},getSectionOrder:()=>1})
ctx.provide('webServer',{register(route){assert.equal(endpoint,undefined);endpoint=route;return ()=>{endpoint=undefined}}})
ctx.provide('agents',{list:()=>[]})
ctx.provide('workingDirectory',{get:s=>s.cwd})
for(const name of ['workspaceRegistry','sessionController','directoryPicker']) ctx.provide(name,{})
const base = ['dsh-skill','dsh-tools','dsh-tool-registry-native','dsh-llm'].map(name=>{
  const plugin=r('@deepseek-ai/'+name)
  return ctx.plugin(plugin.default??plugin,{})
})
const tick=()=>new Promise(resolve=>setImmediate(resolve))
async function checkModel() {
  // Use the shipped service, but never dispatch to the user's configured providers.
  const { LlmAdapter } = r('@deepseek-ai/dsh-llm')
  const llm = ctx.get('llm'), provider = 'opc-test', model = 'test'
  let calls = 0
  class LocalAdapter extends LlmAdapter {
    async listModels() { return [{ provider, id: model, name: 'Test' }] }
    async *stream(request) {
      calls++
      assert.equal(request.tools?.length ?? 0, 0)
      yield { type:'text-delta', index:0, text:JSON.stringify({ summary:'本地联调', changes:[] }) }
      yield { type:'finish', reason:{ kind:'stop' } }
    }
  }
  const unregister = llm.registerAdapter([provider], new LocalAdapter())
  const prefix = join(realpathSync(tmpdir()), 'opc-cordis-'), cwd = mkdtempSync(prefix)
  try {
    assert.deepEqual((await models(llm)).models, [{ provider, model }])
    ensureSkeleton(cwd)
    const batch = { tasks: [{ id:'one', kind:'analysis', sessions:[{ id:'chat', users:['检查一个问题'] }] }] }
    const options = { llm, cwd, batch, settings:{ provider, model, limit:3 }, save:x=>saveReview(cwd,x) }
    await runReview(options); await runReview(options)
    assert.equal(calls,1)
    const { migrateWorkspace } = require('../src/migration.js')
    const { projectReviews, importPreserved, runtimeInfo } = require('../src/project-reviews.js')
    migrateWorkspace(cwd); importPreserved(cwd)
    const record = { workspace:cwd, knowledgeV2:true, review:options.settings }
    const ctl = ctx.get('sessionController')
    ctl.list = async () => ({ items:[{ cwd, sessionId:'direct', updatedAt:1 }] })
    ctl.events = async () => ({ records:[{ event:{ seq:1, time:1, type:'user/message',
      data:{ source:{kind:'user'}, content:[{type:'text',text:'检查普通会话'}] } } }], cursor:1 })
    const reviews = projectReviews(ctx, { get: () => record }, new AbortController().signal)
    for (let i=0;i<2;i++) {
      reviews.start(record)
      assert.equal((await reviews.wait(cwd)).failed,false)
    }
    assert.equal(calls,2)
    assert.equal(runtimeInfo(record).calls,2)
    const profile = join(cwd, 'isolated-profile')
    require('../src/config.js').openConfig(profile).save({ ...record, daily:false }, cwd)
    const workbench = host.createWorkbench(ctx, profile)
    const call = (method,args) => workbench.invoke({method, args, workspace:cwd})
    try {
      const s = await call('snapshot')
      const job = await call('rebuildKnowledge', { confirm:true, expectedSettings:s.evolution.settings,
        expectedDaily:s.daily, revision:s.v2.rebuildRevision })
      assert.equal(job.running,true)
      for(let i=0;i<1000 && (await call('reviewStatus')).running;i++) await tick()
      assert.equal((await call('reviewStatus')).running,false)
      assert.equal(calls,3)
      assert.equal(runtimeInfo(record).lastBackup,job.backup)
      assert.equal(runtimeInfo(record).calls,3)
    } finally { await workbench.close() }
    console.log('DSH LLM service: isolated local adapter, stream, incremental skip and rebuild OK.')
  } finally {
    unregister()
    assert.equal(realpathSync(cwd),cwd); assert.ok(cwd.startsWith(prefix))
    rmSync(cwd,{ recursive:true })
  }
}
async function check(){
  await tick()
  await checkModel()
  for(let i=0;i<2;i++){
    const f=ctx.plugin(host,{})
    await tick()
    try {
      assert.equal(endpoint?.path,'/opc-workbench/api')
      const skills=ctx.get('skills')
      const items=await skills.list()
      assert.deepEqual(items.map(s=>s.name).sort(),['wb-analysis','wb-iteration'])
      for(const item of items) assert.ok((await skills.get(item.name)).content.length>100)
      assert.equal(ctx.get('tools').getAll().filter(t=>t.name.startsWith('wb_')).length,0)
    } finally { await f.dispose() }
    assert.equal(endpoint,undefined)
    assert.equal((await ctx.get('skills').list()).length,0)
  }
  const prefix=join(realpathSync(tmpdir()), 'opc-scope-'), cwd=mkdtempSync(prefix)
  ensureSkeleton(cwd)
  const agent={id:'example',session:{cwd,header:{cwd}}}
  const scope=r('@deepseek-ai/dsh-scope').createScope(ctx,agent)
  agent.ctx=scope.ctx
  const bind=require('../src/task-tools.js').scopedTools(ctx,cwd,async()=>[])
  try {
    await bind(agent,{workspace:cwd,kind:'analysis',connectors:[],folder:'a'})
    const tools=ctx.get('tools')
    assert.equal(tools.checkGuards({agent,name:'wb_recall'}),undefined)
    assert.equal(tools.getAll(agent).filter(t=>t.name.startsWith('wb_')).length,4)
    assert.equal(tools.getAll({}).filter(t=>t.name.startsWith('wb_')).length,0)
    require('../src/migration.js').migrateWorkspace(cwd)
    await bind.refresh(cwd)
    assert.equal(tools.getAll(agent).filter(t=>t.name.startsWith('wb_')).length,0)
    ctx.get('agents').list=()=>[agent]
    const refresh=require('../src/recall.js').registerRecall(ctx,path=>path===cwd)
    await refresh(); await tick()
    assert.equal(tools.getAll(agent).filter(t=>t.name.startsWith('wb_knowledge_')).length,6)
    assert.equal(tools.getAll({}).filter(t=>t.name.startsWith('wb_')).length,0)
  } finally {
    await scope.dispose()
    assert.equal(realpathSync(cwd),cwd); assert.ok(cwd.startsWith(prefix))
    rmSync(cwd,{recursive:true})
  }
  assert.equal(ctx.get('tools').getAll(agent).filter(t=>t.name.startsWith('wb_')).length,0)
  console.log('Cordis: two activation/disposal cycles OK; 2 skills resolved; no leaked routes or global tools.')
}
check().catch(e=>{console.error(e.message);process.exitCode=1}).finally(async()=>{for(const f of base.reverse())await f.dispose()})
