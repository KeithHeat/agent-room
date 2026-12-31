# Agent Room Four-Agent Group Broker — Protocol Contract v1

落盘目录：Agent Room 项目根目录（默认当前工作目录，可用 `AGENT_ROOM_BASE_DIR` 配置）
状态：v1.0 定版（Stage 1 契约，供 Antigravity / Codex / DSH / Muse 统一对齐）

---

## 1. 通信通道与本机鉴权

- **本机命名管道**：`\\.\pipe\LOCAL\agent-room-broker-v1`（可用 `AGENT_ROOM_PIPE` 配置；仅当前 Windows 登录会话可见）
- **帧格式**：NDJSON（换行分隔 UTF-8 JSON，单帧上限 4 MB）
- **本机鉴权**：所有业务请求必须在顶层带 `auth: "<64-hex>"`，与 `secrets/broker.key`（首次启动生成，NTFS ACL 仅当前用户可读）使用 `crypto.timingSafeEqual` 校验。
- **请求帧**：`{ "id": "req-uuid", "auth": "<hex>", "action": "<action>", "agent": "antigravity|codex|dsh|muse|keith", "payload": { ... } }`
- **响应帧**：`{ "id": "req-uuid", "ok": true|false, "data": { ... }, "error": { "code": "...", "message": "..." } }`

---

## 2. SQLite 数据模型（WAL 模式，`data/broker.db`）

```sql
CREATE TABLE rooms (
  room_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', -- active | paused | archived
  host_agent TEXT NOT NULL DEFAULT 'muse',
  host_lease_until INTEGER NOT NULL DEFAULT 0,
  round_count INTEGER NOT NULL DEFAULT 0,
  wakeup_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE topic_bindings (
  room_id TEXT NOT NULL,
  agent TEXT NOT NULL,            -- antigravity | codex | dsh | muse
  native_session_id TEXT NOT NULL,
  model TEXT,
  workspace_cwd TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, agent)
);

CREATE TABLE messages (
  msg_id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]', -- ["codex","dsh"] or ["all"]
  msg_type TEXT NOT NULL DEFAULT 'chat',    -- chat | dispatch | steer | queue | notify | reply | system
  expect_reply INTEGER NOT NULL DEFAULT 0,
  task_id TEXT,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE cursors (
  room_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  last_read_msg_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, agent)
);

CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  parent_task_id TEXT,
  root_task_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  origin_agent TEXT NOT NULL,
  target_agent TEXT NOT NULL,
  target_session_id TEXT,
  model TEXT,
  mode TEXT NOT NULL DEFAULT 'queue',       -- steer | queue | parallel | notify
  depth INTEGER NOT NULL DEFAULT 0,
  hop_count INTEGER NOT NULL DEFAULT 0,
  followup_count INTEGER NOT NULL DEFAULT 0,
  exec_status TEXT NOT NULL DEFAULT 'queued', -- queued | delivered | accepted | running | completed | failed | cancelled | unknown
  reply_status TEXT NOT NULL DEFAULT 'none',  -- none | pending_return | returned | acked | return_failed
  idempotency_key TEXT UNIQUE,
  prompt TEXT NOT NULL,
  result_text TEXT,
  worktree_path TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE task_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  event_type TEXT NOT NULL,       -- delivered | accepted | running | completed | failed | returned | acked | cancelled
  evidence_json TEXT NOT NULL,    -- 必须包含执行器真实证据: pid/exit_code/raw_event_id/timestamp
  created_at INTEGER NOT NULL
);

CREATE TABLE task_dependencies (
  waiter_task_id TEXT NOT NULL,
  blocker_task_id TEXT NOT NULL,
  PRIMARY KEY (waiter_task_id, blocker_task_id)
);

CREATE TABLE agent_capabilities (
  agent TEXT PRIMARY KEY,
  adapter_pipe TEXT,
  capabilities_json TEXT NOT NULL,
  last_heartbeat_at INTEGER NOT NULL
);
```

---

## 3. 硬路由与防死循环规则（代码级强制）

1. **平权 `@` + 权限分级**：
   - 任意成员可定向 `@` 单个成员；
   - `@all`（`@所有人`）与取消/修改他人任务，仅允许 `keith` 与持有有效 `host_lease_until > now` 的当前主持人。
2. **默认不唤醒**：
   - `msg_type = 'notify'` 或无 `@` 的普通 `chat` 消息，只落库进 `messages`，**不唤醒任何 Agent**（保留在增量游标中供下次读取）。
   - 任务完成通知默认 `expect_reply = 0`，绝不触发二次乒乓回复。
3. **忙碌四模式**：
   - 目标空闲 → 直接执行；
   - 目标正忙 + 同任务补充 → `steer`（若目标能力表声明不支持 `steer`，自动降级 `queue` 并向发送者回告）；
   - 目标正忙 + 不相关提问 → `queue`；
   - 目标正忙 + 独立任务且并发未满（单家并发上限 `2`）→ `parallel`；
   - 进度广播 → `notify`。
4. **硬熔断上限（仅 `keith` 可手动放开）**：
   - `MAX_GROUP_ROUNDS = 3`
   - `MAX_DELEGATE_DEPTH = 3`
   - `MAX_ROOM_WAKEUPS = 12`
   - `MAX_MENTION_HOPS = 2`
   - `MAX_AUTO_FOLLOWUPS = 5`
   - 禁止同任务链环路委派（`A -> B -> A`）与循环依赖（DFS 检测 `task_dependencies` 环路即拒）。
5. **Keith 人类优先权**：
   - `sender === 'keith'` 且含停止指令 → 立即置 `rooms.status = 'paused'`，停止新唤醒并向在途执行器下发取消信号。

---

## 4. 统一 MCP 工具集（三家本地统一暴露）

- `room_post({ roomId, content, mentions?, msgType?, expectReply? })`
- `room_read({ roomId, sinceMsgId?, limit? })`（默认按调用方 `cursors.last_read_msg_id` 返回增量）
- `task_dispatch({ roomId, targetAgent, prompt, model?, mode?, parentTaskId?, idempotencyKey? })`
- `task_inject({ taskId, content, mode: "steer"|"queue", expectReply? })`
- `task_status({ taskId })`（返回分离的 `exec_status`、`reply_status` 及 `task_events` 证据链）
- `task_cancel({ taskId, reason })`
- `agent_health()`（返回四家心跳与 13 项能力矩阵）

---

## 5. 适配器标准接口（Broker → Adapter）

每个适配器只需实现 4 个标准动作：
1. `register`：上报 `agent`、`adapter_pipe` 与 13 项真实能力声明，每 15s 心跳；
2. `execute_task`：接收 `{ taskId, sessionId?, model?, prompt, cwd }`，**必须**回传带真实证据的 `accepted` → `running`（如有）→ `completed/failed` 事件；
3. `inject_message`：接收 `{ taskId, sessionId, mode: "steer"|"queue", content }`；
4. `cancel_task`：接收 `{ taskId }`，终止进程或发取消信号。
