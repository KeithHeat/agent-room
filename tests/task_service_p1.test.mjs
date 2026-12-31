import {adminToken, boardFetch} from './identity_fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {startBrokerServer} from './identity_fixture.mjs'
import {callBroker} from '../broker/client.mjs'
import {createLocalDispatcher} from '../broker/dispatcher.mjs'

function temp(t) {
  const dir=mkdtempSync(join(tmpdir(),'p1-'))
  t.after(async()=>{await t.cleanupBroker?.();rmSync(dir,{recursive:true,force:true})})
  return dir
}
const ok=()=>Response.json({ok:true})
async function open(t,opts={}) {
  const baseDir=opts.baseDir??temp(t)
  const pipePath=process.platform==='win32' ? String.raw`\\.\pipe\LOCAL\p1-${randomUUID()}` : join(baseDir,'test.sock')
  const srv=await startBrokerServer({baseDir,pipePath,enableBoard:true,boardPort:0,autoDispatch:false,pushMuse:ok,...opts})
  let closed=false
  const close=async()=>{if(!closed){closed=true;await srv.close()}}
  t.cleanupBroker=close
  const board=async body=>(await boardFetch(new URL('/api/post',srv.board.url),{
    method:'POST',body:JSON.stringify({roomId:'r',...body})})).json()
  const rpc=(payload,action='room_post',agent='keith')=>callBroker({
    pipePath,auth:agent==='keith'?adminToken:srv.key,agent,action,payload:{roomId:'r',...payload}})
  return {...srv,close,board,rpc,s:srv.store,boardUrl:srv.board.url}
}
const count=(s,table)=>s.get('SELECT count(*) n FROM '+table).n

test('C01 C03 C07 Board + MCP single source and stable replay',async t=>{
  const {s,board,rpc}=await open(t)
  const body={content:'@codex run',idempotencyKey:'one'}
  const a=await board(body)
  assert.equal(a.ok,true)
  assert.equal((await board(body)).posted.msgId,a.posted.msgId)
  const b=await rpc(body)
  assert.equal(b.data.msgId,a.posted.msgId)
  assert.equal(count(s,'tasks'),1)
  assert.equal(count(s,'messages'),1)
  const task=s.getTask(a.dispatched[0].taskId)
  assert.equal(task.source_msg_id,a.posted.msgId)
  assert.equal(task.exec_status,'queued')
  assert.equal((await rpc({...body,content:'different'})).ok,false)
  assert.equal((await rpc({sender:'keith',content:'@all spoof'},'room_post','dsh')).ok,false)
  assert.equal(count(s,'messages'),1)
})

test('C02 C11 group targets charged once including Muse, even on retry',async t=>{
  const {s,board}=await open(t)
  const input={content:'@所有人 @codex',mentions:['codex','all'],idempotencyKey:'fan'}
  const {posted}=await board(input)
  await board(input)
  assert.equal(count(s,'messages'),1)
  assert.equal(count(s,'tasks'),3)
  assert.equal(count(s,'outbox'),1)
  assert.equal(s.countWakeupWindow({roomId:'r',sender:'keith',kind:'broadcast'}),1)
  for(const row of s.all('SELECT * FROM tasks')) assert.equal(row.source_msg_id,posted.msgId)
})

test('C10 invalid final target rolls back earlier tasks, Muse, dedup and budget',async t=>{
  const {s,rpc}=await open(t)
  const input={content:'@muse @codex @dsh',models:{dsh:42},idempotencyKey:'retry'}
  assert.equal((await rpc(input)).ok,false)
  for(const table of ['tasks','messages','request_dedup','outbox']) assert.equal(count(s,table),0)
  assert.equal(s.countWakeupWindow({roomId:'r',sender:'keith'}),0)
  assert.equal((await rpc({...input,models:{}})).ok,true)
  assert.equal(s.countWakeupWindow({roomId:'r',sender:'keith',kind:'broadcast'}),1)
})

test('C06 Board, MCP post/dispatch and Cloud use source msgId and keep sender',async t=>{
  const attempts=[]
  const {s,board,rpc,taskService,outbox}=await open(t,{pushMuse:async p=>{attempts.push(p);return ok()}})
  const a=await board({content:'@muse board'})
  const b=await rpc({content:'@muse post'})
  const c=await rpc({prompt:'direct',targetAgent:'muse'},'task_dispatch')
  const item={id:'remote',owner:'muse',payload:{roomId:'r',prompt:'@muse @codex cloud'}}
  const d=taskService.submitCloud(item,{actor:'muse'})
  assert.equal(taskService.submitCloud(item,{actor:'muse'}).deduplicated,true)
  await outbox.requestFlush()
  const ids=[a.posted.msgId,b.data.msgId,c.data.msgId,d.msgId]
  assert.deepEqual(attempts.map(p=>p.msgId),ids)
  for(const p of attempts) {
    assert.ok(Number.isSafeInteger(p.msgId))
    assert.equal(p.idempotencyKey,'muse:r:'+p.msgId)
    assert.equal(p.source_msg_id,p.msgId)
  }
  assert.equal(s.get('SELECT origin_agent FROM tasks').origin_agent,'muse')
  assert.equal(s.countWakeupWindow({roomId:'r',sender:'keith',kind:'direct'}),3)
  assert.equal(s.countWakeupWindow({roomId:'r',sender:'muse',kind:'broadcast'}),1)
  assert.equal(count(s,'messages'),4)
})

