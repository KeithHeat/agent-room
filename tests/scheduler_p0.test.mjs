import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {createStore} from '../core/store.mjs'
import {createRouter} from '../core/router.mjs'
import {createLocalDispatcher} from '../broker/dispatcher.mjs'
import {startBrokerServer} from '../broker/server.mjs'
import {createScheduler} from '../broker/scheduler.mjs'

const proof = {timestamp:1,pid:1}
const result = {resultText:'ok', evidence:proof}
const input = roomId => ({roomId,sender:'keith',targetAgent:'codex',prompt:roomId,mode:'parallel'})
const count = s => s.get('SELECT count(*) n FROM execution_slots').n
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(),'scheduler-p0-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
async function until(predicate) {
  for (let i=0;i<200;i++) {
    if (predicate()) return
    await delay(10)
  }
  assert.fail('condition timed out')
}
function fixture(t,adapter) {
  const store = createStore(':memory:')
  const router = createRouter(store)
  const dispatcher = createLocalDispatcher({store,router,adapters:{codex:adapter}})
  t.after(async()=>{await dispatcher.scheduler.stop(); store.close()})
  return {s:store,r:router,d:dispatcher,send:room=>router.dispatchTask(input(room)).taskId}
}

test('A01 A02 A03 A06: cap two, FIFO after success/failure, no overtaking',async t=>{
  const started = [], gates = []
  const {s,send,d} = fixture(t,({taskId})=>{
    started.push(taskId)
    const gate = Promise.withResolvers()
    gates.push(gate)
    return gate.promise
  })
  t.after(()=>gates.forEach(g=>g.resolve(result)))
  const ids = ['a','b','c','d'].map(send)
  assert.equal(count(s),0)
  d.scheduler.start()
  await until(()=>started.length===2)
  assert.equal(count(s),2)
  gates[0].resolve(result)
  ids.push(send('e'))
  await until(()=>started.length===3)
  gates[1].reject(Error('adapter failed'))
  await until(()=>started.length===4)
  assert.equal(s.getTask(ids[1]).exec_status,'failed')
  gates[2].resolve(result)
  await until(()=>started.length===5)
  gates.slice(3).forEach(g=>g.resolve(result))
  await until(()=>!count(s))
  assert.deepEqual(started,ids)
})

test('A07: same session serializes through cancellation cleanup',async t=>{
  let signal, calls=0
  const gate = Promise.withResolvers()
  const {s,r,d,send} = fixture(t,args=>{
    signal=args.signal
    return ++calls===1 ? gate.promise : result
  })
  d.scheduler.start()
  const a=send('same'), b=send('same')
  await until(()=>calls===1)
  r.cancelTask({sender:'keith',taskId:a})
  assert.ok(signal.aborted)
  assert.equal(s.getTask(a).exec_status,'cancel_requested')
  assert.equal(count(s),1)
  assert.equal(s.getTask(b).exec_status,'queued')
  gate.resolve(result)
  await until(()=>s.getTask(b).exec_status==='completed')
  assert.equal(s.getTask(a).exec_status,'cancelled')
  assert.equal(count(s),0)
})

test('B01 B02 B10: disk reopen, expired claim retried once, stale finish fenced',t=>{
  const path=join(temp(t),'test.db')
  let s=createStore(path)
  const r=createRouter(s)
  const id=r.dispatchTask(input('a')).taskId
  const other=r.dispatchTask(input('b')).taskId
  const old=s.claimNextTask('codex')
  s.run('UPDATE execution_slots SET expires_at=0')
  s.close()
  s=createStore(path)
  try {
    s.reconcileOnStartup('new')
    const fresh=s.claimNextTask('codex')
    assert.equal(fresh.taskId,id)
    assert.equal(fresh.attempt_no,2)
    assert.equal(s.heartbeatSlot(id,old.attemptId),false)
    assert.equal(s.finishAttempt(id,old.attemptId,'completed',proof,'late'),null)
    assert.equal(count(s),1)
    assert.equal(s.claimNextTask('codex').taskId,other)
    assert.equal(s.finishAttempt(id,fresh.attemptId,'completed',proof,'fresh').result_text,'fresh')
    assert.equal(s.finishAttempt(id,old.attemptId,'failed',proof),null)
    assert.equal(s.getTask(id).result_text,'fresh')
  } finally {s.close()}
})

