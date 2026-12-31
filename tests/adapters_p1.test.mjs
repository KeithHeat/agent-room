import {adminToken, boardFetch} from './identity_fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter,getEventListeners} from 'node:events'
import {PassThrough} from 'node:stream'
import {setTimeout as delay} from 'node:timers/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {executeAntigravityTask as ag} from '../adapters/antigravity/adapter.mjs'
import {executeCodexTask as codex,CODEX_CAPABILITIES} from '../adapters/codex/adapter.mjs'
import {executeDshTask as dsh} from '../adapters/dsh/adapter.mjs'
import {createStore} from '../core/store.mjs'
import {createRouter} from '../core/router.mjs'
import {createLocalDispatcher} from '../broker/dispatcher.mjs'
import {startBrokerServer} from './identity_fixture.mjs'
import {callBroker} from '../broker/client.mjs'

const base={taskId:'test',prompt:'hello'}
const agBase={...base,runtime:{lsAddress:'mock.invalid',csrfToken:'mock',agentApiExe:'mock'},
  readReply:()=>({stepIndex:1,content:'partial'}),pollMs:5,timeoutMs:500,
  sidecarFetch:async()=>{throw new Error('offline test: sidecar disabled')}}
const hang=signal=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
const created=()=>Response.json({conversation:{id:'mock'}})
function child() {
  return Object.assign(new EventEmitter(),{pid:1,stdin:new PassThrough(),stdout:new PassThrough(),
    stderr:new PassThrough(),kill(){this.killed=true}})
}

