import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createStore} from '../core/store.mjs'
import {createRouter} from '../core/router.mjs'
import {createLeaseWorktree} from '../core/lease_worktree.mjs'

const base = {roomId:'r',sender:'muse',targetAgent:'codex',prompt:'run',content:'hello'}
const host = {roomId:'r',agent:'dsh'}
const proof = {timestamp:Date.now(),pid:process.pid}
function setup(t,file=':memory:') {
  const s = createStore(file)
  if (t.connections) t.connections.push(s)
  else t.after(s.close)
  const l = createLeaseWorktree(s)
  const r = createRouter(s,l)
  const send = opts=>r.dispatchTask({...base,...opts})
  const post = opts=>r.postMessage({...base,...opts})
  return {s,l,r,send,post}
}
function disk(t) {
  const dir = mkdtempSync(join(tmpdir(),'broker-'))
  t.connections=[] 
  t.after(()=>{
    for (const connection of t.connections) connection.close()
    rmSync(dir,{recursive:true,force:true})
  })
  return join(dir,'test.db')
}
test('WAL restart preserves unknown without redispatch',t=>{
  const file = disk(t)
  const s = createStore(file)
  const id = createRouter(s,createLeaseWorktree(s)).dispatchTask(base).taskId
  s.recordEvent(id,'running',proof)
  s.close()
  const {s:b,send} = setup(t,file)
  assert.equal(b.get('PRAGMA journal_mode').journal_mode,'wal')
  assert.equal(b.reconcileOnStartup(),1)
  assert.equal(b.reconcileOnStartup(),0)
  assert.equal(b.getTask(id).exec_status,'unknown')
  assert.equal(send().wake,false)
})
test('evidence is mandatory and validated before mutation',t=>{
  const {s,send}=setup(t)
  const id=send().taskId
  for (const e of [null,{}, {pid:1},{timestamp:1},{timestamp:'',pid:1},{timestamp:1,pid:0},
    {timestamp:1,raw_event_id:' '},{timestamp:1,exit_code:null}])
    assert.throws(()=>s.recordEvent(id,'running',e),/evidence/)
  assert.equal(s.getTask(id).exec_status,'queued')
  assert.equal(s.all('SELECT * FROM task_events').length,0)
})
test('execution and return states stay independent',t=>{
  const {s,send}=setup(t)
  const id=send().taskId
  for (const event of ['delivered','accepted','running','completed']) {
    const task=s.recordEvent(id,event,event==='completed'?{timestamp:1,exit_code:0}:proof)
    assert.equal(task.exec_status,event)
    assert.equal(task.reply_status,'none')
  }
  for (const event of ['pending_return','return_failed','returned','acked']) {
    const task=s.recordEvent(id,event,{timestamp:1,raw_event_id:event})
    assert.equal(task.exec_status,'completed')
    assert.equal(task.reply_status,event)
  }
  assert.throws(()=>s.recordEvent(id,'running',proof),/transition/)
  assert.equal(s.all('SELECT * FROM task_events').length,8)
  assert.ok(send().wake)
})
test('idempotency prevents double charging',t=>{
  const {send,s}=setup(t)
  const opts={idempotencyKey:'K'}
  const a=send(opts), b=send(opts)
  assert.equal(a.taskId,b.taskId)
  assert.equal(b.wake,false)
  assert.equal(s.countWakeupWindow({roomId:'r',sender:'muse',kind:'direct'}),1)
  assert.throws(()=>send({...opts,prompt:'another'}),/conflict/)
})
test('single mention open, group and edits privileged until expiry',t=>{
  const {send,s,r,l,post}=setup(t)
  const taskId=send().taskId
  const other={taskId,sender:'dsh',content:'update'}
  assert.deepEqual(post({content:'@codex'}).wakeups,['codex'])
  assert.throws(()=>post({content:'@所有人'}),/forbidden/)
  assert.throws(()=>post({mentions:['dsh','codex']}),/forbidden/)
  assert.throws(()=>r.cancelTask(other),/forbidden/)
  assert.throws(()=>r.injectTask(other),/forbidden/)
  l.acquireOrRenewLease(host)
  assert.equal(post({sender:'dsh',content:'@all'}).wakeups.length,3)
  r.cancelTask(other)
  s.run('UPDATE rooms SET host_lease_until=0')
  assert.throws(()=>r.cancelTask(other),/forbidden/)
  r.cancelTask({taskId,sender:'keith'})
  r.cancelTask({taskId,sender:'muse'})
  assert.equal(s.getTask(taskId).exec_status,'queued')
})
test('silent messages, completion defaults and independent cursor replay',t=>{
  const {post,r,s}=setup(t)
  for (const opts of [{},{content:'@dsh',msgType:'notify'},{content:'@dsh',msgType:'reply'}])
    assert.deepEqual(post(opts).wakeups,[])
  assert.equal(s.ensureRoom('r').wakeup_count,0)
  const read=opts=>r.readIncrementalMessages({...host,...opts})
  assert.equal(read({limit:1}).length,1)
  assert.equal(read().at(-1).expect_reply,0)
  assert.equal(read({sinceMsgId:0,limit:1}).length,1)
  assert.equal(read().length,0)
  assert.equal(read({agent:'codex'}).length,3)
})
test('queue, parallel capacity two and notify',t=>{
  const {send,s}=setup(t)
  assert.ok(send().wake)
  assert.equal(send().wake,false)
  assert.equal(send({mode:'parallel'}).mode,'parallel')
  assert.equal(send({mode:'parallel'}).mode,'queue')
  assert.equal(send({mode:'notify'}).wake,false)
  assert.equal(s.countWakeupWindow({roomId:'r',sender:'muse',kind:'direct'}),2)
  assert.equal(s.all('SELECT * FROM tasks').length,4)
})
test('steer capability and five automatic followups',t=>{
  const {send,s,r}=setup(t)
  const taskId=send().taskId
  s.recordEvent(taskId,'running',proof)
  const inject=()=>r.injectTask({...base,taskId})
  s.run("INSERT INTO agent_capabilities(agent,capabilities_json,last_heartbeat_at) VALUES('codex',?,1)",JSON.stringify({steer:false}))
  const first=inject()
  assert.equal(first.mode,'queue')
  assert.equal(first.downgraded,true)
  s.run('UPDATE agent_capabilities SET capabilities_json=?',JSON.stringify({steer:true}))
  for(let i=0;i<4;i++) assert.equal(inject().mode,'steer')
  assert.throws(inject,/followup limit/)
})
test('broadcast quota two and Keith override',t=>{
  const {post,l}=setup(t)
  l.acquireOrRenewLease(host)
  const group={sender:'dsh',content:'@all',override:true}
  assert.equal(post(group).wakeups.length,3)
  assert.equal(post(group).wakeups.length,3)
  const blocked=post(group)
  assert.equal(blocked.wakeups.length,0)
  assert.equal(blocked.throttled.length,3)
  assert.equal(blocked.throttled[0].reason,'broadcast_cap')
  assert.equal(post({...group,sender:'keith'}).wakeups.length,4)
})
test('direct wakeup window twelve',t=>{
  const {post,s}=setup(t)
  const ping=()=>post({content:'@codex'})
  for(let i=0;i<12;i++) assert.equal(ping().wakeups.length,1)
  const blocked=ping()
  assert.equal(blocked.wakeups.length,0)
  assert.equal(blocked.throttled.length,1)
  assert.equal(blocked.throttled[0].reason,'window')
  assert.equal(s.all('SELECT * FROM messages').length,13)
})
test('two mention hops',t=>{
  const {post}=setup(t)
  const a=post({content:'@codex'})
  const b=post({sender:'codex',content:'@muse',parentMsgId:a.msgId})
  assert.throws(()=>post({content:'@dsh',parentMsgId:b.msgId}),/hop limit/)
})
test('delegate loop and depth three',t=>{
  const {send}=setup(t)
  const a=send({sender:'keith',targetAgent:'muse'})
  const b=send({parentTaskId:a.taskId})
  assert.throws(()=>send({parentTaskId:b.taskId,sender:'codex',targetAgent:'muse'}),/loop/)
  const c=send({parentTaskId:b.taskId,sender:'codex',targetAgent:'dsh'})
  const d=send({parentTaskId:c.taskId,sender:'dsh',targetAgent:'antigravity'})
  assert.equal(d.depth,3)
  assert.throws(()=>send({parentTaskId:d.taskId,sender:'antigravity'}),/depth limit/)
})
test('DFS rejects indirect and direct deadlocks',t=>{
  const {send,r}=setup(t)
  const [a,b,c]=[1,2,3].map(()=>send().taskId)
  r.addDependency(a,b)
  r.addDependency(b,c)
  assert.throws(()=>r.addDependency(c,a),/cycle/)
  assert.throws(()=>r.addDependency(a,a),/cycle/)
})
test('pauseRoom pauses and signals cancellation',t=>{
  const {send,r,s,post}=setup(t)
  const id=send().taskId
  s.recordEvent(id,'running',proof)
  const ids=[]
  r.signals.on('cancel_task',e=>ids.push(e.taskId))
  post({content:'停止'})
  assert.equal(s.ensureRoom('r').status,'active')
  assert.throws(()=>r.pauseRoom({roomId:'r',actor:'muse'}),/forbidden/)
  assert.equal(r.pauseRoom({roomId:'r',actor:'keith'}).paused,true)
  assert.deepEqual(ids,[id])
  assert.equal(s.ensureRoom('r').status,'paused')
  assert.throws(()=>send(),/paused/)
  assert.throws(()=>post({content:'@codex'}),/paused/)
  assert.equal(s.recordEvent(id,'cancelled',proof).exec_status,'cancelled')
})
test('exclusive host across connections, renewal and failover',t=>{
  const file=disk(t)
  const {s,l}=setup(t,file), {l:b}=setup(t,file)
  const other={...host,agent:'muse'}
  assert.ok(l.acquireOrRenewLease(host))
  assert.ok(l.acquireOrRenewLease(host))
  assert.equal(b.acquireOrRenewLease(other),false)
  assert.equal(b.failoverHost(other),false)
  s.run('UPDATE rooms SET host_lease_until=0')
  assert.ok(b.failoverHost(other))
  assert.equal(l.isHost('r','dsh'),false)
  assert.ok(b.isHost('r','muse'))
})
test('shared checkout exclusive and isolated paths unique',t=>{
  const file=disk(t)
  const {l}=setup(t,file), {l:b}=setup(t,file)
  const a={repoPath:'repo',taskId:'a'}, second={...a,taskId:'b'}
  l.reserveWorktree(a)
  assert.throws(()=>b.reserveWorktree({...second,repoPath:'repo/.'}),/conflict/)
  const path=b.reserveWorktree({...second,isolated:true})
  const third={...a,taskId:'c',isolated:true}
  assert.throws(()=>l.reserveWorktree({...third,worktreePath:path}),/conflict/)
  assert.notEqual(l.reserveWorktree(third),path)
  assert.ok(l.releaseWorktree(a))
  b.reserveWorktree({...a,taskId:'d'})
})