test('B06 B07: orphan, terminal, unconfirmed and preallocated slots do not block agent',t=>{
  const {s,send}=fixture(t)
  const ids=['a','b','c','d','e','f'].map(send)
  for (const [i,status] of ['running','accepted','delivered','completed','unknown','queued'].entries()) {
    s.run('UPDATE tasks SET exec_status=? WHERE task_id=?',status,ids[i])
    s.run('INSERT INTO execution_slots(task_id) VALUES(?)',ids[i])
  }
  s.run("INSERT INTO execution_slots(task_id) VALUES('orphan')")
  assert.equal(s.reconcileOnStartup('new'),3)
  assert.equal(s.reconcileOnStartup('new'),0)
  assert.equal(count(s),0)
  for (const id of ids.slice(0,3)) assert.equal(s.getTask(id).exec_status,'unknown')
  assert.equal(s.claimNextTask('codex').taskId,ids[5])
})

test('paused/archived, dependency and Muse exclusion; valid leases survive reconciliation',t=>{
  const {s,r,send}=fixture(t)
  const a=send('a'),b=send('b'),c=send('c')
  r.addDependency(b,a)
  s.run("UPDATE rooms SET status='paused' WHERE room_id='a'")
  s.run("UPDATE rooms SET status='archived' WHERE room_id='c'")
  r.dispatchTask({...input('z'),targetAgent:'muse'})
  assert.equal(s.claimNextTask('muse'),null)
  assert.equal(s.claimNextTask('codex'),null)
  s.run("UPDATE rooms SET status='active' WHERE room_id='a'")
  const claimed=s.claimNextTask('codex')
  s.reconcileOnStartup('other')
  assert.equal(count(s),1)
  assert.equal(s.claimNextTask('codex'),null)
  s.finishAttempt(a,claimed.attemptId,'completed',proof)
  assert.equal(s.claimNextTask('codex').taskId,b)
  assert.equal(s.getTask(c).exec_status,'queued')
})

test('periodic fallback finds unsignalled work and renews its lease',async t=>{
  const {s,send}=fixture(t)
  const gate=Promise.withResolvers()
  const scheduler=createScheduler({store:s,scanMs:20,leaseMs:500,executeClaim:async c=>{
    await gate.promise
    s.finishAttempt(c.taskId,c.attemptId,'completed',proof)
  }})
  scheduler.start()
  try {
    await delay(40)
    send('missed')
    await until(()=>s.get('SELECT 1 FROM execution_slots WHERE heartbeat_at>acquired_at'))
  } finally {gate.resolve(); await scheduler.stop()}
  assert.equal(count(s),0)
})

test('Broker with Board disabled starts local scheduler and closes cleanly',async t=>{
  const baseDir=temp(t)
  const pipePath=process.platform==='win32' ? String.raw`\\.\pipe\LOCAL\p0-${randomUUID()}` : join(baseDir,'p0.sock')
  const srv=await startBrokerServer({baseDir,pipePath,enableBoard:false,
    createDispatcher:opts=>createLocalDispatcher({...opts,adapters:{codex:async()=>result}})})
  try {
    const id=srv.router.dispatchTask(input('headless')).taskId
    await until(()=>srv.store.getTask(id).exec_status==='completed')
    assert.equal(count(srv.store),0)
  } finally {await srv.close()}
})

test('legacy database migrates in place and reopens idempotently',t=>{
  const path=join(temp(t),'legacy.db')
  let s=createStore(path)
  const id=createRouter(s).dispatchTask(input('legacy')).taskId
  s.db.exec(`DROP TABLE execution_slots;
    CREATE TABLE execution_slots(task_id TEXT PRIMARY KEY);
    INSERT INTO execution_slots SELECT task_id FROM tasks;
    DROP INDEX fifo;
    ALTER TABLE tasks DROP COLUMN queue_seq;
    ALTER TABLE tasks DROP COLUMN attempt_no;`)
  s.close()
  for (let i=0;i<2;i++) {
    s=createStore(path)
    try {
      s.reconcileOnStartup()
      assert.equal(s.getTask(id).attempt_no,0)
      assert.ok(s.getTask(id).queue_seq)
      assert.equal(count(s),0)
      if (i) assert.equal(s.claimNextTask('codex').taskId,id)
    } finally { s.close() }
  }
})

test('unconfirmed stop isolates that session while unrelated work drains',async t=>{
  const {s,d,send}=fixture(t,async ({taskId})=>{
    if (s.getTask(taskId).room_id==='old')
      throw Object.assign(Error('stop timed out'),{code:'STOP_UNCONFIRMED'})
    return result
  })
  const a=send('old'), b=send('old'), c=send('other')
  d.scheduler.start()
  await until(()=>s.getTask(c).exec_status==='completed')
  await delay(20)
  assert.equal(s.getTask(a).exec_status,'unknown')
  assert.equal(s.getTask(b).exec_status,'queued')
  assert.equal(count(s),0)
})
