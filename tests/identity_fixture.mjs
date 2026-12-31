import {randomUUID, createHash} from 'node:crypto'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {startBrokerServer as start} from '../broker/server.mjs'
import {startBoardHttpServer as board} from '../broker/board_http.mjs'
import {resolveAuthActor} from '../broker/auth.mjs'
export {BOARD_SYNC_LIMITS, collectBoardSyncSnapshot} from '../broker/server.mjs'

export const adminToken = randomUUID()
const registry = {version:1, allowLegacySharedKey:true, keys:[{
  agent:'keith', keyId:'offline-admin', revokedAt:null, scopes:['control:admin'],
  tokenHash:createHash('sha256').update(adminToken).digest('hex')
}]}
export function startBrokerServer(options) {
  const authDir = options.baseDir
  writeFileSync(join(authDir,'agent-keys.json'), JSON.stringify(registry))
  return start({...options,authDir})
}
export function startBoardHttpServer(options) {
  return board({...options,authenticate:token=>resolveAuthActor(token,null,registry)})
}
export function boardFetch(url,init={}) {
  const headers = new Headers(init.headers)
  headers.set('Authorization','Bearer '+adminToken)
  return globalThis.fetch(url,{...init,headers})
}