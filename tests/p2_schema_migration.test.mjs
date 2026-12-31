import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../core/store.mjs'

function open(t) {
  const store = createStore(':memory:')
  t.after(() => store.close())
  return store
}
const task = s => s.createTask({roomId:'r',originAgent:'codex',targetAgent:'dsh',prompt:'keep me'}).task_id
const columns = {
  tasks: 'title collab_state blocked_reason blocked_owner unblock_condition contract_id contract_version turn_posted_msg_id',
  write_claims: 'resource_tier preauthorized_patterns_json decision_level',
  collab_decisions: 'decision_level test_gate_json',
}
function checkSchema(s) {
  for (const [table, fields] of Object.entries(columns)) {
    const names = s.all('PRAGMA table_info('+table+')').map(c=>c.name)
    for (const field of fields.split(' ')) assert.ok(names.includes(field),field)
  }
  for (const name of ['contracts','message_deliveries','task_contexts','idx_contracts_latest','idx_msg_deliveries_room_agent']) {
    assert.ok(s.get('SELECT 1 FROM sqlite_master WHERE name=?',name),name)
  }
}

test('fresh schema and pre-Phase-2 migration survive reopen', t => {
  const file = join(mkdtempSync(join(tmpdir(),'p2-schema-')),'test.db')
  let s = createStore(file)
  t.after(()=>s.close())
  checkSchema(s)
  const id = task(s)
  for (const table of ['contracts','task_contexts','message_deliveries']) s.db.exec('DROP TABLE '+table)
  for (const [table, fields] of Object.entries(columns)) {
    for (const field of fields.split(' ')) s.db.exec('ALTER TABLE '+table+' DROP COLUMN '+field)
  }
  s.close()
  s = createStore(file)
  checkSchema(s)
  assert.equal(s.getTask(id).collab_state,'pending')
  assert.equal(s.getTask(id).prompt,'keep me')
  s.markTaskTurnPosted(id,42,{now:50})
  s.saveTaskContext(id,{roomId:'r',goal:'keep',writeScope:['core'],lastTestResult:{ok:true}})
  s.close()
  s = createStore(file)
  checkSchema(s)
  assert.equal(s.getTask(id).turn_posted_msg_id,42)
  s.saveTaskContext(id,{stage:'reviewing'},{now:60})
  const ctx = s.getTaskContext(id)
  assert.deepEqual(ctx.writeScope,['core'])
  assert.deepEqual(ctx.lastTestResult,{ok:true})
  assert.equal(ctx.updatedAt,60)
  assert.equal(ctx.stage,'reviewing')
})

test('contracts preserve versions, JSON and creation time', t => {
  const s=open(t), base={contractId:'c',owner:'codex',version:1}
  assert.equal(s.getContract('c'),null)
  s.saveContract({...base,participants:['dsh'],diff:{a:1}},{now:5})
  s.saveContract({...base,status:'frozen',frozenAt:6},{now:6})
  s.saveContract({...base,version:2})
  assert.equal(s.getContract('c').version,2)
  const old=s.getContract('c',1)
  assert.equal(old.createdAt,5)
  assert.deepEqual(old.diff,{a:1})
  assert.deepEqual(s.listContracts({contractId:'c',status:'frozen'}),[old])
  assert.throws(()=>s.saveContract({...base,status:'bad'}),/invalid/)
})

test('delivery, wakeup and acknowledgement are independent per recipient', t => {
  const s=open(t), d={msgId:1,roomId:'r',agent:'dsh'}
  s.upsertMessageDelivery({...d,deliveryStatus:'delivered',deliveredAt:4,incrementAttempt:true})
  const row=s.upsertMessageDelivery({...d,wakeupStatus:'throttled',incrementAttempt:true})
  assert.equal(row.attempts,2)
  assert.equal(row.deliveryStatus,'delivered')
  assert.equal(row.deliveredAt,4)
  assert.equal(row.acked,false)
  assert.equal(row.ackedAt,null)
  s.upsertMessageDelivery({...d,agent:'muse'})
  s.run('INSERT INTO collab_broadcast_acks(msg_id,room_id,agent,acked_at) VALUES(?,?,?,?)',1,'r','dsh',9)
  const [ack]=s.listMessageDeliveries({...d,limit:1})
  assert.equal(ack.acked,true)
  assert.equal(ack.ackedAt,9)
  assert.equal(s.listMessageDeliveries({agent:'muse'})[0].acked,false)
  assert.equal(s.listMessageDeliveries({roomId:'other'}).length,0)
  for (const key of ['deliveryStatus','wakeupStatus']) assert.throws(()=>s.upsertMessageDelivery({...d,[key]:'bad'}),/invalid/)
})

test('collaboration state validates all eight states independently of execution', t => {
  const s=open(t), id=task(s)
  for (const state of 'pending ready running blocked reviewing changes_requested accepted integrated'.split(' ')) {
    s.setTaskCollabState(id,state,state==='blocked'?{blockedReason:'wait',blockedOwner:'dsh',unblockCondition:'done'}:{})
    assert.equal(s.getTask(id).collab_state,state)
    assert.equal(s.getTask(id).blocked_owner,state==='blocked'?'dsh':null)
  }
  assert.throws(()=>s.setTaskCollabState(id,'done'),/invalid/)
  assert.equal(s.getTask(id).collab_state,'integrated')
  assert.equal(s.getTask(id).exec_status,'queued')
})
