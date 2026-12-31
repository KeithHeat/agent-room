import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createMailboxApp,memoryStorage} from '../cloud/mailbox_core.mjs'
import {d1Storage} from '../cloud/worker.mjs'

const pc = 'pc-broker', enqueue = '/v1/inbox/enqueue', poll = '/v1/outbox/poll'
const result = '/v1/outbox/result', revoke = '/v1/admin/revoke'
const secrets = Object.fromEntries(['muse','codex','antigravity','dsh',pc,'admin'].map(a=>[a,crypto.randomUUID()]))
const enc = new TextEncoder()

async function sqlite(t) {
  const db = new DatabaseSync(':memory:')
  t.after(()=>db.close())
  function prepare(query,...args) {
    const s = db.prepare(query)
    return {
      bind: (...values)=>prepare(query,...values),
      first: ()=>s.get(...args),
      all: ()=>({results:s.all(...args)}),
      run: ()=>s.columns().length ? {results:s.all(...args)} : {meta:s.run(...args)}
    }
  }
  return d1Storage({prepare,batch: statements=>statements.map(s=>s.run())})
}

for (const factory of [memoryStorage,sqlite]) {
  function check(name,fn) {
    test(factory.name+' '+name,async t=>{
      let time = Date.now()
      const app = createMailboxApp(await factory(t),{secrets,now:()=>time})
      async function send(agent='muse',path=enqueue,data={},expected=200,opts={}) {
        const method = (path.startsWith('/v1/tasks/') || path === '/v1/board/state' || path === '/v1/muse/inbox') ? 'GET' : 'POST'
        const body = method==='GET' ? undefined : JSON.stringify(data)
        const stamp = time+(opts.offset||0), nonce = opts.nonce || crypto.randomUUID()
        const headers = {}
        if (agent) {
          const key = await crypto.subtle.importKey('raw',enc.encode(secrets[agent]),{name:'HMAC',hash:'SHA-256'},false,['sign'])
          const msg = [method,path,stamp,nonce,body].join('\n')
          const sig = await crypto.subtle.sign('HMAC',key,enc.encode(msg))
          Object.assign(headers,{'X-Agent':agent,'X-Timestamp':stamp,'X-Nonce':nonce,
            'X-Signature':opts.bad ? '0'.repeat(64) : Buffer.from(sig).toString('hex')})
        }
        const res = await app.fetch(new Request('https://local'+path,{method,headers,body}))
        assert.equal(res.status,expected,path)
        return res.json()
      }
      await fn(send,()=>{time+=61000})
    })
  }
  check('missing credentials',s=>s(null,enqueue,{},401))
  check('invalid MAC',s=>s('muse',enqueue,{},401,{bad:true}))
  check('nonce replay',async s=>{
    await s('muse',enqueue,{},200,{nonce:'same'})
    await s('muse',enqueue,{},401,{nonce:'same'})
  })
  check('volatile routes reject nonce replay',async s=>{
    const {id}=await s('muse',enqueue,{idempotencyKey:'volatile-read-task'})
    const routes=[['pc-broker',poll,{}],['muse','/v1/muse/inbox',undefined],['muse','/v1/board/state',undefined],['muse','/v1/tasks/'+id,undefined]]
    for (const [i,[agent,path,data]] of routes.entries()) {
      const nonce='volatile-replay-'+i
      await s(agent,path,data,200,{nonce})
      await s(agent,path,data,401,{nonce})
    }
  })
  check('volatile nonce stays blocked for the full signature window',async (s,advance)=>{
    const nonce='future-stamp-replay'
    await s(pc,poll,{},200,{nonce,offset:30000})
    advance()
    await s(pc,poll,{},401,{nonce,offset:-31000})
  })
  check('revoked agents stay blocked on volatile routes',async s=>{
    const {id}=await s('muse',enqueue,{idempotencyKey:'revoked-read-task'})
    const routes=[['pc-broker',poll,{}],['muse','/v1/muse/inbox',undefined],['muse','/v1/board/state',undefined],['muse','/v1/tasks/'+id,undefined]]
    for (const [agent,path,data] of routes) await s(agent,path,data)
    await s('admin',revoke,{agent:'pc-broker'})
    await s('admin',revoke,{agent:'muse'})
    for (const [agent,path,data] of routes) await s(agent,path,data,403)
  })
  check('all write routes keep nonce replay protection',async s=>{
    const replay=async (agent,path,data)=>{
      const nonce='write-replay-'+crypto.randomUUID()
      await s(agent,path,data,200,{nonce})
      await s(agent,path,data,401,{nonce})
    }
    const {id}=await s('muse',enqueue,{idempotencyKey:'write-nonce-result'})
    const task=(await s(pc,poll)).tasks[0]
    assert.equal(task.id,id)
    await replay(pc,result,{id,leaseId:task.leaseId,status:'completed',evidence:{ok:true}})
    await replay('muse',enqueue,{idempotencyKey:'write-nonce-task'})
    await replay(pc,'/v1/muse/enqueue',{roomId:'room',content:'hello'})
    const {item}=await s(pc,'/v1/muse/enqueue',{roomId:'room',content:'ack-me'})
    const ackNonce='write-replay-'+crypto.randomUUID()
    await s('muse','/v1/muse/ack',{ids:[item.id]},200,{nonce:ackNonce})
    await s('muse','/v1/muse/ack',{ids:[item.id]},401,{nonce:ackNonce})
    await replay(pc,'/v1/board/sync',{rooms:[],messages:[],tasks:[],bindings:[],pendingApprovals:[]})
    await replay('admin',revoke,{agent:'codex'})
  })
  check('timestamp window',async s=>{
    for (const offset of [-61000,61000]) await s('muse',enqueue,{},401,{offset})
  })
  check('independent revocation',async s=>{
    await s('codex',revoke,{agent:'muse'},403)
    await s('admin',revoke,{agent:'muse'})
    await s('muse',enqueue,{},403)
    for (const a of ['codex','dsh','antigravity']) await s(a)
  })
  check('offline delivery and idempotent reconnect',async (s,advance)=>{
    const input = {idempotencyKey:'key',command:'example'}
    const {id,status} = await s('muse',enqueue,input)
    assert.equal(status,'queued')
    advance()
    await s('dsh',poll,{},403)
    await s('dsh',result,{},403)
    await s('dsh','/v1/tasks/'+id,{},403)
    const leases = (await Promise.all([s(pc,poll),s(pc,poll)])).flatMap(r=>r.tasks)
    assert.equal(leases.length,1)
    assert.equal(leases[0].status,'leased')
    const report = {id,leaseId:leases[0].leaseId,status:'completed',evidence:{ok:true},result:42}
    const done = await s(pc,result,report)
    assert.equal(done.status,'completed')
    assert.deepEqual(done.evidence,report.evidence)
    advance()
    assert.deepEqual(await s(pc,result,report),done)
    assert.deepEqual(await s('muse','/v1/tasks/'+id),done)
    assert.deepEqual(await s('muse',enqueue,input),done)
    assert.deepEqual((await s(pc,poll)).tasks,[])
  })
  check('expired lease fencing and failure',async (s,advance)=>{
    const {id} = await s()
    const claim = async ()=> (await s(pc,poll)).tasks[0].leaseId
    const report = {id,leaseId:await claim(),status:'failed',evidence:'error'}
    advance()
    const leaseId = await claim()
    await s(pc,result,report,409)
    assert.equal((await s(pc,result,{...report,leaseId})).status,'failed')
    assert.deepEqual((await s(pc,poll)).tasks,[])
  })
  check('muse signed GET /v1/board/state reads synced bindings and pendingApprovals without admin secret',async (s)=>{
    await s(pc,'/v1/board/sync',{rooms:[{room_id:'main-group',title:'主群'}],messages:[],tasks:[],bindings:[{room_id:'main-group',agent:'codex',model:'gpt-6.3-astra'}],pendingApprovals:[{approvalId:'a1',status:'pending'}]})
    await s('codex','/v1/board/state',undefined,403)
    const snap = await s('muse','/v1/board/state')
    assert.equal(snap.ok,true)
    assert.equal(snap.rooms.length,1)
    assert.equal(snap.bindings[0].agent,'codex')
    assert.equal(snap.pendingApprovals[0].approvalId,'a1')
  })
}

