import path from 'node:path'
import { createHash } from 'node:crypto'

export const canonical = (value) => {
  if (!value?.trim()) throw Error('invalid path')
  const full = path.resolve(value)
  return process.platform === 'win32' ? full.toLowerCase() : full
}
// CE-13 fix: handle drive roots (e.g. "d:\") whose canonical form already ends with path.sep
const withSep = (p) => (p.endsWith(path.sep) ? p : p + path.sep)
export const overlaps = (a, b) => a === b || a.startsWith(withSep(b)) || b.startsWith(withSep(a))

export function createLeaseWorktree(store) {
  const { atomic, ensureRoom, get, run, all } = store
  function claim({ roomId, agent, ttlMs = 30000 }, failover) {
    if (!['muse', 'codex', 'dsh', 'antigravity'].includes(agent) || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(Date.now() + ttlMs))
      throw Error('invalid lease')
    return atomic(() => {
      const room = ensureRoom(roomId), now = Date.now()
      if (room.host_lease_until > now && (failover || room.host_agent !== agent)) return false
      return !!run('UPDATE rooms SET host_agent=?,host_lease_until=? WHERE room_id=?', agent, Math.max(room.host_lease_until, now + ttlMs), roomId).changes
    })
  }
  const isHost = (roomId, agent) => !!get('SELECT 1 FROM rooms WHERE room_id=? AND host_agent=? AND host_lease_until>?', roomId, agent, Date.now())
  function reserveWorktree({ taskId, repoPath, isolated = false, worktreePath }) {
    if (!taskId?.trim()) throw Error('invalid task')
    const repo = canonical(repoPath)
    const suffix = createHash('sha256').update(taskId).digest('hex').slice(0, 24)
    const target = isolated ? canonical(worktreePath ?? path.join(repo + '.worktrees', suffix)) : repo
    if (isolated && overlaps(target, repo)) throw Error('worktree conflict')
    return atomic(() => {
      for (const row of all('SELECT * FROM worktrees')) {
        if (row.task_id === taskId && row.repo === repo && row.path === target) return target
        if (row.task_id === taskId || overlaps(row.path, target)) throw Error('worktree conflict')
      }
      run('INSERT INTO worktrees VALUES(?,?,?)', taskId, repo, target)
      run('UPDATE tasks SET worktree_path=? WHERE task_id=?', target, taskId)
      return target
    })
  }
  const releaseWorktree = ({ taskId }) => atomic(() => {
    run('UPDATE tasks SET worktree_path=NULL WHERE task_id=?', taskId)
    return !!run('DELETE FROM worktrees WHERE task_id=?', taskId).changes
  })
  return { acquireOrRenewLease: (a) => claim(a, false), failoverHost: (a) => claim(a, true), isHost, reserveWorktree, releaseWorktree }
}
