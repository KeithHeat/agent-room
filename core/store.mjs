import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { getAgentAliases } from './config.mjs'

const LOCAL_AGENTS = ['codex', 'antigravity', 'dsh']
const NEXT = {
  queued: ['delivered', 'accepted', 'running', 'failed', 'cancelled'],
  claimed: ['delivered', 'accepted', 'running', 'completed', 'failed', 'cancelled'],
  delivered: ['accepted', 'running', 'completed', 'failed', 'cancelled'],
  accepted: ['running', 'completed', 'failed', 'cancelled'],
  running: ['completed', 'failed', 'cancelled'],
  cancel_requested: ['cancelled'],
  unknown: ['running', 'completed', 'failed', 'cancelled'],
  none: ['pending_return', 'returned', 'return_failed'],
  pending_return: ['returned', 'return_failed'],
  return_failed: ['pending_return', 'returned'],
  returned: ['acked', 'return_failed'],
}
const REPLY_EVENTS = new Set(['pending_return', 'returned', 'acked', 'return_failed'])
const TERMINAL_EXEC = new Set(['completed', 'failed', 'cancelled', 'unknown'])

function serializeEvidence(value) {
  if (!value || typeof value !== 'object') throw Error('invalid evidence')
  const t = value.timestamp
  const validTime = (Number.isSafeInteger(t) && t > 0) || (typeof t === 'string' && Number.isFinite(Date.parse(t)))
  const validProof = (Number.isSafeInteger(value.pid) && value.pid > 0) || Number.isSafeInteger(value.exit_code) ||
    (typeof value.raw_event_id === 'string' && value.raw_event_id.trim()) || (Number.isSafeInteger(value.raw_event_id) && value.raw_event_id > 0)
  if (!validTime || !validProof) throw Error('invalid evidence')
  return JSON.stringify(value)
}