test('D01 deadline includes CreateConversation',async()=>{
  let signal
  await assert.rejects(ag({...agBase,timeoutMs:40,fetchImpl:(_,o)=>hang(signal=o.signal)}),/timed out/)
  assert.ok(signal.aborted)
})
test('D02 partial reply without idle never completes',async()=>{
  await assert.rejects(ag({...agBase,timeoutMs:150,fetchImpl:async url=>url.endsWith('CreateConversation')?
    created():Response.json({id:'mock',state:{runState:'RUN_STATE_BUSY'}})}),
    err=>err.partialText==='partial' && /timed out/.test(err.message))
})
test('GetConversation top-level state.runState completes immediately on RUN_STATE_IDLE',async()=>{
  const res=await ag({...agBase,timeoutMs:200,fetchImpl:async url=>url.endsWith('CreateConversation')?
    Response.json({id:'mock-root'}):Response.json({id:'mock-root',state:{runState:'RUN_STATE_IDLE'}})})
  assert.equal(res.conversationId,'mock-root')
  assert.equal(res.resultText,'partial')
})
test('D03 cancellation reaches native send and in-flight poll',async()=>{
  for (const resume of [true,false]) {
    const c=new AbortController(),ready=Promise.withResolvers()
    const block=signal=>{ready.resolve(signal);return hang(signal)}
    const pending=ag({...agBase,signal:c.signal,sessionId:resume?'mock':undefined,
      runFile:(_,args,opts)=>block(opts.signal),
      fetchImpl:(url,opts)=>url.endsWith('CreateConversation')?created():block(opts.signal)})
    const signal=await ready.promise
    c.abort()
    await assert.rejects(pending,/cancelled/)
    assert.ok(signal.aborted)
  }
})
test('GetConversation consecutive errors surface',async()=>{
  await assert.rejects(ag({...agBase,fetchImpl:async url=>{
    if(url.endsWith('CreateConversation')) return created()
    throw Error('offline')
  }}),/3 times: offline/)
})
test('D04 pre-abort never spawns Codex',async()=>{
  let calls=0
  await assert.rejects(codex({...base,signal:AbortSignal.abort(),spawnImpl:()=>calls++}),/abort/i)
  assert.equal(calls,0)
})
test('D05 kill waits for close',async()=>{
  const p=child(), c=new AbortController()
  let settled=false
  const done=codex({...base,signal:c.signal,spawnImpl:()=>p}).finally(()=>settled=true)
  const check=assert.rejects(done,/cancelled/)
  c.abort()
  await delay(10)
  assert.ok(p.killed && !settled)
  p.emit('close',1)
  await check
})
test('D06 final JSONL and abort listener cleanup on close/error',async()=>{
  for(const fail of [false,true]){
    const p=child(),c=new AbortController()
    const done=codex({...base,sessionId:'existing-thread',spawnImpl:()=>p,signal:c.signal})
    if(fail){
      p.emit('error',Error('spawn failed'))
      await assert.rejects(done,/spawn failed/)
    } else {
      p.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n{"type":"turn.completed"}')
      p.emit('close',0)
      assert.equal((await done).resultText,'ok')
    }
    assert.equal(getEventListeners(c.signal,'abort').length,0)
  }
})
test('D06b Codex create uses app-server JSON-RPC and emits desktop-visible session',async()=>{
  assert.equal(CODEX_CAPABILITIES.native_desktop_visible,true)
  const p=child(),c=new AbortController(),sent=[],createdIds=[]
  let spawnArgs
  p.stdin.on('data',chunk=>{
    for(const line of chunk.toString('utf8').split('\n').filter(Boolean)){
      const msg=JSON.parse(line)
      sent.push(msg)
      if(msg.id===1) p.stdout.write('{"id":1,"result":{"codexHome":"mock"}}\n')
      if(msg.id===2) p.stdout.write('{"id":2,"result":{"thread":{"id":"tid-vscode-1","source":"vscode"}}}\n')
      if(msg.id===3){
        p.stdout.write('{"method":"item/completed","params":{"item":{"type":"agentMessage","text":"hello desktop"}}}\n')
        p.stdout.write('{"method":"turn/completed","params":{"turn":{"status":"completed"}}}\n')
        setImmediate(()=>p.emit('close',0))
      }
    }
  })
  const res=await codex({...base,model:'gpt-6.3-astra',signal:c.signal,
    onSessionCreated:id=>createdIds.push(id),
    spawnImpl:(_,args)=>{spawnArgs=args;return p}})
  assert.deepEqual(spawnArgs,['app-server','--stdio'])
  assert.deepEqual(createdIds,['tid-vscode-1'])
  assert.equal(res.sessionId,'tid-vscode-1')
  assert.equal(res.resultText,'hello desktop')
  assert.equal(sent.find(m=>m.id===2).params.approvalPolicy,'never')
  assert.equal(sent.find(m=>m.id===2).params.sandbox,'danger-full-access')
  assert.equal(getEventListeners(c.signal,'abort').length,0)
})
test('D07 ambiguous disconnect cannot launch headless',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'d07-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const brokerKeyPath=join(dir,'mock.key')
  writeFileSync(brokerKeyPath,'x'.repeat(64))
  let calls=0,cancelCalls=0
  const desktopFetch=async(url,init={})=>{
    if(String(url).endsWith('/submit')){
      const body=JSON.parse(String(init.body))
      return Response.json({ok:true,taskId:body.taskId,sessionId:'d07-session',state:'accepted',acceptedAt:1},{status:202})
    }
    if(String(url).endsWith('/cancel')){cancelCalls++;return Response.json({ok:true,taskId:'test',state:'cancel_requested',cancelled:true})}
    throw Object.assign(Error('lost after acceptance'),{code:'ECONNRESET'})
  }
  await assert.rejects(dsh({...base,model:'provider/model',brokerKeyPath,pollMs:1,maxTransientFailures:2,desktopFetch,
    spawnImpl:()=>calls++}),(err)=>{
    assert.equal(err.code,'DSH_DESKTOP_RETRYABLE')
    assert.notEqual(err.code,'STOP_UNCONFIRMED')
    return true
  })
  assert.equal(calls,0,'an ambiguous accepted/disconnected desktop call never launches headless')
  assert.equal(cancelCalls,0,'a communication error is not a cancellation')
})
test('D08 timeout and cancel remove patch and await headless exit',async()=>{
  for(const abort of [true,false]){
    const p=child(),c=new AbortController()
    let patch,settled=false
    const pending=dsh({...base,signal:c.signal,model:'flash',timeoutMs:30,
      spawnImpl:(_,args)=>{patch=args[args.indexOf('--patch')+1];return p}}).finally(()=>settled=true)
    const check=assert.rejects(pending,abort?/cancelled/:/timed out/)
    assert.ok(existsSync(patch))
    if(abort)c.abort()
    await delay(60)
    assert.ok(p.killed && !settled)
    assert.equal(existsSync(patch),false)
    p.emit('close',1)
    await check
  }
})
const input={sender:'keith',roomId:'r',targetAgent:'codex',prompt:'current'}
const result={resultText:'answer',evidence:{pid:1,timestamp:1}}
function setup(t,adapter){
  const store=createStore(':memory:'),router=createRouter(store)
  const d=createLocalDispatcher({store,router,adapters:{codex:adapter}})
  t.after(async()=>{await d.scheduler.stop();store.close()})
  d.scheduler.start()
  return {store,router,d}
}
test('D09 D10 cancel races completion, duplicate wake only executes once',async t=>{
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  let calls=0
  const {store,router,d}=setup(t,()=>{calls++;started.resolve();return gate.promise})
  const {taskId}=router.dispatchTask(input)
  const waits=[d.runTaskAsync(taskId),d.runTaskAsync(taskId)]
  await started.promise
  gate.resolve(result)
  router.cancelTask({sender:'keith',taskId})
  await Promise.all(waits)
  assert.equal(calls,1)
  assert.equal(store.getTask(taskId).exec_status,'cancelled')
  assert.equal(store.get("SELECT count(*) n FROM task_events WHERE event_type IN ('completed','cancelled','failed')").n,1)
})
test('failed attempt leaves execution and read cursors intact, prompt once',async t=>{
  const prompts=[]
  const {store,router,d}=setup(t,({prompt})=>{
    prompts.push(prompt)
    if(prompts.length===1) throw Error('retry')
    return result
  })
  router.postMessage({sender:'keith',roomId:'r',content:'prior'})
  const first=router.dispatchTask(input)
  router.postMessage({sender:'keith',roomId:'r',content:'later'})
  await d.runTaskAsync(first.taskId)
  assert.equal(store.get('SELECT count(*) n FROM execution_cursors').n,0)
  assert.doesNotMatch(prompts[0],/later/)
  const second=router.dispatchTask(input)
  await d.runTaskAsync(second.taskId)
  assert.match(prompts[1],/prior/)
  assert.equal(prompts[1].split('current').length,2)
  assert.equal(store.get('SELECT last_msg_id FROM execution_cursors').last_msg_id,second.msgId)
  assert.equal(store.get('SELECT count(*) n FROM cursors').n,0)
})
test('health and board report same read-only counts',async()=>{
  const baseDir=mkdtempSync(join(tmpdir(),'metrics-'))
  const pipePath=process.platform==='win32'?String.raw`\\.\pipe\LOCAL\metrics-${randomUUID()}`:join(baseDir,'sock')
  const srv=await startBrokerServer({baseDir,pipePath,enableBoard:true,boardPort:0,autoDispatch:false})
  try {
    const s=srv.store
    const {taskId}=srv.router.dispatchTask(input)
    s.recordEvent(taskId,'cancelled',result.evidence)
    s.run("INSERT INTO execution_slots(task_id,expires_at) VALUES(?,0),('orphan',0)",taskId)
    srv.router.dispatchTask(input)
    s.enqueueOutbox('reply','test',{taskId})
    const rpc=await callBroker({pipePath,auth:adminToken,agent:'keith',action:'health'})
    const board=await (await boardFetch(new URL('/api/state',srv.board.url))).json()
    assert.deepEqual(rpc.data.metrics,{queuedWithFreeSlot:1,terminalWithSlot:1,orphanSlots:1,expiredLeases:2,pendingOutbox:1,stopUnconfirmedTasks:0,blockedByStopUnconfirmed:0,pendingMuseOutbox:0})
    assert.deepEqual(board.metrics,rpc.data.metrics)
  } finally {await srv.close();rmSync(baseDir,{recursive:true,force:true})}
})
test('Antigravity runtime file projectId overrides inherited env and falls back when omitted',t=>{
  const dir=mkdtempSync(join(tmpdir(),'agy-rt-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const adapterUrl=new URL('../adapters/antigravity/adapter.mjs',import.meta.url).href
  const runCase=(cfg)=>{
    const rtFile=join(dir,'agy-runtime.json')
    writeFileSync(rtFile,JSON.stringify({
      ANTIGRAVITY_LS_ADDRESS:'mock.invalid',
      ANTIGRAVITY_CSRF_TOKEN:'mock',
      ANTIGRAVITY_AGENTAPI_EXE:'mock',
      ...cfg,
    }))
    const script=`
      import { executeAntigravityTask } from ${JSON.stringify(adapterUrl)};
      let sentProjectId = null;
      await executeAntigravityTask({
        taskId: 'rt-test',
        prompt: 'hello',
        pollMs: 5,
        timeoutMs: 200,
        sidecarFetch: async () => { throw new Error('offline test: sidecar disabled') },
        readReply: () => ({ stepIndex: 1, content: 'ok' }),
        fetchImpl: async (url, init) => {
          if (url.endsWith('CreateConversation')) {
            sentProjectId = JSON.parse(init.body).projectId;
            return Response.json({ conversation: { id: 'cid-1' } });
          }
          return Response.json({ state: { runState: 'RUN_STATE_IDLE' } });
        },
      });
      console.log(JSON.stringify({ sentProjectId }));
    `
    const out=execFileSync(process.execPath,['--input-type=module','-e',script],{
      encoding:'utf8',
      env:{...process.env,KEITH_BROKER_AGY_RUNTIME_FILE:rtFile,ANTIGRAVITY_PROJECT_ID:'env-project'},
    })
    return JSON.parse(out.trim()).sentProjectId
  }
  assert.equal(runCase({ANTIGRAVITY_PROJECT_ID:'cfg-project'}),'cfg-project')
  assert.equal(runCase({}),'env-project')
})