test('C08 C09 HTTP 500 and business rejection back off with the same key',async t=>{
  const keys=[]
  const {s,rpc,outbox}=await open(t,{pushMuse:async p=>{
    keys.push(p.idempotencyKey)
    if(keys.length===1) return Response.json({ok:true},{status:500})
    return Response.json({ok:keys.length===3})
  }})
  await rpc({content:'@muse test'})
  for(const pattern of [/500/,/rejected/]) {
    await outbox.requestFlush()
    const row=s.get('SELECT * FROM outbox')
    assert.equal(row.status,'pending')
    assert.match(row.last_error,pattern)
    assert.ok(row.next_attempt_at>row.updated_at)
    s.run('UPDATE outbox SET next_attempt_at=0')
  }
  await outbox.requestFlush()
  assert.equal(s.get('SELECT status FROM outbox').status,'sent')
  assert.equal(keys.length,3)
  assert.equal(new Set(keys).size,1)
})

test('B09 failed reply transaction survives restart without rerunning adapter',async t=>{
  const baseDir=temp(t)
  let calls=0
  const opts={baseDir,autoDispatch:true,createDispatcher:args=>createLocalDispatcher({...args,adapters:{
    codex:async()=>{calls++;return {resultText:'answer @muse',evidence:{timestamp:1,pid:1}}}
  }})}
  const first=await open(t,opts)
  first.s.db.exec(`CREATE TRIGGER block_return BEFORE UPDATE OF reply_status ON tasks
    WHEN NEW.reply_status='returned' BEGIN SELECT RAISE(ABORT,'simulated crash'); END;`)
  const req={prompt:'do it',targetAgent:'codex',idempotencyKey:'once'}
  const id=(await first.rpc(req,'task_dispatch')).data.taskId
  for(let i=0;i<100 && !first.s.get('SELECT 1 FROM outbox WHERE attempts>0');i++) await delay(10)
  assert.equal(first.s.getTask(id).exec_status,'completed')
  assert.equal(first.s.getTask(id).reply_status,'pending_return')
  assert.equal(count(first.s,'messages'),1)
  assert.match(first.s.get('SELECT last_error FROM outbox').last_error,/simulated crash/)
  first.s.db.exec('DROP TRIGGER block_return; UPDATE outbox SET next_attempt_at=0')
  await first.close()
  const second=await open(t,opts)
  await second.outbox.requestFlush()
  assert.equal((await second.rpc(req,'task_dispatch')).data.taskId,id)
  assert.equal(second.s.getTask(id).reply_status,'returned')
  assert.equal(count(second.s,'messages'),2)
  assert.equal(second.s.get("SELECT task_id FROM messages WHERE msg_type='reply'").task_id,id)
  assert.equal(count(second.s,'outbox'),1)
  assert.equal(calls,1)
})

test('Board state excludes legacy internal records and keeps real chat',async t=>{
  const srv=await open(t)
  const {s,board}=srv
  await board({content:'real'})
  for (const type of ['queue','dispatch']) s.run("INSERT INTO messages(room_id,sender,mentions_json,msg_type,content,created_at) VALUES('r','keith','[]',?,'internal',1)",type)
  const state=await (await boardFetch(new URL('/api/state?roomId=r',srv.boardUrl))).json()
  assert.deepEqual(state.messages.map(m=>m.content),['real'])
})

test('submitCloud rejects missing or blank roomId instead of falling back to main-group',async t=>{
  const {s,taskService}=await open(t)
  for (const [idx, badRoom] of [undefined, null, '', '   '].entries()) {
    assert.throws(
      () => taskService.submitCloud({ id: `bad-room-${idx}`, owner: 'muse', payload: { roomId: badRoom, prompt: 'no fallback' } }, { actor: 'muse' }),
      /missing roomId/
    )
  }
  assert.equal(count(s,'messages'),0)
  assert.equal(count(s,'tasks'),0)
  const okRes = taskService.submitCloud({ id: 'trimmed-room', owner: 'muse', payload: { roomId: '  room-topic-1  ', msgType: 'reply', prompt: 'scoped reply' } }, { actor: 'muse' })
  assert.equal(s.get('SELECT room_id FROM messages WHERE msg_id=?', okRes.msgId).room_id, 'room-topic-1')
})

test('P0-2b payload override ignored; controlled override with legacy auth rejected', async t => {
  const { taskService } = await open(t)
  // hop 链：codex→muse (hops1) → muse→codex (hops2)；keith 第 3 跳 hops=3 超 MAX_MENTION_HOPS=2
  const a = taskService.submit('room_post', { roomId: 'r', sender: 'codex', content: '@muse a', mentions: ['muse'] }, { actor: 'codex' })
  const b = taskService.submit('room_post', { roomId: 'r', sender: 'muse', content: '@codex b', mentions: ['codex'], parentMsgId: a.msgId }, { actor: 'muse' })
  // payload 自报 override 应被忽略 → 仍抛 hop limit
  assert.throws(() => taskService.submit('room_post', { roomId: 'r', sender: 'keith', content: '@muse d', mentions: ['muse'], parentMsgId: b.msgId, override: true }, { actor: 'keith', override: false }), /hop limit/)
  // legacy 凭据下受控 override 也须拒绝 → 抛 hop limit
  assert.throws(() => taskService.submit('room_post', { roomId: 'r', sender: 'keith', content: '@muse d', mentions: ['muse'], parentMsgId: b.msgId }, { actor: 'keith', override: true, authActor: { agentId: 'keith', legacy: true } }), /hop limit/)
  // 受控非 legacy override 放行（hops=3 但 keith + override 绕过 hop limit）
  const ok = taskService.submit('room_post', { roomId: 'r', sender: 'keith', content: '@muse d', mentions: ['muse'], parentMsgId: b.msgId }, { actor: 'keith', override: true })
  assert.ok(ok.msgId)
})