test('silent reply mentioning multiple agents is not rejected as forbidden group broadcast', (t) => {
  const {r} = setup(t)
  const res = r.postMessage({
    roomId: 'r1',
    sender: 'antigravity',
    msgType: 'reply',
    expectReply: false,
    content: '示例：支持 @antigravity @codex @dsh @muse',
  })
  assert.ok(res.msgId)
  assert.deepEqual(res.wakeups, [])
  assert.throws(() => r.postMessage({
    roomId: 'r1',
    sender: 'antigravity',
    msgType: 'chat',
    expectReply: true,
    content: '@codex @dsh 真群发',
  }), /forbidden/)
})


for (const [content, expected, extra = {}] of [
 ['@muse 本地 Broker 已开启 roomId 必填校验（不再默认兜底 main-group）。请你同步改一下回传 /v1/inbox/enqueue 的逻辑：1）必须原样带回入站消息里的 roomId，不要省略或写死 main-group；2）普通发言回复带上 msgType: "reply"，避免误触发 @all 集体唤醒。改完回我一声。',['muse']],
 ['@dsh 哈基米说的那你有什么看法@codex',['dsh','codex']],
 ['@所有人，看一下',['muse','codex','dsh','antigravity']],
 ['@codex @all',['muse','codex','dsh','antigravity']],
 ['正文 @所有人 @all',[]],
 ['“@dsh” 「@muse」 "@codex" '+"'@dsh'"+' `@muse`',[]],
 ["> @dsh\n```js\n@muse\n```\n@codex",['codex']],
 ['``` @codex',[]], ['看"这里 @codex',['codex']],
 ['@all-hands mailto:x@dsh.com @dsh/core',[]],
 ['@codex的方案 @codex',['codex']],
 ['@codex',[],{mentions:[]}], ['@codex',['dsh'],{mentions:['dsh']}],
 ['@codex 正文 @dsh',['codex'],{sender:'muse'}],
 ['@muse，@codex',['codex'],{sender:'muse'}],
]) test('mention routing '+content+JSON.stringify(extra),t=>{
 const {post}=setup(t)
 assert.deepEqual(post({sender:'keith',content,...extra}).wakeups,expected)
})
for(const msgType of ['notify','reply']) test('silent '+msgType,t=>{
 const {post,s}=setup(t)
 for(const mentions of [undefined,['dsh']]){
  const result=post({content:'@all @codex',msgType,mentions})
  assert.deepEqual(result.wakeups,[])
  assert.equal(s.get('SELECT mentions_json FROM messages WHERE msg_id=?',result.msgId).mentions_json,JSON.stringify(mentions??[]))
 }
})
