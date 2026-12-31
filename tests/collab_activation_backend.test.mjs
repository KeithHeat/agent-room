import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createStore } from '../core/store.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createRouter } from '../core/router.mjs'
import { createCollabCenter } from '../core/collab_center.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { collabPrompt } from '../broker/dispatcher.mjs'
import { createScheduler } from '../broker/scheduler.mjs'
import { startBoardHttpServer } from '../broker/board_http.mjs'

function setup(t) {
  const store = createStore(':memory:')
  const root = mkdtempSync(join(tmpdir(),'collab-'))
  mkdirSync(join(root,'memory/topics'),{recursive:true})
  writeFileSync(join(root,'memory/topics/agent-room.md'),'PowerShell 编码测试')
  writeFileSync(join(root,'README.md'),'| [win](./win/SKILL.md) | PowerShell 编码 |')
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store,leaseMgr)
  const dispatcher = { scheduler:{requestDrain(){}} }
  const deps = {store,router,dispatcher,leaseMgr,mnemonDir:root,skillsDir:root}
  const taskService = createTaskService({...deps,autoDispatch:false,outbox:{requestFlush(){}}})
  const task = () => store.createTask({roomId:'r',originAgent:'codex',targetAgent:'dsh',prompt:'work'}).task_id
  t.after(()=>store.close())
  return {...deps,taskService,task}
}

test('dispatch creates isolated claim and portable context',t=>{
  const env = setup(t)
  const {store,taskService,mnemonDir} = env
  taskService.submit('task_dispatch',{roomId:'r',sender:'codex',targetAgent:'dsh',worktreePath:mnemonDir,branch:'feat/a',
    prompt:'PowerShell\n写域：core/a.mjs\n验收：node --check core/a.mjs'})
  const task = store.get('SELECT * FROM tasks')
  const ctx = store.getTaskContext(task.task_id)
  assert.deepEqual(ctx.writeScope,['core/a.mjs'])
  assert.equal(store.get('SELECT count(*) n FROM write_claims').n,1,JSON.stringify(ctx.blockers))
  const prompt = collabPrompt(store,task,'go',env)
  assert.match(prompt,/^\[CollabContext\]/)
  assert.match(prompt,/历史参考：PowerShell/)
  assert.match(prompt,/SKILL.md/)
  assert.equal(collabPrompt(store,task,prompt,env),prompt)
  assert.doesNotMatch(collabPrompt(store,{...task,target_agent:'muse'},'go',env),/[a-z]:\\/i)
})

test('delivery and rejection broadcast, wake and deduplicate',t=>{
  const env = setup(t)
  const posts = [], wakes = []
  const center = createCollabCenter({...env,postRoomMessage:p=>({msgId:posts.push(p)}),onWakeup:w=>({msgId:wakes.push(w)})})
  const taskId = env.task(), commit = 'abc1234'
  center.submitDelivery({taskId,commit,actor:'dsh',worktreePath:env.mnemonDir,summary:'ready'})
  for(let i=0;i<2;i++) center.recordGateVerdict({taskId,commit,actor:'codex',stage:'independent_review',verdict:'changes_requested',note:'修复编码'})
  assert.equal(posts.length,2)
  assert.equal(wakes[0].targetAgent,env.store.getTask(taskId).reviewer_agent)
  assert.equal(wakes[1].targetAgent,'dsh')
  assert.equal(env.store.listMemoryCandidates().length,1)
})

test('patrol persists reminders across scheduler recreation',t=>{
  const {store,task} = setup(t)
  store.run("UPDATE tasks SET delivery_status='pending_review',reviewer_agent='codex',delivered_at=1 WHERE task_id=?",task())
  store.run("UPDATE tasks SET exec_status='running',updated_at=1 WHERE task_id=?",task())
  const run = ()=>createScheduler({store,onWakeup:()=>({dispatched:true})}).runCollabPatrol({now:2000000})
  assert.equal(run().length,2)
  assert.equal(run().length,0)
})

test('authenticated knowledge, inbox and intervention endpoints',async t=>{
  const env = setup(t)
  const board = await startBoardHttpServer({...env,port:0,authenticate:agentId=>({agentId,scopes:['collab:write']})})
  try {
    async function api(route,body,agent='keith',status=200) {
      const response = await fetch(new URL('/api/'+route,board.url),{method:body?'POST':'GET',
        headers:agent?{authorization:'Bearer '+agent}:{},body:JSON.stringify(body)})
      const data = await response.json()
      assert.equal(response.status,status,route+' '+JSON.stringify(body)+' '+JSON.stringify(data))
      return data
    }
    await api('knowledge/skills',undefined,null,401)
    assert.equal((await api('knowledge/skills')).skills[0].name,'win')
    assert.equal((await api('knowledge/memories?q=PowerShell')).memories.length,1)
    const path = 'memory-candidates'
    const make = async topicKey=>(await api(path,{topicKey,roomId:'r',title:'编码',body:'PowerShell'})).candidate.candidateId
    const id = await make('encoding')
    assert.equal((await api(path+'?roomId=r&status=candidate')).candidates[0].candidateId,id)
    const {exported,candidate} = await api(path+'/'+id+'/export',{})
    assert.equal(candidate.status,'exported')
    assert.ok(exported.filePath.startsWith(join(env.mnemonDir,'inbox','dsh')))
    const file = readFileSync(exported.filePath,'utf8')
    assert.ok(exported.bytes<=1500 && exported.bytes===Buffer.byteLength(file))
    for(const key of ['类型','作用域','可信度','状态','主题键','日期','来源','事实','依据']) assert.ok(file.includes(key+'：'))
    assert.equal((await api(path+'/'+await make('discard')+'/discard',{})).candidate.status,'discarded')
    for(const action of ['nudge','reassign','changes_requested','cancel','approve_release']){
      const taskId = env.task()
      const route = 'tasks/'+taskId+'/intervene'
      const body = {action,targetAgent:'antigravity',note:'test'}
      if(action==='approve_release'){
        env.store.run("UPDATE tasks SET delivery_commit='abc1234' WHERE task_id=?",taskId)
        await api(route,body,'codex',403)
      }
      const result = await api(route,body)
      assert.ok(result.commandReceipt.msgId)
      assert.equal(result.taskId,taskId)
    }
  } finally { await board.close() }
})
