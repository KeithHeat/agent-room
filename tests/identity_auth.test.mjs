import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { resolveAuthActor, authorize, mailboxActor } from '../broker/auth.mjs'
import { startBrokerServer } from '../broker/server.mjs'
import { callBroker } from '../broker/client.mjs'
import { startBoardHttpServer } from '../broker/board_http.mjs'

const token = randomUUID(), shared = randomUUID()
const entry = { agent:'codex', keyId:'test', tokenHash:createHash('sha256').update(token).digest('hex'),
  revokedAt:null, scopes:['room:read','room:post'] }
const keys = { version:1, allowLegacySharedKey:true, keys:[entry] }

test('identity, revocation and migration', () => {
  const auth = resolveAuthActor(token,null,keys,shared)
  assert.equal(auth.agentId,'codex')
  assert.ok(Object.isFrozen(auth) && Object.isFrozen(auth.scopes))
  assert.throws(()=>authorize(auth,'room_pause'),{status:403})
  assert.throws(()=>resolveAuthActor(token,'muse',keys,shared),{code:'FORBIDDEN_IMPERSONATION'})
  for (const patch of [{revokedAt:1},{expiresAt:1}]) {
    assert.throws(()=>resolveAuthActor(token,'codex',{...keys,keys:[{...entry,...patch}]},token),{status:401})
  }
  assert.throws(()=>resolveAuthActor(shared,'codex',keys,shared),{status:401})
  assert.throws(()=>resolveAuthActor(shared,'keith',keys,shared),{code:'LEGACY_PRIVILEGE_DENIED'})
  const old = resolveAuthActor(shared,'dsh',keys,shared)
  assert.throws(()=>authorize(old,'room_post',{override:true}),{code:'LEGACY_PRIVILEGE_DENIED'})
  assert.throws(()=>resolveAuthActor(shared,'dsh',{...keys,allowLegacySharedKey:false},shared),{status:401})
})

test('isolated pipe authenticates before heartbeat',async t=>{
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(),'identity-'))
  const pipePath = process.platform==='win32' ? String.fromCharCode(92).repeat(2)+['.','pipe',randomUUID()].join(String.fromCharCode(92)) : path.join(baseDir,'socket')
  fs.writeFileSync(path.join(baseDir,'agent-keys.json'),JSON.stringify(keys))
  const app = await startBrokerServer({baseDir,authDir:baseDir,pipePath,autoDispatch:false,diagLog:null})
  t.after(()=>app.close())
  const call = (action,payload={},agent='codex')=>callBroker({pipePath,auth:token,agent,action,payload})
  const heartbeat=()=>app.store.all('SELECT last_heartbeat_at FROM agent_capabilities WHERE agent=?','codex')
  const before=heartbeat()
  assert.equal((await call('health',{},'muse')).error.code,'FORBIDDEN_IMPERSONATION')
  for (const action of ['room_read','bind_session','broadcast_ack']) {
    assert.equal((await call(action,{agent:'dsh'})).error.status,403)
  }
  assert.equal((await call('room_pause',{roomId:'r'})).error.status,403)
  assert.deepEqual(heartbeat(),before)
  assert.equal((await call('health')).ok,true)
  assert.ok(heartbeat()[0].last_heartbeat_at)
})

test('board controls preserve authenticated actor and version',async t=>{
  const board=await startBoardHttpServer({port:0,authenticate:value=>resolveAuthActor(value,null,{...keys,keys:[{...entry,agent:'keith'}]},shared),store:{ensureRoom(){}},diagLog:null,
    router:{pauseRoom:({actor,roomId})=>({actor,roomId})},controlService:{executeControl:({payload})=>({result:{ok:true,...payload}})}})
  t.after(()=>board.close())
  const post=async (url,body)=>fetch(new URL(url,board.url),{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(body)})
  assert.equal((await fetch(new URL('/api/rooms/r/pause',board.url),{method:'POST'})).status,401)
  assert.equal((await post('/api/rooms/r/pause',{actor:'muse'})).status,403)
  assert.equal((await (await post('/api/rooms/r/pause',{})).json()).actor,'keith')
  assert.equal((await post('/api/sessions/recover',{mode:'auto'})).status,409)
  const result=await (await post('/api/sessions/recover',{roomId:'r',agent:'codex',expectedVersion:3})).json()
  assert.equal(result.action,'recover_session')
  assert.equal(result.expectedVersion,3)
})

test('mailbox rejects missing or invalid principals and untrusted transport with audit',()=>{
  const events=[]
  const audit=(...event)=>events.push(event)
  const url='https://mailbox.invalid'
  for (const [endpoint,owner] of [[url,undefined],[url,'unknown'],[url,'keith'],['http://mailbox.invalid','muse']]) {
    assert.throws(()=>mailboxActor(endpoint,owner,audit),{status:403})
  }
  assert.equal(events.length,4)
  assert.ok(events.every(e=>e[2]==='auth.impersonation_blocked'))
  assert.equal(mailboxActor(url,'dsh',audit).agentId,'dsh')
})