export function createStore(dbPath, { stopUnconfirmedTtlMs = 60000, desktopUnknownTtlMs = 60000 } = {}) {
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000; PRAGMA mmap_size=67108864;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms(room_id TEXT PRIMARY KEY,title TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',host_agent TEXT NOT NULL DEFAULT 'coordinator',host_lease_until INTEGER NOT NULL DEFAULT 0,round_count INTEGER NOT NULL DEFAULT 0,wakeup_count INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS topic_bindings(room_id TEXT NOT NULL,agent TEXT NOT NULL,native_session_id TEXT NOT NULL,model TEXT,workspace_cwd TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(room_id,agent));
    CREATE TABLE IF NOT EXISTS messages(msg_id INTEGER PRIMARY KEY AUTOINCREMENT,room_id TEXT NOT NULL,sender TEXT NOT NULL,mentions_json TEXT NOT NULL DEFAULT '[]',msg_type TEXT NOT NULL DEFAULT 'chat',expect_reply INTEGER NOT NULL DEFAULT 0,task_id TEXT,content TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS cursors(room_id TEXT NOT NULL,agent TEXT NOT NULL,last_read_msg_id INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(room_id,agent));
    CREATE TABLE IF NOT EXISTS execution_cursors(room_id TEXT NOT NULL,agent TEXT NOT NULL,last_msg_id INTEGER NOT NULL,PRIMARY KEY(room_id,agent));
    CREATE TABLE IF NOT EXISTS tasks(task_id TEXT PRIMARY KEY,parent_task_id TEXT,root_task_id TEXT NOT NULL,room_id TEXT NOT NULL,origin_agent TEXT NOT NULL,target_agent TEXT NOT NULL,target_session_id TEXT,model TEXT,mode TEXT NOT NULL DEFAULT 'queue',depth INTEGER NOT NULL DEFAULT 0,hop_count INTEGER NOT NULL DEFAULT 0,followup_count INTEGER NOT NULL DEFAULT 0,exec_status TEXT NOT NULL DEFAULT 'queued',reply_status TEXT NOT NULL DEFAULT 'none',idempotency_key TEXT UNIQUE,prompt TEXT NOT NULL,result_text TEXT,worktree_path TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS task_events(event_id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,event_type TEXT NOT NULL,evidence_json TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS task_dependencies(waiter_task_id TEXT NOT NULL,blocker_task_id TEXT NOT NULL,PRIMARY KEY(waiter_task_id,blocker_task_id));
    CREATE TABLE IF NOT EXISTS agent_capabilities(agent TEXT PRIMARY KEY,adapter_pipe TEXT,capabilities_json TEXT NOT NULL,last_heartbeat_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS execution_slots(task_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS worktrees(task_id TEXT PRIMARY KEY,repo TEXT NOT NULL,path TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS mention_chains(msg_id INTEGER PRIMARY KEY,hops INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS request_dedup(dedup_key TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result_json TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY,kind TEXT NOT NULL,dedup_key TEXT UNIQUE NOT NULL,payload_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS approvals(approval_id TEXT PRIMARY KEY,room_id TEXT NOT NULL,agent TEXT NOT NULL,action_type TEXT NOT NULL,summary TEXT NOT NULL,summary_hash TEXT NOT NULL,risk_level TEXT NOT NULL,risk_categories_json TEXT NOT NULL DEFAULT '[]',status TEXT NOT NULL DEFAULT 'pending',confirm_token_hash TEXT,confirm_actor TEXT,confirm_expires_at INTEGER,decided_by TEXT,decided_at INTEGER,decision_reason TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS write_claims(
      claim_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      branch TEXT,
      scope_json TEXT NOT NULL DEFAULT '[]',
      owner_agent TEXT NOT NULL,
      task_id TEXT,
      room_id TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      note TEXT,
      claimed_at INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL,
      expires_at INTEGER,
      released_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS write_claim_events(
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      claim_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      from_agent TEXT,
      to_agent TEXT,
      detail_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS collab_help_requests(
      request_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      requester_agent TEXT NOT NULL,
      helper_agent TEXT NOT NULL,
      requester_task_id TEXT,
      helper_task_id TEXT,
      claim_id TEXT,
      reason TEXT NOT NULL,
      auto_wake INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'open',
      resolution TEXT,
      resolved_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS collab_claim_waiters(
      wait_id TEXT PRIMARY KEY,
      claim_id TEXT NOT NULL,
      project TEXT NOT NULL,
      owner_agent TEXT NOT NULL,
      waiter_agent TEXT NOT NULL,
      waiter_task_id TEXT,
      room_id TEXT,
      scope_json TEXT NOT NULL DEFAULT '[]',
      reason TEXT,
      auto_wake INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'waiting',
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS collab_decisions(
      decision_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      proposer_agent TEXT NOT NULL,
      task_id TEXT,
      issue_id TEXT,
      category TEXT NOT NULL DEFAULT 'general',
      title TEXT NOT NULL,
      context TEXT,
      options_json TEXT NOT NULL DEFAULT '[]',
      recommended_option TEXT,
      auto_resume_agent TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      chosen_option TEXT,
      decision_note TEXT,
      decided_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      decided_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS collab_broadcast_acks(
      msg_id INTEGER NOT NULL,
      room_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'acked',
      note TEXT,
      acked_at INTEGER NOT NULL,
      PRIMARY KEY(msg_id, agent)
    );
    CREATE TABLE IF NOT EXISTS collab_issues(
      issue_id TEXT PRIMARY KEY,
      seq_no INTEGER UNIQUE NOT NULL,
      category TEXT NOT NULL DEFAULT 'workflow',
      module TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'P1',
      title TEXT NOT NULL,
      fingerprint_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'open',
      assignee_agent TEXT,
      linked_task_id TEXT,
      linked_room_id TEXT,
      merged_into TEXT,
      occurrence_count INTEGER NOT NULL DEFAULT 1,
      blocked_duration_ms INTEGER NOT NULL DEFAULT 0,
      reopened_count INTEGER NOT NULL DEFAULT 0,
      resolution TEXT,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS collab_issue_reports(
      report_id TEXT PRIMARY KEY,
      issue_id TEXT NOT NULL,
      original_issue_id TEXT NOT NULL,
      reporter_agent TEXT NOT NULL,
      phenomenon TEXT NOT NULL,
      repro_evidence TEXT,
      impact_scope TEXT,
      blocked_ms INTEGER NOT NULL DEFAULT 0,
      task_id TEXT,
      room_id TEXT,
      msg_id INTEGER,
      commit_ref TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS collab_issue_events(
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      issue_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      detail_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS collab_agent_profiles(
      agent TEXT PRIMARY KEY,
      skills_json TEXT NOT NULL DEFAULT '[]',
      strengths TEXT,
      max_concurrency INTEGER NOT NULL DEFAULT 2,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wakeup_events(
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      targets_json TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS wakeup_window ON wakeup_events(room_id, sender, created_at);
    CREATE TABLE IF NOT EXISTS migration_markers(
      key TEXT PRIMARY KEY,
      migrated_at INTEGER NOT NULL
    );
  `)

  const stmts = new Map()
  let rev = 1, nextSeq = 0
  const prep = (sql) => { let s = stmts.get(sql); if (!s) { s = db.prepare(sql); stmts.set(sql, s) } return s }
  const get = (sql, ...args) => prep(sql).get(...args)
  const all = (sql, ...args) => prep(sql).all(...args)
  const run = (sql, ...args) => { const r = prep(sql).run(...args); if (r.changes) rev++; return r }
  const revision = () => rev

  function atomic(fn) {
    if (db.isTransaction) return fn()
    db.exec('BEGIN IMMEDIATE')
    try { const r = fn(); db.exec('COMMIT'); return r }
    catch (err) { if (db.isTransaction) db.exec('ROLLBACK'); throw err }
  }

  const instanceId = randomUUID()
  atomic(() => {
    const extend = (table, cols) => {
      const names = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name))
      for (const [k, t] of Object.entries(cols)) if (!names.has(k)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${k} ${t}`)
    }
    db.exec(`
    CREATE TABLE IF NOT EXISTS contracts(
      contract_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      owner TEXT NOT NULL,
      base_commit TEXT,
      frozen_commit TEXT,
      participants_json TEXT NOT NULL DEFAULT '[]',
      interfaces_json TEXT NOT NULL DEFAULT '[]',
      acceptance_tests_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT,
      diff_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      frozen_at INTEGER,
      PRIMARY KEY(contract_id, version)
    );
    CREATE INDEX IF NOT EXISTS idx_contracts_latest ON contracts(contract_id, version DESC);
    CREATE TABLE IF NOT EXISTS task_contexts(
      task_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      goal TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'pending',
      contract_id TEXT,
      contract_version INTEGER,
      base_commit TEXT,
      branch TEXT,
      worktree_path TEXT,
      write_scope_json TEXT NOT NULL DEFAULT '[]',
      non_goals_json TEXT NOT NULL DEFAULT '[]',
      early_stop_rules_json TEXT NOT NULL DEFAULT '[]',
      verify_commands_json TEXT NOT NULL DEFAULT '[]',
      reviewer_agent TEXT,
      decisions_json TEXT NOT NULL DEFAULT '[]',
      upstream_commits_json TEXT NOT NULL DEFAULT '[]',
      last_test_result_json TEXT,
      blockers_json TEXT NOT NULL DEFAULT '[]',
      review_feedback_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS message_deliveries(
      msg_id INTEGER NOT NULL,
      room_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      delivery_status TEXT NOT NULL DEFAULT 'queued',
      wakeup_status TEXT NOT NULL DEFAULT 'none',
      reason TEXT,
      task_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      delivered_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(msg_id, agent)
    );
    CREATE INDEX IF NOT EXISTS idx_msg_deliveries_room_agent ON message_deliveries(room_id, agent, msg_id DESC);
    CREATE TABLE IF NOT EXISTS agents(
      agent_id TEXT PRIMARY KEY,
      display_name TEXT,
      kind TEXT NOT NULL DEFAULT 'local',
      adapter_type TEXT NOT NULL DEFAULT 'local-inproc',
      status TEXT NOT NULL DEFAULT 'active',
      granted_capabilities_json TEXT NOT NULL DEFAULT '{}',
      declared_capabilities_json TEXT NOT NULL DEFAULT '{}',
      aliases_json TEXT NOT NULL DEFAULT '[]',
      tenant_id TEXT NOT NULL DEFAULT 'default',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS review_gates(
      gate_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      commit_hash TEXT NOT NULL,
      stage TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewer_agent TEXT,
      evidence_json TEXT NOT NULL DEFAULT '{}',
      note TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(task_id, commit_hash, stage)
    );
    CREATE INDEX IF NOT EXISTS idx_review_gates_task ON review_gates(task_id, updated_at DESC);
    `)
    const tenant = { tenant_id: "TEXT NOT NULL DEFAULT 'default'" }
    extend('rooms', tenant)
    extend('contracts', tenant)
    const seededAt = Date.now()
    const configuredAliases = getAgentAliases()
    for (const [id, name] of [
      ['antigravity', 'Antigravity'], ['codex', 'Codex'],
      ['dsh', 'DSH'], ['muse', 'Muse'],
    ]) {
      const aliases = Array.isArray(configuredAliases[id]) ? configuredAliases[id] : []
      run(`INSERT INTO agents(agent_id,display_name,kind,adapter_type,aliases_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(agent_id) DO NOTHING`, id, name,
        id === 'muse' ? 'cloud' : 'local', id === 'muse' ? 'cloud-mailbox' : 'local-inproc',
        JSON.stringify(aliases), seededAt, seededAt)
    }
    extend('write_claims', {
      resource_tier: "TEXT NOT NULL DEFAULT 'core_prod'", preauthorized_patterns_json: "TEXT NOT NULL DEFAULT '[]'", decision_level: "TEXT NOT NULL DEFAULT 'L0'",
    })
    extend('collab_decisions', { decision_level: "TEXT NOT NULL DEFAULT 'L3'", test_gate_json: "TEXT NOT NULL DEFAULT '[]'" })
    db.exec(`CREATE TABLE IF NOT EXISTS campaigns (
      campaign_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, title TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '', coordinator_agent TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','completed','archived')),
      current_phase_key TEXT, phases_json TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_campaign_room ON campaigns(room_id,updated_at DESC);`)
    extend('task_contexts', { memory_hints_json: 'TEXT', skill_hints_json: 'TEXT' })
    db.exec(`CREATE TABLE IF NOT EXISTS memory_candidates (
      candidate_id TEXT PRIMARY KEY, room_id TEXT, source_type TEXT NOT NULL, source_id TEXT NOT NULL,
      campaign_id TEXT, task_id TEXT, kind TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'project:agent-room',
      topic_key TEXT NOT NULL, credibility TEXT NOT NULL DEFAULT 'A', title TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'candidate' CHECK(status IN ('candidate','exported','discarded')),
      exported_path TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(source_type,source_id,topic_key)
    );
    CREATE TABLE IF NOT EXISTS collab_notices (notice_key TEXT PRIMARY KEY, sent_at INTEGER NOT NULL);`)
    extend('tasks', {
      campaign_id: 'TEXT', phase_key: 'TEXT', step_key: 'TEXT',
      ...tenant, source_room_id: 'TEXT',
      title: 'TEXT', collab_state: "TEXT NOT NULL DEFAULT 'pending'", blocked_reason: 'TEXT', blocked_owner: 'TEXT',
      unblock_condition: 'TEXT', contract_id: 'TEXT', contract_version: 'INTEGER', turn_posted_msg_id: 'INTEGER',
      source_msg_id: 'INTEGER', queue_seq: 'INTEGER', attempt_no: 'INTEGER NOT NULL DEFAULT 0', current_attempt_id: 'TEXT',
      available_at: 'INTEGER NOT NULL DEFAULT 0', started_at: 'INTEGER', finished_at: 'INTEGER',
      cancel_requested_at: 'INTEGER', session_key: 'TEXT', last_error_code: 'TEXT', last_error: 'TEXT',
      executor_kind: 'TEXT', executor_fingerprint: 'TEXT', executor_request_json: 'TEXT',
      executor_through: 'INTEGER', recovery_needed: 'INTEGER NOT NULL DEFAULT 0', unknown_since: 'INTEGER',
      delivery_status: "TEXT NOT NULL DEFAULT 'none'", reviewer_agent: 'TEXT', delivery_summary: 'TEXT', delivery_commit: 'TEXT',
      delivered_at: 'INTEGER', reviewed_at: 'INTEGER', review_note: 'TEXT',
    })
    extend('execution_slots', {
      agent: 'TEXT', slot_no: 'INTEGER', attempt_id: 'TEXT', owner_id: 'TEXT', session_key: 'TEXT',
      acquired_at: 'INTEGER', heartbeat_at: 'INTEGER', expires_at: 'INTEGER',
    })
    extend('topic_bindings', {
      session_state: "TEXT NOT NULL DEFAULT 'idle'",
      isolated_reason: 'TEXT',
      isolated_at: 'INTEGER',
      binding_version: 'INTEGER NOT NULL DEFAULT 1',
    })
    // Legacy journals have no uncertainty timestamp. The recorded unknown transition is the best durable anchor.
    db.exec(`UPDATE tasks SET unknown_since=coalesce(finished_at,updated_at) WHERE exec_status='unknown' AND executor_kind='dsh-desktop' AND unknown_since IS NULL`)
    // Legacy migration guard with migration_markers so it runs exactly once and scopes tasks to the active binding.
    const migNow = Date.now()
    const migratedMarker = db.prepare("SELECT 1 FROM migration_markers WHERE key='legacy_unknown_isolated_migrated'").get()
    if (!migratedMarker) {
      const sameBindingClause = `(
        (nullif(t.target_session_id,'') IS NOT NULL AND t.target_session_id = topic_bindings.native_session_id)
        OR (nullif(t.target_session_id,'') IS NULL AND t.session_key = 'native:' || topic_bindings.native_session_id)
        OR (nullif(t.target_session_id,'') IS NULL AND (t.session_key IS NULL OR t.session_key = 'room:' || t.room_id) AND coalesce(t.unknown_since, t.finished_at, t.updated_at) >= topic_bindings.updated_at)
      )`
      db.exec(`
        UPDATE topic_bindings SET session_state='running'
        WHERE session_state='idle' AND EXISTS (
          SELECT 1 FROM tasks t WHERE t.room_id=topic_bindings.room_id AND t.target_agent=topic_bindings.agent
          AND t.exec_status IN ('claimed','delivered','accepted','running') AND ${sameBindingClause}
        );
        UPDATE topic_bindings SET session_state='cancelling'
        WHERE session_state IN ('idle','running') AND EXISTS (
          SELECT 1 FROM tasks t WHERE t.room_id=topic_bindings.room_id AND t.target_agent=topic_bindings.agent
          AND t.exec_status='cancel_requested' AND ${sameBindingClause}
        );
        UPDATE topic_bindings SET session_state='isolated',
          isolated_reason=coalesce(isolated_reason,'LEGACY_UNKNOWN_MIGRATED'),
          isolated_at=coalesce(isolated_at,${migNow})
        WHERE session_state NOT IN ('isolated','archived') AND EXISTS (
          SELECT 1 FROM tasks t WHERE t.room_id=topic_bindings.room_id AND t.target_agent=topic_bindings.agent
          AND t.exec_status='unknown' AND ${sameBindingClause}
        );
        INSERT OR IGNORE INTO migration_markers(key, migrated_at) VALUES('legacy_unknown_isolated_migrated', ${migNow});
      `)
    }
    db.exec(`
      UPDATE tasks SET queue_seq=rowid WHERE queue_seq IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS task_source ON tasks(source_msg_id,target_agent);
      CREATE INDEX IF NOT EXISTS outbox_due ON outbox(status,next_attempt_at);
      CREATE INDEX IF NOT EXISTS fifo ON tasks(target_agent,exec_status,queue_seq);
      CREATE INDEX IF NOT EXISTS idx_msg_room ON messages(room_id,msg_id);
      CREATE INDEX IF NOT EXISTS idx_task_room_created ON tasks(room_id,created_at DESC,task_id DESC);
      CREATE INDEX IF NOT EXISTS idx_task_room_status ON tasks(room_id,exec_status);
      CREATE INDEX IF NOT EXISTS idx_event_task ON task_events(task_id,event_id);
      CREATE INDEX IF NOT EXISTS idx_dep_blocker ON task_dependencies(blocker_task_id);
      CREATE UNIQUE INDEX IF NOT EXISTS capacity ON execution_slots(agent,slot_no);
      CREATE UNIQUE INDEX IF NOT EXISTS session_lock ON execution_slots(agent,session_key);
      CREATE UNIQUE INDEX IF NOT EXISTS attempt_lock ON execution_slots(attempt_id);
      CREATE INDEX IF NOT EXISTS idx_help_status ON collab_help_requests(status,created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_help_helper_task ON collab_help_requests(helper_task_id);
      CREATE INDEX IF NOT EXISTS idx_claim_wait_claim ON collab_claim_waiters(claim_id,status);
      CREATE INDEX IF NOT EXISTS idx_decision_status ON collab_decisions(status,created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_issue_status ON collab_issues(status,updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_issue_report_issue ON collab_issue_reports(issue_id,created_at ASC);
      CREATE INDEX IF NOT EXISTS wakeup_window ON wakeup_events(room_id, sender, created_at);
    `)
    nextSeq = Number(db.prepare('SELECT coalesce(max(queue_seq),0) AS m FROM tasks').get().m)
  })

  const ensureRoom = (roomId, title = roomId) => {
    run('INSERT OR IGNORE INTO rooms(room_id,title,created_at) VALUES(?,?,?)', roomId, title, Date.now())
    return get('SELECT * FROM rooms WHERE room_id=?', roomId)
  }
  const getTask = (id) => { const t = get('SELECT * FROM tasks WHERE task_id=?', id); if (!t) throw Error('missing task'); return t }
  const duplicate = ({ idempotencyKey: key, roomId, originAgent, targetAgent, prompt }) => {
    if (key == null) return
    if (typeof key !== 'string' || !key.trim()) throw Error('invalid key')
    const old = get('SELECT * FROM tasks WHERE idempotency_key=?', key)
    if (old && (old.room_id !== roomId || old.origin_agent !== originAgent || old.target_agent !== targetAgent || old.prompt !== prompt))
      throw Error('key conflict')
    return old
  }

  function createTask(input) {
    return atomic(() => {
      const old = duplicate(input)
      if (old) return old
      const { roomId, originAgent, targetAgent, prompt, model = null, mode = 'queue', parentTaskId = null, idempotencyKey = null, hopCount = 0 } = input
      const parent = parentTaskId == null ? null : getTask(parentTaskId)
      if (parent && parent.room_id !== roomId) throw Error('wrong room')
      ensureRoom(roomId)
      const id = randomUUID(), now = Date.now(), seq = ++nextSeq
      const session = get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', roomId, targetAgent)
      const row = get(
        `INSERT INTO tasks(task_id,parent_task_id,root_task_id,room_id,origin_agent,target_agent,target_session_id,model,mode,depth,hop_count,idempotency_key,prompt,source_msg_id,queue_seq,session_key,available_at,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
        id, parentTaskId, parent?.root_task_id ?? id, roomId, originAgent, targetAgent, session?.native_session_id ?? null,
        model, mode, parent ? parent.depth + 1 : 0, hopCount, idempotencyKey, prompt,
        input.sourceMsgId ?? null, seq, input.sessionKey ?? null, input.availableAt ?? 0, now, now
      )
      rev++
      return row
    })
  }

  function recordEvent(taskId, eventType, evidence, resultText = null, attempt = null) {
    if (typeof taskId === 'object') ({ taskId, eventType, evidence, resultText = null } = taskId)
    const json = serializeEvidence(evidence)
    return atomic(() => {
      const task = getTask(taskId), reply = REPLY_EVENTS.has(eventType), col = reply ? 'reply_status' : 'exec_status', now = Date.now()
      if (attempt && attempt !== task.current_attempt_id) throw Error('stale attempt')
      if (!reply && task.current_attempt_id && (attempt !== task.current_attempt_id ||
          !get('SELECT 1 FROM execution_slots WHERE task_id=? AND attempt_id=? AND expires_at>?', taskId, attempt, now)))
        throw Error('stale attempt')
      if (!(['unknown', 'cancel_requested'].includes(eventType)) && !NEXT[task[col]]?.includes(eventType))
        throw Error('invalid transition')
      run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)', taskId, eventType, json, now)
      const row = get(
        `UPDATE tasks SET ${col}=?,updated_at=?,result_text=coalesce(?,result_text),
         started_at=CASE WHEN ?='running' THEN ? ELSE started_at END,
         cancel_requested_at=CASE WHEN ?='cancel_requested' THEN ? ELSE cancel_requested_at END,
         recovery_needed=CASE WHEN ? IN ('completed','failed','cancelled','unknown') THEN 0 ELSE recovery_needed END,
         unknown_since=CASE WHEN ?='unknown' THEN coalesce(unknown_since,?) WHEN ? IN ('completed','failed','cancelled') THEN NULL ELSE unknown_since END
         WHERE task_id=? RETURNING *`,
        eventType, now, reply ? null : resultText, eventType, now, eventType, now, reply ? null : eventType, eventType, now, eventType, taskId
      )
      rev++
      if (!reply && TERMINAL_EXEC.has(eventType)) run('DELETE FROM execution_slots WHERE task_id=?', taskId)
      if (!reply && eventType === 'cancel_requested') {
        run("UPDATE topic_bindings SET session_state='cancelling',updated_at=? WHERE room_id=? AND agent=? AND session_state IN ('idle','running')", now, task.room_id, task.target_agent)
      }
      return row
    })
  }

  const ELIGIBLE = `WITH candidates AS (
    SELECT t.*,coalesce(nullif(t.target_session_id,''),nullif(b.native_session_id,'')) AS native,
      coalesce(t.session_key,'native:'||coalesce(nullif(t.target_session_id,''),nullif(b.native_session_id,'')),'room:'||t.room_id) AS lock_key,
      coalesce(b.session_state,'idle') AS binding_state
    FROM tasks t JOIN rooms r ON r.room_id=t.room_id
    LEFT JOIN topic_bindings b ON b.room_id=t.room_id AND b.agent=t.target_agent
    WHERE t.target_agent IN ('codex','antigravity','dsh') AND (? IS NULL OR t.target_agent=?) AND t.exec_status='queued' AND t.available_at<=? AND r.status='active'
  ) SELECT c.* FROM candidates c
    WHERE c.binding_state <> 'isolated'
    AND NOT EXISTS (SELECT 1 FROM task_dependencies d LEFT JOIN tasks p ON p.task_id=d.blocker_task_id WHERE d.waiter_task_id=c.task_id AND p.exec_status IS NOT 'completed')
    AND NOT EXISTS (SELECT 1 FROM tasks u WHERE u.target_agent=c.target_agent AND u.exec_status='unknown' AND (
      (u.last_error_code='STOP_UNCONFIRMED' AND u.session_key=c.lock_key)
      OR (u.executor_kind='dsh-desktop' AND u.room_id=c.room_id)))
    AND NOT EXISTS (SELECT 1 FROM tasks x WHERE x.target_agent=c.target_agent AND x.executor_kind='dsh-desktop' AND x.recovery_needed=1 AND x.room_id=c.room_id AND x.task_id<>c.task_id)
    AND NOT EXISTS (SELECT 1 FROM execution_slots s WHERE s.agent=c.target_agent AND s.session_key IN (c.lock_key,'room:'||c.room_id) AND s.expires_at>?)`

  function previewContext(task) {
    const { room_id: room, target_agent: agent, source_msg_id: source } = task
    const boundary = source ?? get('SELECT min(msg_id) id FROM messages WHERE task_id=?', task.task_id)?.id
    const rows = (source != null
      ? all(`SELECT m.msg_id,m.sender,m.content FROM messages m WHERE m.room_id=? AND m.msg_id>coalesce((SELECT last_msg_id FROM execution_cursors WHERE room_id=? AND agent=?),0)
         AND m.msg_id<? AND m.created_at<=? AND m.msg_type NOT IN ('queue','dispatch','steer','status')
         AND NOT (m.msg_type='notify' AND m.content LIKE '[执行失败]%')
         AND NOT EXISTS (SELECT 1 FROM tasks ft WHERE ft.source_msg_id=m.msg_id AND ft.target_agent=? AND ft.exec_status='failed' AND m.content=?)
         ORDER BY m.msg_id DESC LIMIT 20`, room, room, agent, boundary, task.created_at, agent, task.prompt)
      : all(`SELECT msg_id,sender,content FROM messages WHERE room_id=? AND msg_id>coalesce((SELECT last_msg_id FROM execution_cursors WHERE room_id=? AND agent=?),0)
         AND msg_id<coalesce(?,9223372036854775807) AND created_at<=? AND msg_type NOT IN ('queue','dispatch','steer','status')
         AND NOT (msg_type='notify' AND content LIKE '[执行失败]%') AND content<>? ORDER BY msg_id DESC LIMIT 20`,
         room, room, agent, boundary, task.created_at, task.prompt)).reverse()
    return { rows, through: source ?? rows.at(-1)?.msg_id ?? 0 }
  }

  const confirmContext = (task, through) =>
    run('INSERT INTO execution_cursors(room_id,agent,last_msg_id) VALUES(?,?,?) ON CONFLICT(room_id,agent) DO UPDATE SET last_msg_id=max(last_msg_id,excluded.last_msg_id)', task.room_id, task.target_agent, through)

  function healthMetrics() {
    const now = Date.now()
    return get(`SELECT
      (SELECT count(*) FROM (${ELIGIBLE}) c WHERE (SELECT count(*) FROM execution_slots s WHERE s.agent=c.target_agent AND s.session_key IN (c.lock_key,'room:'||c.room_id) AND s.expires_at>?)<2) queuedWithFreeSlot,
      (SELECT count(*) FROM execution_slots s JOIN tasks t USING(task_id) WHERE t.exec_status IN ('completed','failed','cancelled')) terminalWithSlot,
      (SELECT count(*) FROM execution_slots s LEFT JOIN tasks t USING(task_id) WHERE t.task_id IS NULL) orphanSlots,
      (SELECT count(*) FROM execution_slots WHERE expires_at IS NULL OR expires_at<=?) expiredLeases,
      (SELECT count(*) FROM outbox WHERE status='pending') pendingOutbox,
      (SELECT count(*) FROM tasks WHERE exec_status='unknown' AND last_error_code='STOP_UNCONFIRMED' AND coalesce(executor_kind,'')<>'dsh-desktop') stopUnconfirmedTasks,
      (SELECT count(*) FROM tasks t
        LEFT JOIN topic_bindings b ON b.room_id=t.room_id AND b.agent=t.target_agent
        WHERE t.target_agent IN ('codex','antigravity','dsh') AND t.exec_status='queued'
        AND EXISTS (
          SELECT 1 FROM tasks u
          WHERE u.target_agent=t.target_agent AND u.exec_status='unknown' AND u.last_error_code='STOP_UNCONFIRMED' AND coalesce(u.executor_kind,'')<>'dsh-desktop'
          AND u.session_key=coalesce(t.session_key,'native:'||coalesce(t.target_session_id,b.native_session_id),'room:'||t.room_id)
        )) blockedByStopUnconfirmed,
      (SELECT count(*) FROM outbox WHERE kind='muse' AND status='pending') pendingMuseOutbox`, null, null, now, now, now, now)
  }

  function getBinding(roomId, agent) {
    return get('SELECT room_id,agent,native_session_id,model,workspace_cwd,updated_at,session_state,isolated_reason,isolated_at,binding_version FROM topic_bindings WHERE room_id=? AND agent=?', roomId, agent) || null
  }

  function isolateSessionBinding(roomId, agent, nativeSessionId, { reason = 'STOP_UNCONFIRMED_ISOLATED', now = Date.now() } = {}) {
    if (!nativeSessionId) return null
    return atomic(() => {
      const current = getBinding(roomId, agent)
      if (!current) {
        run(
          `INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at,session_state,isolated_reason,isolated_at,binding_version)
           VALUES(?,?,?,NULL,NULL,?,'isolated',?,?,1)`,
          roomId, agent, nativeSessionId, now, reason, now
        )
        return getBinding(roomId, agent)
      }
      if (current.native_session_id && current.native_session_id !== nativeSessionId) return null
      run(
        `UPDATE topic_bindings SET session_state='isolated',isolated_reason=?,isolated_at=?,binding_version=binding_version+1,updated_at=?
         WHERE room_id=? AND agent=?`,
        reason, now, now, roomId, agent
      )
      return getBinding(roomId, agent)
    })
  }

  function saveBinding(roomId, agent, nativeSessionId, { model = null, workspaceCwd = null, expectedVersion = null, sessionState = null, now = Date.now() } = {}) {
    if (!nativeSessionId) return { saved: false, reason: 'empty_session_id' }
    return atomic(() => {
      const current = getBinding(roomId, agent)
      if (current) {
        if (expectedVersion != null && Number(current.binding_version) !== Number(expectedVersion)) {
          return { saved: false, conflict: true, currentVersion: current.binding_version, binding: current }
        }
        const nextState = sessionState || (current.session_state === 'isolated' ? 'isolated' : 'idle')
        const bumpVersion = current.native_session_id !== nativeSessionId ? 1 : 0
        run(
          `UPDATE topic_bindings SET native_session_id=?,model=coalesce(?,model),workspace_cwd=coalesce(?,workspace_cwd),
           session_state=?,binding_version=binding_version+?,updated_at=? WHERE room_id=? AND agent=?`,
          nativeSessionId, model, workspaceCwd, nextState, bumpVersion, now, roomId, agent
        )
        const updated = getBinding(roomId, agent)
        return { saved: true, conflict: false, currentVersion: updated.binding_version, binding: updated }
      }
      if (expectedVersion != null && Number(expectedVersion) !== 0) {
        return { saved: false, conflict: true, currentVersion: 0, binding: null }
      }
      run(
        `INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at,session_state,isolated_reason,isolated_at,binding_version)
         VALUES(?,?,?,?,?,?,?,NULL,NULL,1)`,
        roomId, agent, nativeSessionId, model, workspaceCwd, now, sessionState || 'idle'
      )
      const created = getBinding(roomId, agent)
      return { saved: true, conflict: false, currentVersion: created.binding_version, binding: created }
    })
  }

  function recoverSessionBinding(roomId, agent, { expectedVersion = null, actor = 'keith', mode = 'manual', evidence = {}, now = Date.now() } = {}) {
    return atomic(() => {
      if (mode !== 'manual' && mode !== 'auto') {
        return { recovered: false, status: 400, code: 'INVALID_RECOVERY_MODE', reason: 'invalid_mode' }
      }
      const current = getBinding(roomId, agent)
      if (!current) return { recovered: false, status: 404, code: 'BINDING_NOT_FOUND', reason: 'no_binding' }
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
        return { recovered: false, status: 400, code: 'MISSING_EXPECTED_VERSION', reason: 'expected_version_required', currentVersion: current.binding_version }
      }
      if (Number(current.binding_version) !== expectedVersion) {
        return { recovered: false, status: 409, code: 'BINDING_VERSION_CONFLICT', reason: 'version_mismatch', currentVersion: current.binding_version }
      }
      if (current.session_state !== 'isolated') {
        return { recovered: true, previousState: current.session_state, sessionState: current.session_state, bindingVersion: current.binding_version, alreadyHealthy: true, binding: current }
      }
      if (mode === 'auto') {
        const ev = evidence && typeof evidence === 'object' ? evidence : {}
        const hasCurrentSid = typeof current.native_session_id === 'string' && current.native_session_id.trim().length > 0
        const sameSession = hasCurrentSid && ev.sameNativeSessionId === true && typeof ev.nativeSessionId === 'string' && ev.nativeSessionId === current.native_session_id
        const sameVersion = ev.bindingVersion == null || Number(ev.bindingVersion) === Number(current.binding_version)
        const safeWrites = ev.hasUnconfirmedWrites !== true
        const authed = ev.authenticated === true
        const terminalOk = ev.terminalConfirmed === true && sameSession && sameVersion && safeWrites && authed
        const stableIdleOk = Number(ev.consecutiveIdleChecks) >= 2 && Number(ev.activeRuns) === 0 && sameSession && sameVersion && safeWrites && authed
        if (!terminalOk && !stableIdleOk) {
          return { recovered: false, status: 409, code: 'SESSION_RECOVERY_DENIED', reason: 'insufficient_auto_recovery_evidence', currentVersion: current.binding_version }
        }
      }
      run(
        `UPDATE topic_bindings SET session_state='idle',isolated_reason=NULL,isolated_at=NULL,binding_version=binding_version+1,updated_at=?
         WHERE room_id=? AND agent=?`,
        now, roomId, agent
      )
      const updated = getBinding(roomId, agent)
      return {
        recovered: true,
        actor,
        mode,
        previousState: current.session_state,
        sessionState: updated.session_state,
        bindingVersion: updated.binding_version,
        binding: updated,
      }
    })
  }

  function resetSessionBinding(roomId, agent, { model = null, now = Date.now() } = {}) {
    return atomic(() => {
      const current = getBinding(roomId, agent)
      const prevSid = current?.native_session_id || null
      if (current) {
        run(
          `UPDATE topic_bindings SET native_session_id='',model=coalesce(?,model),workspace_cwd=NULL,
           session_state='idle',isolated_reason=NULL,isolated_at=NULL,binding_version=binding_version+1,updated_at=?
           WHERE room_id=? AND agent=?`,
          model, now, roomId, agent
        )
      } else {
        run(
          `INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at,session_state,isolated_reason,isolated_at,binding_version)
           VALUES(?,?,'',?,NULL,?,'idle',NULL,NULL,1)`,
          roomId, agent, model, now
        )
      }
      if (prevSid) {
        run(
          `UPDATE tasks SET target_session_id=NULL,session_key=NULL,updated_at=?
           WHERE room_id=? AND target_agent=? AND exec_status='queued' AND (target_session_id=? OR session_key=?)`,
          now, roomId, agent, prevSid, 'native:' + prevSid
        )
      }
      const updated = getBinding(roomId, agent)
      return { previousSessionId: prevSid, bindingVersion: updated.binding_version, sessionState: updated.session_state, binding: updated }
    })
  }

  const WAKEUP_EVENT_RETENTION_MS = 600000

  function recordWakeupEvent({ roomId, sender, targets = [], kind = 'direct', now = Date.now(), retentionMs = WAKEUP_EVENT_RETENTION_MS }) {
    if (!roomId || !sender) return
    return atomic(() => {
      const targetsJson = typeof targets === 'string' ? targets : JSON.stringify(targets)
      const effectiveRetention = Math.max(WAKEUP_EVENT_RETENTION_MS, Number(retentionMs) || WAKEUP_EVENT_RETENTION_MS)
      const threshold = now - effectiveRetention
      run('DELETE FROM wakeup_events WHERE created_at < ?', threshold)
      run(
        'INSERT INTO wakeup_events(room_id, sender, targets_json, kind, created_at) VALUES(?,?,?,?,?)',
        roomId, sender, targetsJson, kind, now
      )
    })
  }

  function countWakeupWindow({ roomId, sender, kind = null, windowMs = WAKEUP_EVENT_RETENTION_MS, now = Date.now() }) {
    if (!roomId || !sender) return 0
    const threshold = now - windowMs
    const row = kind
      ? get('SELECT count(*) AS cnt FROM wakeup_events WHERE room_id=? AND sender=? AND kind=? AND created_at>=?', roomId, sender, kind, threshold)
      : get('SELECT count(*) AS cnt FROM wakeup_events WHERE room_id=? AND sender=? AND created_at>=?', roomId, sender, threshold)
    return Number(row?.cnt ?? 0)
  }

  function reconcileStopUnconfirmed(ttlMs = stopUnconfirmedTtlMs, desktopTtlMs = desktopUnknownTtlMs) {
    const effectiveTtl = ttlMs ?? stopUnconfirmedTtlMs
    const effectiveDesktopTtl = desktopTtlMs ?? desktopUnknownTtlMs
    return atomic(() => {
      const now = Date.now(), cutoff = now - Math.max(0, Number(effectiveTtl) || 0)
      const desktopCutoff = now - Math.max(0, Number(effectiveDesktopTtl) || 0)
      const stuck = all(
        `SELECT task_id,room_id,target_agent,target_session_id,session_key,last_error FROM tasks
         WHERE exec_status='unknown' AND last_error_code='STOP_UNCONFIRMED' AND updated_at<=? AND coalesce(executor_kind,'')<>'dsh-desktop'`,
        cutoff
      )
      for (const t of stuck) {
        const nativeId = t.target_session_id || (typeof t.session_key === 'string' && t.session_key.startsWith('native:') ? t.session_key.slice(7) : null)
        const nextErr = (t.last_error ? t.last_error + ' ' : '') + '[isolated old session after TTL]'
        run(
          `UPDATE tasks SET exec_status='failed',current_attempt_id=NULL,unknown_since=NULL,last_error_code='STOP_UNCONFIRMED_ISOLATED',
           last_error=?,updated_at=?,finished_at=coalesce(finished_at,?) WHERE task_id=?`,
          nextErr, now, now, t.task_id
        )
        run('DELETE FROM execution_slots WHERE task_id=?', t.task_id)
        run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)',
          t.task_id, 'failed', JSON.stringify({ timestamp: now, raw_event_id: 'isolate:' + t.task_id, isolatedSession: nativeId || t.session_key }), now)
        // Preserve topic_bindings and mark the session isolated instead of silently deleting it.
        isolateSessionBinding(t.room_id, t.target_agent, nativeId, { reason: 'STOP_UNCONFIRMED_ISOLATED', now })
      }
      // DSH desktop unknown is a terminal bridge observation, but it still blocks the room
      // until its grace period expires. Anchor that period to the first unknown observation,
      // so retries, lease recovery and Broker restarts cannot extend it forever.
      const desktopStuck = all(
        `SELECT task_id,room_id,target_agent,target_session_id,session_key,last_error_code,last_error,
           coalesce(unknown_since,finished_at,updated_at) AS unknown_at
         FROM tasks WHERE exec_status='unknown' AND executor_kind='dsh-desktop'
           AND coalesce(unknown_since,finished_at,updated_at)<=?`,
        desktopCutoff
      )
      let isolatedDesktop = 0
      for (const t of desktopStuck) {
        const keySession = typeof t.session_key === 'string' && t.session_key.startsWith('native:') ? t.session_key.slice(7) : null
        const nativeId = t.target_session_id || keySession || boundNativeForTask(t)
        const nextErr = (t.last_error ? t.last_error + ' ' : '') + '[desktop outcome unknown beyond TTL; old native session isolated]'
        const changed = run(
          `UPDATE tasks SET exec_status='failed',current_attempt_id=NULL,recovery_needed=0,unknown_since=NULL,
           last_error_code='DSH_DESKTOP_UNKNOWN_ISOLATED',last_error=?,updated_at=?,finished_at=coalesce(finished_at,?)
           WHERE task_id=? AND exec_status='unknown' AND executor_kind='dsh-desktop'`,
          nextErr, now, now, t.task_id
        )
        if (!changed.changes) continue
        run('DELETE FROM execution_slots WHERE task_id=?', t.task_id)
        isolatedDesktop++
        run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)',
          t.task_id, 'failed', JSON.stringify({ timestamp: now, raw_event_id: 'isolate-desktop:' + t.task_id, isolatedSession: nativeId || t.session_key || null, previousErrorCode: t.last_error_code || null, unknownAt: t.unknown_at }), now)
        // Preserve topic_bindings and mark the session isolated instead of silently deleting it.
        isolateSessionBinding(t.room_id, t.target_agent, nativeId, { reason: 'DSH_DESKTOP_UNKNOWN_ISOLATED', now })
      }
      return stuck.length + isolatedDesktop
    })
  }

  // An unbound desktop task may have saved the native session only after bridge acceptance.
  // Use that room binding only when it was written before the task entered unknown; a newer
  // external binding belongs to someone else and must never be removed by isolation.
  function boundNativeForTask(t) {
    const binding = get('SELECT native_session_id,updated_at FROM topic_bindings WHERE room_id=? AND agent=?', t.room_id, t.target_agent)
    return binding && Number(binding.updated_at) <= Number(t.unknown_at) ? binding.native_session_id : null
  }

  function listMuseOutbox(roomId = null, limit = 20) {
    const rows = all("SELECT * FROM outbox WHERE kind='muse' ORDER BY id DESC LIMIT ?", Math.max(1, limit * 3))
    const out = []
    for (const r of rows) {
      let payload = {}
      try { payload = JSON.parse(r.payload_json) } catch {}
      if (roomId && payload.roomId !== roomId) continue
      const msgId = payload.msgId ?? payload.source_msg_id ?? null
      const replied = msgId != null && payload.roomId
        ? Boolean(get("SELECT 1 FROM messages WHERE room_id=? AND sender='muse' AND msg_id>? LIMIT 1", payload.roomId, msgId))
        : false
      const delivery_stage = replied
        ? 'replied'
        : r.status === 'sent'
          ? 'delivered'
          : r.status === 'failed'
            ? 'delivery_failed'
            : r.attempts > 0
              ? 'retrying'
              : 'queued'
      out.push({
        id: r.id, roomId: payload.roomId || null, msgId, status: r.status, delivery_stage,
        attempts: r.attempts, last_error: r.last_error, next_attempt_at: r.next_attempt_at,
        created_at: r.created_at, updated_at: r.updated_at,
      })
      if (out.length >= limit) break
    }
    return out
  }

  const isDurableDesktop = (t) => t?.executor_kind === 'dsh-desktop' && typeof t.executor_request_json === 'string' && t.executor_request_json.length > 0

  // Durable executor intent. Written before the desktop bridge is called, so a restart knows
  // which executor owns the native task and can only ever reattach that exact task.
  function setTaskExecutor(taskId, attemptId, { kind, fingerprint = null, request = null, through = null } = {}) {
    if (!kind) throw Error('missing executor kind')
    return atomic(() => {
      const task = getTask(taskId)
      if (attemptId && task.current_attempt_id !== attemptId) return null
      const desktop = kind === 'dsh-desktop'
      const row = get(
        `UPDATE tasks SET executor_kind=?,executor_fingerprint=?,executor_request_json=?,executor_through=?,updated_at=? WHERE task_id=? RETURNING *`,
        kind, desktop ? fingerprint : null, desktop && request ? JSON.stringify(request) : null, desktop ? (through ?? null) : null, Date.now(), taskId
      )
      rev++
      return row
    })
  }

  // A retryable transport failure or a graceful detach is NOT a native terminal state.
  // Put the same desktop task back into the recoverable queue without touching its binding/cursor.
  function deferDesktopAttempt(taskId, attemptId, errorInfo = {}, { delayMs = 0 } = {}) {
    return atomic(() => {
      const task = getTask(taskId), now = Date.now()
      if (task.current_attempt_id !== attemptId || task.executor_kind !== 'dsh-desktop') return null
      const cancel = task.exec_status === 'cancel_requested'
      const next = cancel ? 'cancel_requested' : 'queued'
      const code = errorInfo?.code || 'DSH_DESKTOP_RETRYABLE'
      run('DELETE FROM execution_slots WHERE task_id=? AND attempt_id=?', taskId, attemptId)
      const row = get(
        `UPDATE tasks SET exec_status=?,current_attempt_id=NULL,recovery_needed=1,available_at=?,updated_at=?,
         finished_at=NULL,last_error_code=?,last_error=? WHERE task_id=? RETURNING *`,
        next, now + Math.max(0, Number(delayMs) || 0), now, code, errorInfo?.message ?? null, taskId
      )
      run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)',
        taskId, cancel ? 'recovering_cancel' : 'recovering', JSON.stringify({ timestamp: now, pid: process.pid, raw_event_id: `recover:${taskId}:${attemptId}`, code }), now)
      rev++
      return row
    })
  }

  function recoverExpiredLeases(startup = false, ownerId = null) {
    return atomic(() => {
      const now = Date.now()
      // On a real restart, slots owned by another Broker instance are dead even if their
      // wall-clock lease has not expired yet. Only explicit desktop tasks use this rule.
      if (startup) run(`DELETE FROM execution_slots WHERE task_id IN (
        SELECT task_id FROM tasks WHERE executor_kind='dsh-desktop' AND exec_status IN ('claimed','delivered','accepted','running','cancel_requested')
      ) AND (? IS NULL OR owner_id IS NULL OR owner_id<>?)`, ownerId, ownerId)
      run(`DELETE FROM execution_slots WHERE NOT EXISTS (
        SELECT 1 FROM tasks t WHERE t.task_id=execution_slots.task_id
        AND t.exec_status IN ('claimed','delivered','accepted','running','cancel_requested')
        AND t.current_attempt_id=execution_slots.attempt_id AND execution_slots.expires_at>? AND t.target_agent!='muse')`, now)
      const lost = all(`SELECT task_id,exec_status,current_attempt_id,cancel_requested_at,executor_kind,executor_request_json FROM tasks t
        WHERE exec_status IN ('claimed','delivered','accepted','running','cancel_requested')
        AND (? OR current_attempt_id IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM execution_slots s WHERE s.task_id=t.task_id)`, Number(startup))
      let count = 0
      for (const t of lost) {
        if (isDurableDesktop(t)) {
          // Only an explicit DSH desktop task is re-attached, as the same taskId and fingerprint.
          // Its status is recoverable (queued/cancel_requested), never downgraded to headless.
          const cancel = t.exec_status === 'cancel_requested' || (t.exec_status === 'unknown' && t.cancel_requested_at != null)
          const status = cancel ? 'cancel_requested' : 'queued'
          run(`UPDATE tasks SET exec_status=?,current_attempt_id=NULL,recovery_needed=1,updated_at=?,finished_at=NULL,
            last_error_code='LEASE_LOST',last_error=? WHERE task_id=?`, status, now, 'desktop task detached; reattaching to the original native task', t.task_id)
          run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)',
            t.task_id, 'recovered', JSON.stringify({ timestamp: now, attemptId: t.current_attempt_id, reason: 'lease lost', executor: 'dsh-desktop', cancelRequested: cancel }), now)
          count++
          continue
        }
        const status = t.exec_status === 'claimed' ? 'queued' : 'unknown'
        run("UPDATE tasks SET exec_status=?,current_attempt_id=NULL,updated_at=?,last_error_code='LEASE_LOST' WHERE task_id=?", status, now, t.task_id)
        run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)',
          t.task_id, status, JSON.stringify({ timestamp: now, attemptId: t.current_attempt_id, reason: 'lease lost' }), now)
        count++
      }
      if (startup) {
        // An explicit durable DSH desktop task left in unknown (including older journals that
        // recorded LEASE_LOST, or a status observation with insufficient evidence) is offered
        // back to the same native task on startup. The bridge idempotency check decides whether
        // the original task is still known; no other unknown task is retried.
        const stranded = all(`SELECT task_id,cancel_requested_at FROM tasks WHERE exec_status='unknown'
          AND executor_kind='dsh-desktop' AND recovery_needed=0 AND executor_request_json IS NOT NULL`)
        for (const t of stranded) {
          const cancel = t.cancel_requested_at != null
          const status = cancel ? 'cancel_requested' : 'queued'
          run(`UPDATE tasks SET exec_status=?,recovery_needed=1,updated_at=?,finished_at=NULL,
            last_error='desktop task detached; reattaching to the original native task' WHERE task_id=?`, status, now, t.task_id)
          run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)',
            t.task_id, 'recovered', JSON.stringify({ timestamp: now, attemptId: null, reason: 'lease lost', executor: 'dsh-desktop', cancelRequested: cancel }), now)
          count++
        }
      }
      if (count) rev++
      return count
    })
  }

  function claimRecoverableDesktop(agent, now, leaseMs) {
    const row = get(`SELECT t.*,coalesce(t.session_key,'native:'||coalesce(t.target_session_id,b.native_session_id),'room:'||t.room_id) AS lock_key,
        coalesce(t.target_session_id,b.native_session_id) AS native
      FROM tasks t JOIN rooms r ON r.room_id=t.room_id AND r.status='active'
      LEFT JOIN topic_bindings b ON b.room_id=t.room_id AND b.agent=t.target_agent
      WHERE t.target_agent=? AND t.executor_kind='dsh-desktop' AND t.recovery_needed=1
        AND t.executor_request_json IS NOT NULL AND t.exec_status IN ('queued','cancel_requested') AND t.available_at<=?
      ORDER BY t.queue_seq LIMIT 1`, agent, now)
    if (!row) return null
    const id = row.task_id, attempt = randomUUID(), keepCancel = row.exec_status === 'cancel_requested'
    const updated = get(`UPDATE tasks SET exec_status=?,attempt_no=attempt_no+1,current_attempt_id=?,session_key=?,target_session_id=coalesce(target_session_id,?),
        updated_at=?,started_at=CASE WHEN ?=1 THEN started_at ELSE NULL END,finished_at=NULL,result_text=NULL,
        last_error_code=NULL,last_error=NULL,recovery_needed=0,available_at=0
      WHERE task_id=? AND exec_status=? AND recovery_needed=1 RETURNING *`,
      keepCancel ? 'cancel_requested' : 'claimed', attempt, row.lock_key, row.native, now, keepCancel ? 1 : 0, id, row.exec_status)
    if (!updated) return null
    const slot = all('SELECT slot_no FROM execution_slots WHERE agent=? ORDER BY slot_no', agent).map((s) => s.slot_no)
    const slotNo = slot.includes(1) ? (slot.includes(2) ? null : 2) : 1
    if (!slotNo) throw Error('desktop recovery slot unavailable')
    run('INSERT INTO execution_slots(task_id,agent,slot_no,attempt_id,owner_id,session_key,acquired_at,heartbeat_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)',
      id, agent, slotNo, attempt, instanceId, updated.session_key, now, now, now + leaseMs)
    run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)',
      id, 'claimed', JSON.stringify({ ownerId: instanceId, attemptId: attempt, timestamp: now, recovered: true }), now)
    rev++
    return { ...updated, taskId: id, attemptId: attempt, recovered: true }
  }

  function claimNextTask(agent, { ownerId = instanceId, leaseMs = 30000 } = {}) {
    if (!LOCAL_AGENTS.includes(agent)) return null
    return atomic(() => {
      const now = Date.now()
      if (get('SELECT 1 FROM execution_slots WHERE agent=? AND (expires_at IS NULL OR expires_at<=?) LIMIT 1', agent, now))
        recoverExpiredLeases(false)
      const slots = all('SELECT slot_no FROM execution_slots WHERE agent=?', agent)
      if (slots.length >= 2) return null
      const slot = slots.some((s) => s.slot_no === 1) ? 2 : 1
      // Re-attach an interrupted explicit DSH desktop task before admitting new work.
      const recovering = claimRecoverableDesktop(agent, now, leaseMs)
      if (recovering) return recovering
      const task = get(ELIGIBLE + ' ORDER BY queue_seq LIMIT 1', agent, agent, now, now)
      if (!task) return null
      const id = task.task_id, attempt = randomUUID()
      const updated = get(`UPDATE tasks SET exec_status='claimed',attempt_no=attempt_no+1,current_attempt_id=?,session_key=?,target_session_id=?,updated_at=?,started_at=NULL,finished_at=NULL,result_text=NULL,last_error_code=NULL,last_error=NULL
        WHERE task_id=? AND exec_status='queued' RETURNING *`, attempt, task.lock_key, task.native, now, id)
      if (!updated) return null
      rev++
      run('INSERT INTO execution_slots(task_id,agent,slot_no,attempt_id,owner_id,session_key,acquired_at,heartbeat_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)',
        id, agent, slot, attempt, ownerId, task.lock_key, now, now, now + leaseMs)
      run("UPDATE topic_bindings SET session_state='running',updated_at=? WHERE room_id=? AND agent=? AND session_state='idle'", now, task.room_id, agent)
      run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)',
        id, 'claimed', JSON.stringify({ ownerId, attemptId: attempt, timestamp: now }), now)
      return { ...updated, taskId: id, attemptId: attempt }
    })
  }

  const heartbeatSlot = (id, attempt, leaseMs = 30000) => {
    const now = Date.now()
    return !!run('UPDATE execution_slots SET heartbeat_at=?,expires_at=? WHERE task_id=? AND attempt_id=? AND expires_at>?', now, now + leaseMs, id, attempt, now).changes
  }
  const enqueueOutbox = (kind, key, payload) => {
    const now = Date.now()
    run('INSERT INTO outbox(kind,dedup_key,payload_json,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(dedup_key) DO NOTHING', kind, key, JSON.stringify(payload), now, now)
  }
  const queueReply = (id, evidence) => atomic(() => {
    const t = recordEvent(id, 'pending_return', evidence)
    enqueueOutbox('reply', 'reply:' + id, { taskId: id })
    return t
  })

  function finishAttempt(id, attempt, status, evidence, resultText = null, errorInfo = {}) {
    if (!attempt || !TERMINAL_EXEC.has(status)) throw Error('invalid finish')
    const json = serializeEvidence(evidence)
    return atomic(() => {
      const task = getTask(id), now = Date.now()
      if (task.current_attempt_id !== attempt) return null
      const desktop = task.executor_kind === 'dsh-desktop'
      if (task.exec_status === 'cancel_requested' && status !== 'unknown' && status !== 'cancelled' && !(desktop && (status === 'completed' || status === 'failed'))) return null
      if (!get('SELECT 1 FROM execution_slots WHERE task_id=? AND attempt_id=? AND expires_at>?', id, attempt, now)) return null
      // A desktop task whose native terminal proof arrives after cancel_requested keeps that
      // native verdict (completed wins the race; a native failed result is also evidence).
      const nativeDesktopTerminal = desktop && task.exec_status === 'cancel_requested' && (status === 'completed' || status === 'failed')
      if (status !== 'unknown' && !nativeDesktopTerminal && !NEXT[task.exec_status]?.includes(status)) throw Error('invalid transition')
      run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)', id, status, json, now)
      run('DELETE FROM execution_slots WHERE task_id=?', id)
      const nextReply = status === 'completed' ? 'pending_return' : task.reply_status
      if (status === 'completed') {
        run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)', id, 'pending_return', json, now)
        enqueueOutbox('reply', 'reply:' + id, { taskId: id })
      }
      const row = get(
        `UPDATE tasks SET exec_status=?,reply_status=?,current_attempt_id=NULL,recovery_needed=0,updated_at=?,finished_at=?,result_text=coalesce(?,result_text),last_error_code=?,last_error=?,
         unknown_since=CASE WHEN ?='unknown' THEN coalesce(unknown_since,?) ELSE NULL END WHERE task_id=? RETURNING *`,
        status, nextReply, now, now, resultText, errorInfo?.code ?? null, errorInfo?.message ?? null, status, now, id
      )
      if (status !== 'unknown') {
        run("UPDATE topic_bindings SET session_state='idle',updated_at=? WHERE room_id=? AND agent=? AND session_state IN ('running','cancelling')", now, task.room_id, task.target_agent)
      }
      rev++
      return row
    })
  }

  const reconcileOnStartup = (ownerId = instanceId) => {
    if (!ownerId) throw Error('missing owner')
    // Expired desktop uncertainty is isolated before a restart can replay it. Fresh unknown
    // desktop tasks still reattach to the original native task below.
    return reconcileStopUnconfirmed(0) + recoverExpiredLeases(true, ownerId)
  }

  function upsertMessageDelivery({msgId, roomId, agent, deliveryStatus, wakeupStatus, reason=null, taskId=null, lastError=null, deliveredAt=null, incrementAttempt=false, now=Date.now()}) {
    if (deliveryStatus !== undefined && !['queued','delivered','failed'].includes(deliveryStatus)) throw Error('invalid delivery status')
    if (wakeupStatus !== undefined && !['none','pending','sent','throttled','skipped','offline','failed'].includes(wakeupStatus)) throw Error('invalid wakeup status')
    run(`INSERT INTO message_deliveries(msg_id,room_id,agent,delivery_status,wakeup_status,reason,task_id,attempts,last_error,delivered_at,updated_at)
      VALUES(?,?,?,coalesce(?,'queued'),coalesce(?,'none'),?,?,?,?,?,?) ON CONFLICT(msg_id,agent) DO UPDATE SET
      delivery_status=coalesce(?,delivery_status),wakeup_status=coalesce(?,wakeup_status),reason=excluded.reason,
      task_id=coalesce(excluded.task_id,task_id),attempts=attempts+excluded.attempts,last_error=excluded.last_error,
      delivered_at=coalesce(excluded.delivered_at,delivered_at),updated_at=excluded.updated_at`,
      msgId,roomId,agent,deliveryStatus ?? null,wakeupStatus ?? null,reason,taskId,incrementAttempt ? 1 : 0,lastError,deliveredAt,now,deliveryStatus ?? null,wakeupStatus ?? null)
    return listMessageDeliveries({msgId,agent})[0]
  }
  function listMessageDeliveries({msgId=null,roomId=null,agent=null,limit=50}={}) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw Error('invalid limit')
    return all(`SELECT d.*,a.acked_at AS ackedAt FROM message_deliveries d LEFT JOIN collab_broadcast_acks a
      ON a.msg_id=d.msg_id AND a.agent=d.agent AND a.status='acked'
      WHERE (? IS NULL OR d.msg_id=?) AND (? IS NULL OR d.room_id=?) AND (? IS NULL OR d.agent=?)
      ORDER BY d.msg_id DESC,d.agent LIMIT ?`,msgId,msgId,roomId,roomId,agent,agent,limit)
      .map(row => ({...decode(row),acked:row.ackedAt != null}))
  }

  const fieldName = col => col.replace(/_json$/, '').replace(/_([a-z])/g, (_, c) => c.toUpperCase())
  function decode(row) {
    if (!row) return null
    return Object.fromEntries(Object.entries(row).map(([col,value]) => [fieldName(col),
      col.endsWith('_json') && value != null ? JSON.parse(value) : value]))
  }
  // Only fixed schema lists supply SQL identifiers.
  function saveObject(table, keys, fields, obj, now) {
    const cols = Object.keys(keys), values = Object.values(keys), updates = []
    for (const col of fields.split(' ')) {
      const name = fieldName(col)
      if (!Object.hasOwn(obj,name) || obj[name] === undefined) continue
      cols.push(col)
      values.push(col.endsWith('_json') && obj[name] != null ? JSON.stringify(obj[name]) : obj[name])
      updates.push(col+'=excluded.'+col)
    }
    if (table === 'contracts' || table === 'agents') { cols.push('created_at'); values.push(now) }
    if (table === 'campaigns') { cols.push('created_at'); values.push(obj.createdAt ?? now) }
    cols.push('updated_at'); values.push(now); updates.push('updated_at=excluded.updated_at')
    run('INSERT INTO '+table+'('+cols.join(',')+') VALUES('+cols.map(()=>'?').join(',')+') ON CONFLICT('+Object.keys(keys).join(',')+') DO UPDATE SET '+updates.join(','),...values)
  }
  function invalid(code) {
    throw Object.assign(new Error(code), { status: 400, code })
  }
  function getAgent(agentId) {
    return decode(get('SELECT * FROM agents WHERE agent_id=?', agentId))
  }
  function listAgents({ status = 'active', kind = null, tenantId = null } = {}) {
    return all(`SELECT * FROM agents WHERE (? IS NULL OR status=?) AND (? IS NULL OR kind=?)
      AND (? IS NULL OR tenant_id=?) ORDER BY agent_id`, status, status, kind, kind, tenantId, tenantId).map(decode)
  }
  function resolveAgentAlias(name) {
    if (typeof name !== 'string') return null
    const key = name.trim().toLowerCase()
    if (key === '所有人' || key === 'all') return 'all'
    if (key === 'keith') return key
    return get(`SELECT agent_id FROM agents WHERE status='active' AND
      (agent_id=? COLLATE NOCASE OR EXISTS (SELECT 1 FROM json_each(aliases_json) WHERE value=? COLLATE NOCASE))
      ORDER BY (agent_id=? COLLATE NOCASE) DESC,agent_id LIMIT 1`, key, key, key)?.agent_id ?? null
  }
  function checkCapabilities(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('INVALID_CAPABILITIES')
  }
  function registerAgent({ agentId, declareOnly = false, now = Date.now(), ...fields }) {
    if (typeof agentId !== 'string' || !agentId.trim() || agentId !== agentId.trim() ||
        ['keith','all','所有人'].includes(agentId.toLowerCase())) invalid('INVALID_AGENT')
    if (fields.declaredCapabilities !== undefined) checkCapabilities(fields.declaredCapabilities)
    if (!declareOnly && fields.grantedCapabilities !== undefined) checkCapabilities(fields.grantedCapabilities)
    if (fields.aliases !== undefined && (!Array.isArray(fields.aliases) ||
        fields.aliases.some(a => typeof a !== 'string' || !a.trim()))) invalid('INVALID_ALIAS')
    return atomic(() => {
      // Declarations can never re-enable a disabled identity or change its routing.
      const columns = declareOnly ? 'declared_capabilities_json' :
        'display_name kind adapter_type status granted_capabilities_json declared_capabilities_json aliases_json tenant_id'
      saveObject('agents', { agent_id: agentId }, columns, fields, now)
      return getAgent(agentId)
    })
  }
  function grantAgentCapabilities(agentId, grantedCapabilities, { now = Date.now() } = {}) {
    checkCapabilities(grantedCapabilities)
    return atomic(() => {
      run('UPDATE agents SET granted_capabilities_json=?,updated_at=? WHERE agent_id=?',
        JSON.stringify(grantedCapabilities), now, agentId)
      return getAgent(agentId)
    })
  }

  function checkedCommit(hash) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{7,40}$/i.test(hash)) invalid('INVALID_COMMIT_HASH')
    return hash.toLowerCase()
  }
  function recordReviewGate({ taskId, commitHash, stage, status = 'pending', reviewerAgent = null,
    evidence = {}, note = null, now = Date.now() }) {
    if (!['self_test','independent_review','integration_review','final_approval'].includes(stage)) invalid('INVALID_GATE_STAGE')
    if (!['pending','passed','changes_requested','invalidated'].includes(status)) invalid('INVALID_GATE_STATUS')
    if (typeof taskId !== 'string' || !taskId.trim()) invalid('INVALID_TASK_ID')
    const hash = checkedCommit(commitHash)
    return atomic(() => {
      run(`INSERT INTO review_gates(gate_id,task_id,commit_hash,stage,status,reviewer_agent,evidence_json,note,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id,commit_hash,stage) DO UPDATE SET
        status=excluded.status,reviewer_agent=excluded.reviewer_agent,evidence_json=excluded.evidence_json,
        note=excluded.note,updated_at=excluded.updated_at`,
        randomUUID(), taskId, hash, stage, status, reviewerAgent, JSON.stringify(evidence), note, now, now)
      return decode(get('SELECT * FROM review_gates WHERE task_id=? AND commit_hash=? AND stage=?', taskId, hash, stage))
    })
  }
  function invalidateReviewGatesForNewCommit(taskId, newCommitHash, { now = Date.now() } = {}) {
    return run(`UPDATE review_gates SET status='invalidated',updated_at=?
      WHERE task_id=? AND commit_hash<>? AND status='passed'`, now, taskId, checkedCommit(newCommitHash)).changes
  }
  function listReviewGates(taskId, { commitHash = null } = {}) {
    const hash = commitHash === null ? null : checkedCommit(commitHash)
    return all(`SELECT * FROM review_gates WHERE task_id=? AND (? IS NULL OR commit_hash=?)
      ORDER BY updated_at DESC,stage`, taskId, hash, hash).map(decode)
  }

  function getMemoryCandidate(id) {
    return decode(get('SELECT * FROM memory_candidates WHERE candidate_id=?', id))
  }
  function saveMemoryCandidate(row) {
    const { candidateId = randomUUID(), roomId = null, sourceType = 'manual', sourceId = candidateId,
      campaignId = null, taskId = null, kind = '环境事实', scope = 'project:agent-room', topicKey,
      credibility = 'A', title, body, createdBy, createdAt = Date.now() } = row
    if (!['task_failed','gate_rejected','campaign_completed','decision_enforced','issue_closed','manual'].includes(sourceType)
      || !['坑','决定','环境事实'].includes(kind) || !['A','B'].includes(credibility)
      || ![sourceId,topicKey,title,body,createdBy].every(v => typeof v === 'string' && v.trim())) invalid('INVALID_MEMORY_CANDIDATE')
    run(`INSERT INTO memory_candidates(candidate_id,room_id,source_type,source_id,campaign_id,task_id,kind,scope,
      topic_key,credibility,title,body,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_type,source_id,topic_key) DO NOTHING`,candidateId,roomId,sourceType,sourceId,campaignId,
      taskId,kind,scope,topicKey,credibility,title,body,createdBy,createdAt,createdAt)
    return decode(get('SELECT * FROM memory_candidates WHERE source_type=? AND source_id=? AND topic_key=?',sourceType,sourceId,topicKey))
  }
  function listMemoryCandidates({ status = null, roomId = null, limit = 100 } = {}) {
    return all(`SELECT * FROM memory_candidates WHERE (? IS NULL OR status=?) AND (? IS NULL OR room_id=?)
      ORDER BY created_at DESC,rowid DESC LIMIT ?`,status,status,roomId,roomId,Math.min(500,Math.max(1,Number(limit)|0))).map(decode)
  }
  function updateMemoryCandidateStatus(id, { status, exportedPath = null }) {
    if (!['exported','discarded'].includes(status) || (status === 'exported' && !exportedPath)) invalid('INVALID_MEMORY_STATUS')
    run("UPDATE memory_candidates SET status=?,exported_path=?,updated_at=? WHERE candidate_id=? AND status='candidate'",
      status,exportedPath,Date.now(),id)
    return getMemoryCandidate(id)
  }
  function getCampaign(id) {
    return decode(get('SELECT * FROM campaigns WHERE campaign_id=?', id))
  }
  function listCampaigns({ roomId = null, status = null } = {}) {
    return all(`SELECT * FROM campaigns WHERE (? IS NULL OR room_id=?) AND (? IS NULL OR status=?)
      ORDER BY updated_at DESC,campaign_id`,roomId,roomId,status,status).map(decode)
  }
  function saveCampaign(row) {
    if (!row.campaignId) invalid('INVALID_CAMPAIGN')
    saveObject('campaigns', { campaign_id: row.campaignId },
      'room_id title goal coordinator_agent status current_phase_key phases_json version created_by',
      row, row.updatedAt ?? Date.now())
    return getCampaign(row.campaignId)
  }
  function linkTaskToCampaign(taskId, { campaignId, phaseKey, stepKey }) {
    return atomic(() => {
      const campaign = getCampaign(campaignId)
      const task = getTask(taskId)
      if (!campaign || task.room_id !== campaign.roomId || (task.campaign_id && task.campaign_id !== campaignId) ||
          !campaign.phases.find(p => p.key === phaseKey)?.steps?.some(s => s.key === stepKey))
        invalid('INVALID_CAMPAIGN_LINK')
      run('UPDATE tasks SET campaign_id=?,phase_key=?,step_key=? WHERE task_id=?',campaignId,phaseKey,stepKey,taskId)
      return getTask(taskId)
    })
  }

  function getTaskContext(taskId) {
    return decode(get('SELECT * FROM task_contexts WHERE task_id=?',taskId))
  }
  function saveTaskContext(taskId, contextObj, {now=Date.now()}={}) {
    return atomic(() => {
      const obj = {...getTaskContext(taskId),...contextObj}
      saveObject('task_contexts',{task_id:taskId},
        'room_id goal stage contract_id contract_version base_commit branch worktree_path write_scope_json non_goals_json early_stop_rules_json verify_commands_json reviewer_agent decisions_json upstream_commits_json last_test_result_json blockers_json review_feedback_json memory_hints_json skill_hints_json',obj,now)
      return getTaskContext(taskId)
    })
  }
  function getContract(contractId, version=null) {
    return decode(get('SELECT * FROM contracts WHERE contract_id=? AND (? IS NULL OR version=?) ORDER BY version DESC LIMIT 1',contractId,version,version))
  }
  function listContracts({contractId=null,status=null}={}) {
    return all('SELECT * FROM contracts WHERE (? IS NULL OR contract_id=?) AND (? IS NULL OR status=?) ORDER BY contract_id,version DESC',contractId,contractId,status,status).map(decode)
  }
  function saveContract(contractObj,{now=Date.now()}={}) {
    const {contractId,version}=contractObj
    if (!Number.isSafeInteger(version) || version<1) throw Error('invalid contract version')
    return atomic(() => {
      const obj = {...getContract(contractId,version),...contractObj}
      if (obj.status !== undefined && !['draft','frozen','superseded'].includes(obj.status)) throw Error('invalid contract status')
      saveObject('contracts',{contract_id:contractId,version},
        'status owner base_commit frozen_commit participants_json interfaces_json acceptance_tests_json summary diff_json frozen_at',obj,now)
      return getContract(contractId,version)
    })
  }
  function setTaskCollabState(taskId,collabState,{blockedReason=null,blockedOwner=null,unblockCondition=null,now=Date.now()}={}) {
    if (!['pending','ready','running','blocked','reviewing','changes_requested','accepted','integrated'].includes(collabState)) throw Error('invalid collab state')
    run('UPDATE tasks SET collab_state=?,blocked_reason=?,blocked_owner=?,unblock_condition=?,updated_at=? WHERE task_id=?',
      collabState,blockedReason,blockedOwner,unblockCondition,now,taskId)
    return getTask(taskId)
  }
  function markTaskTurnPosted(taskId,msgId,{now=Date.now()}={}) {
    run('UPDATE tasks SET turn_posted_msg_id=?,updated_at=? WHERE task_id=?',msgId,now,taskId)
    return getTask(taskId)
  }

  return {
    registerAgent, grantAgentCapabilities, getAgent, listAgents, resolveAgentAlias,
    recordReviewGate, invalidateReviewGatesForNewCommit, listReviewGates,
    saveCampaign, getCampaign, listCampaigns, linkTaskToCampaign,
    saveMemoryCandidate, getMemoryCandidate, listMemoryCandidates, updateMemoryCandidateStatus,
    upsertMessageDelivery, listMessageDeliveries, saveTaskContext, getTaskContext, saveContract, getContract, listContracts,
    setTaskCollabState, markTaskTurnPosted,
    db, instanceId, revision, get, run, all, atomic, ensureRoom, getTask, duplicate, createTask,
    recordEvent, previewContext, confirmContext, healthMetrics, claimNextTask, heartbeatSlot,
    setTaskExecutor, deferDesktopAttempt,
    enqueueOutbox, queueReply, finishAttempt, recoverExpiredLeases, reconcileStopUnconfirmed,
    getBinding, saveBinding, isolateSessionBinding, recoverSessionBinding, resetSessionBinding,
    recordWakeupEvent, countWakeupWindow,
    listMuseOutbox, reconcileOnStartup,
    close: () => { stmts.clear(); db.close() },
  }
}