test('sqlite volatile authorize uses zero D1 writes and pruning is throttled to five minutes',async t=>{
  const db = new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const log = []
  const mutating = /^\s*(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|REPLACE)\b/i
  function prepare(query,...args) {
    const st = db.prepare(query)
    return {
      bind: (...values)=>prepare(query,...values),
      first: ()=>st.get(...args),
      run: ()=>{
        log.push(query)
        return st.columns().length ? {results:st.all(...args)} : {meta:st.run(...args)}
      }
    }
  }
  const storage = await d1Storage({prepare,batch:statements=>statements.map(st=>st.run())})
  log.length = 0
  const now = Date.now()
  assert.equal(await storage.authorize('muse','volatile:1',now+60000,now,{volatile:true}),200)
  assert.equal(await storage.authorize('muse','volatile:1',now+60000,now,{volatile:true}),401)
  assert.equal(log.filter(q=>mutating.test(q)).length,0)
  assert.equal(await storage.authorize('muse','write:1',now+60000,now),200)
  assert.equal(await storage.authorize('muse','write:1',now+60000,now),401)
  for (const [i,delta] of [[2,1000],[3,299999]]) await storage.authorize('muse','write:'+i,now+60000,now+delta)
  const prunes = ()=>log.filter(q=>/^DELETE FROM nonces WHERE expiry < \?/.test(q)).length
  assert.equal(prunes(),1)
  await storage.authorize('muse','write:4',now+120000,now+300000)
  assert.equal(prunes(),2)
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='nonce_expiry'").get(),undefined)
  await storage.revoke('muse')
  log.length = 0
  assert.equal(await storage.authorize('muse','volatile:2',now+60000,now,{volatile:true}),403)
  assert.equal(log.filter(q=>mutating.test(q)).length,0)
})

