import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {execFileSync} from 'node:child_process'
import {deriveDir,checkBranches,pullRepo,repoState} from '../src/git.js'
import {writeAgentsMd} from '../src/agents-md.js'

const url='ssh://git@example.invalid:31002/llxfd/kf/frontend/admin.git'
const dir=deriveDir(url)
test('SSH 地址完整路径派生和错误提示',()=>{
  assert.equal(dir,'llxfd-kf-frontend-admin')
  assert.equal(deriveDir('git@host:llxfd/backend/api.git'),'llxfd-backend-api')
  for(const bad of ['https://host/group/repo','git@host:../app','ssh://host/foo/../app']) assert.throws(()=>deriveDir(bad))
})

test('本机 Git 临时源：两个分支、浅克隆快进、保护其他分支与人工文档',async t=>{
  const base=realpathSync(tmpdir()), root=mkdtempSync(join(base,'opc-git-'))
  t.after(()=>{assert.equal(realpathSync(root),root);assert.ok(root.startsWith(join(base,'opc-git-')));rmSync(root,{recursive:true})})
  const source=join(root,'source'), target=join(root,dir)
  process.env.GIT_CONFIG_GLOBAL=join(root,'gitconfig')
  process.env.GIT_CONFIG_NOSYSTEM='1'
  process.env.GIT_ALLOW_PROTOCOL='file'
  const git=(cwd,...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid',...args],{cwd,encoding:'utf8'}).trim()
  git(root,'init','-q','-b','prod',source)
  git(root,'config','--global',`url.file://${source}.insteadOf`,url)
  const commit=value=>{writeFileSync(join(source,'go.mod'),value);git(source,'add','.');git(source,'commit','-qm',value)}
  commit('base')
  assert.equal((await checkBranches(url,'prod','test',root)).kind,'missing-branch')
  assert.equal(existsSync(target),false)
  git(source,'branch','test')
  assert.equal((await checkBranches(url,'prod','test',root)).ok,true)
  const pull=()=>pullRepo(url,'prod',dir,root)
  assert.equal((await pull()).ok,true)
  assert.equal((await repoState(dir,root)).branch,'prod')
  commit('second');commit('third');assert.equal((await pull()).message,'已快进更新')
  assert.equal(git(source,'rev-parse','HEAD'),git(target,'rev-parse','HEAD'))
  assert.equal((await pull()).message,'已是最新')
  const r={workspace:root,repos:[{url,dir,prodBranch:'prod',testBranch:'test'}],connectors:['llxfd_mysql_prod']}
  const file=join(root,'AGENTS.md');assert.equal(await writeAgentsMd(r),'created')
  assert.match(readFileSync(file,'utf8'),/Go/);assert.match(readFileSync(file,'utf8'),/llxfd_mysql_prod/)
  writeFileSync(file,'人工备注',{flag:'a'});r.connectors=[];await writeAgentsMd(r)
  assert.ok(readFileSync(file,'utf8').endsWith('人工备注'));assert.doesNotMatch(readFileSync(file,'utf8'),/llxfd_mysql_prod/)
  git(target,'switch','-qc','feature');commit('fourth');assert.equal((await pull()).ok,false)
  assert.equal(git(target,'branch','--show-current'),'feature')
  git(target,'switch','-q','prod');writeFileSync(join(target,'go.mod'),'local')
  assert.equal((await pull()).ok,false);assert.equal(readFileSync(join(target,'go.mod'),'utf8'),'local')
})
