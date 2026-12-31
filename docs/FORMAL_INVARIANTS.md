# AgentBroker 隐式不变量形式化证明与反例实证报告

本文档系统性梳理 Agent Room Broker 的全部 **14 条隐式不变量**。每条不变量均经过源码审计 + 可复现反例构造（`scratch/prove_counterexamples.mjs`）+ 2,000 步状态机模型检验（`tests/formal_invariants.test.mjs`）与 Property-Based Tests（`tests/property_bugs.test.mjs`）验证。

---

## 一、已发现并彻底修复的 8 个真实反例（Counterexamples）

| 编号 | 对应不变量 | 改造前反例（已实际复现） | 根因位置 | 修复方式与证明状态 |
|---|---|---|---|---|
| **CE-01** | INV-01 人类覆写权 | Keith 在 `/board` 连续发送第 13 次 `@` 时被 `Error: wakeup limit` 拒死 | `broker/task_service.mjs:39` 硬编码 `{...input, override: false}` 吞掉了 Keith 的 `override: true` | `submit(kind, input, { actor, cloud, override })` 仅对 `actor === 'keith'` 透传 `override` 且不污染幂等指纹；`board_http.mjs` `/api/post` 传 `override: true`。**已证明成立**（`PB-04`） |
| **CE-02** | INV-02/03 租约过期不崩溃不阻塞 | 过期租约未扫描前，`claimNextTask` 放行同 `session_key` 任务后撞 `UNIQUE(agent, session_key)` 直接崩溃，且 2 条过期槽直接锁死第 3 个房间 | `core/store.mjs:254` 未先回收过期租约，且 `eligible` 过滤了 `expires_at > now` 但槽位表仍存过期行 | `claimNextTask` 在同一 `BEGIN IMMEDIATE` 事务开头检测到过期槽即原子调用 `recoverExpiredLeases(false)`。**已证明成立**（`PB-01..03` + `formal_invariants`） |
| **CE-03** | INV-03 取消竞态与依赖唤醒活性 | ① `scheduler.running` 与 `dispatcher.activeControllers` 两张 Map 分裂存在微任务取消窗口；② MCP `record_event('completed')` 未触发 `scheduler.drainAll()` | `broker/dispatcher.mjs:13,62`、`broker/server.mjs:148` | 删除重复 Map，统一由 `scheduler.abortAttempt(attemptId)` 取消；`record_event` 终态立即触发 `drainAll()`。**已证明成立** |
| **CE-05** | INV-05 群发判定精确性 | 非房主 Agent 发 `@antigravity @keith`（仅唤醒 1 人）被 `names.length > 1` 误判为群发抛 `forbidden`；中文别名 `@哈基米/@大肥鱼/@Codex娘/@缪大斯` 无法唤醒 | `core/router.mjs:42-45` | `MENTION_RE` 支持中英文别名；`group` 改为按真实待唤醒数 `names.includes('all') || wakeups.length > 1` 判定。**已证明成立**（`PB-05..07`）；显式 `broadcast: true` 豁免群发房主鉴权，但保留滑动窗口唤醒配额与跳数保护。 |
| **CE-08** | INV-08 投递终止性 | 任务执行期间房间被 `archived`，`outbox` 对 `reply` 陷入无限指数退避永不终止，`reply_status` 永久卡在 `pending_return` | `broker/outbox.mjs:31` | 捕获 `archived` 永久错误时原子将 outbox 标为 `failed`、任务标为 `return_failed`。**已证明成立**（`PB-08`） |
| **CE-09** | INV-09 上下文保真 | `previewContext` 的 `AND content <> task.prompt` 误删群里别人发过的历史 `"OK"` / `"继续"` | `core/store.mjs:233` | 有 `source_msg_id` 时按 `msg_id < source_msg_id` 隔离，仅精确过滤此前同目标 `exec_status='failed'` 的同文重试消息。**已证明成立**（`PB-09`） |
| **CE-13** | INV-11 路径互斥（Windows 根目录） | `repoPath = 'D:\\'` 末尾已有 `\`，`b + path.sep` 变成 `'d:\\\\'`，导致 `D:\SubRepo` 绕过重叠检测 | `core/lease_worktree.mjs:29` | 归一化 `withSep(p) = p.endsWith(path.sep) ? p : p + path.sep`。**已证明成立**（`PB-11`） |
| **CE-14** | INV-07 状态机迁移完备性（模型检验发现！） | 2,000 步随机模型检验发现：任务在 `delivered` 阶段直接完成触发 `finishAttempt('completed')` 时抛 `invalid transition`（`claimed` 和 `accepted` 均允许直达 `completed`，唯独 `delivered` 遗漏） | `core/store.mjs:8` `NEXT.delivered` | 为 `NEXT.delivered` 补齐 `'completed'` 出边，状态机全链自洽。**已通过 2,000 步模型检验** |

*(注：另排查了假设反例 CE-04b `undefined` 键指纹冲突，经实测 `JSON.stringify` 会剥离 `undefined` 键值，该反例不成立。)*

---

## 二、核心不变量的形式化证明（结构归纳法）

设系统状态 $S = (R, M, T, L, D, O, W)$，其中 $R$ 为房间集、$M$ 为消息集、$T$ 为任务集、$L$ 为执行租约表 `execution_slots`、$D$ 为依赖边集 `task_dependencies`、$O$ 为投递表 `outbox`、$W$ 为工作树表 `worktrees`。所有状态迁移均运行在 SQLite 单写锁事务 `BEGIN IMMEDIATE ... COMMIT` 中（严格串行化）。

### INV-02：并发槽位严格有界与同会话互斥
> $\forall a \in \{\text{antigravity}, \text{codex}, \text{dsh}\}: |\{s \in L \mid s.\text{agent} = a\}| \le 2$，且 $\forall (a, k): |\{s \in L \mid s.\text{agent} = a \land s.\text{session\_key} = k\}| \le 1$，且 $\neg\exists s \in L: s.\text{agent} = \text{muse}$。

- **基础情况**：初始状态 $L = \emptyset$，三式平凡成立。
- **归纳步**：全库仅有 `claimNextTask(a)` 向 $L$ 插入行：
  1. 入口守卫 `LOCAL_AGENTS.includes(a)` 排除了 `muse`，证第三式；
  2. 在 `BEGIN IMMEDIATE` 事务内，先回收已过期租约，再查询 `slots.length < 2` 并仅分配 `slot_no ∈ {1, 2}` 中未占用者，且表级 `UNIQUE(agent, slot_no)` 约束保证即使代码回归亦由 SQLite 引擎强拒绝，证第一式；
  3. `ELIGIBLE` 查询要求 `NOT EXISTS (SELECT 1 FROM execution_slots s WHERE s.agent=a AND s.session_key=lock_key AND s.expires_at>now)`，加上表级 `UNIQUE(agent, session_key)` 约束，证第二式。
  4. `finishAttempt` / `recordEvent` / `recoverExpiredLeases` 仅执行 `DELETE`，单调减小集合基数。$\blacksquare$

### INV-06：任务依赖图严格无环（DAG）
> 图 $G = (T, D)$ 在任意时刻不含任何有向环。

- **基础情况**：初始 $D = \emptyset$，无环。
- **归纳步**：全库仅有 `router.addDependency(w, b)` 在 `BEGIN IMMEDIATE` 事务内新增边 $(w \to b)$。
  - 设插入前 $G$ 无环。若插入 $(w \to b)$ 形成环，则必存在从 $b$ 到 $w$ 的有向路径 $b \leadsto w$。
  - 函数以 `stack = [b]` 执行完整图遍历（DFS + `seen` 集合），若 $w$ 可达必命中 `id === waiter` 并抛 `dependency cycle` 回滚事务；若未命中，则不存在 $b \leadsto w$，故 $G \cup \{(w, b)\}$ 必无环。$\blacksquare$

### INV-07：终态单调不可逆与 Attempt 栅栏
> 设 $\text{Term} = \{\text{completed}, \text{failed}, \text{cancelled}\}$。若状态 $S_i$ 中 $t.\text{exec\_status} \in \text{Term}$，则对任意后续状态 $S_j (j > i)$，$t.\text{exec\_status}$ 恒不变且 $t \notin L$、$t.\text{current\_attempt\_id} = \text{NULL}$。

- **证明**：
  1. 状态迁移表 `NEXT` 中对任意 $u \in \text{Term}$ 均无出边（`NEXT[u] === undefined`）；
  2. `claimNextTask` 的 `WHERE` 条件严格限定 `exec_status = 'queued'`；
  3. `recoverExpiredLeases` 仅选取 `exec_status IN ('claimed','delivered','accepted','running','cancel_requested')`；
  4. `finishAttempt` 进入 $u \in \text{Term}$ 时在同一原子事务内同时执行 `DELETE FROM execution_slots WHERE task_id=?` 与 `current_attempt_id=NULL`，后续任何迟到的旧 `attempt` 均在 `task.current_attempt_id !== attempt` 检查处返回 `null`。$\blacksquare$

### INV-08：执行完成与回复投递解耦（至多一次执行 + 至少一次可靠回复）
> 若 $t.\text{exec\_status} = \text{completed}$，则 $\exists! o \in O: o.\text{dedup\_key} = \text{'reply:'} + t.\text{task\_id}$，且仅当群聊写入成功时 $t.\text{reply\_status} = \text{returned}$。

- **证明**：`finishAttempt`（与 `server.mjs` `record_event`）在将 $t.\text{exec\_status}$ 迁移至 `completed` 的同一 SQLite 事务内执行 `enqueueOutbox('reply', 'reply:' + id, ...)`，`outbox.dedup_key` 具备 `UNIQUE` 约束确保存在且唯一；`outbox.deliver` 在同一事务内执行 `router.postMessage` + `recordEvent('returned')` + `status='sent'`，崩溃则整笔回滚仅重试投递而不重跑适配器；若遇 `archived` 永久错误则原子转 `return_failed` 终止重试。$\blacksquare$

### INV-10：云端信箱认证、防重放与租约 Fencing
> ① 任意无有效 HMAC-SHA256 签名、超 $\pm 60\text{s}$ 窗口、或复用未过期 `nonce` 的请求必被拒（401）；② 已吊销 Agent 必被拒（403）且不连带影响其他密钥；③ `finish(id, leaseId, ...)` 仅当 `task.status === 'leased' ∧ task.leaseId === leaseId` 时才允许写入，否则返回 `409`。

- **证明**：`createMailboxApp` 初始化强制校验所有密钥两两不同（`seen.has(secret)` 抛错），保证独立吊销；每个受保护请求先校验格式与 $|t - \text{now}| \le 60000$，再以常数时间比对校验覆盖 `(method, path, stamp, nonce, rawBody)` 的 HMAC-SHA256，再原子检查 `revoked` 与 `nonces` 唯一性（D1 以 `INSERT OR IGNORE` 原子仲裁）；`finish` 仅在单条 `WHERE id=? AND status='leased' AND leaseId=?`（或内存等价条件）匹配时落库，过期重租会分配全新 UUID `leaseId`，故旧租约迟到回执必然命中不匹配分支返回 `409`。$\blacksquare$

### INV-11：工作树路径严格互斥
> 对任意 $w_1, w_2 \in W (w_1.\text{task\_id} \neq w_2.\text{task\_id})$，规范化路径后 $\neg\text{overlaps}(w_1.\text{path}, w_2.\text{path})$。

- **证明**：`canonical` 将所有路径解析为绝对路径（Windows 统一小写），`withSep` 保证末尾恰好有一个 `path.sep`（修复驱动器根目录反例 CE-13）；`reserveWorktree` 在 `BEGIN IMMEDIATE` 事务中检查新路径与 $W$ 中全部现存路径均无相等或前缀包含关系，冲突则拒绝插入。$\blacksquare$

### INV-12：唤醒配额滑动窗口（先落库后计唤醒，throttled 不阻断投递）
> 对任意房间 $r$ 与发送方 $a$：10 分钟滑动窗口内 $a$ 的 direct 唤醒事件数 $\le 12$、broadcast 事件数 $\le 2$，同一 pair 连续往返轮数 $< 4$；$a = \text{keith}$ 时不受上述约束（照记事件以断乒乓链）。超限目标返回 `throttled:[{agent, reason, retryAfterMs}]`，消息仍已持久化（save-before-throttle）。

- **证明**：`postMessage`/`dispatchTask`/`injectTask` 均在同一 `BEGIN IMMEDIATE` 事务内先 `save()` 落库消息再调 `throttleWakeups()`；direct 逐目标独立 `countWakeupWindow({kind:"direct"})` 与 `pingpongRounds()` 判定，broadcast 一次广播记为单条事件（targets 存全部目标）；计数/记录走 `wakeup_events` 表（`(room_id,sender,created_at)` 索引），`pingpongRounds` 查持久化 `messages` 表按 `ORDER BY msg_id DESC` 确定性回溯交替链（不受 `wakeup_events` 清理影响，Keith 无 `@` 发言即断链）；受限目标仅记入 `throttled`（诊断），不写投递意图、不抛异常，故消息与 `mention_chains` 已落库不丢失。$\blacksquare$

---

## 三、自动化验证矩阵
- **Property-Based Tests**：`tests/property_bugs.test.mjs`（覆盖 PB-01 至 PB-16，全量历史 22+ Bug 属性化随机验证）
- **状态机模型检验**：`tests/formal_invariants.test.mjs`（2,000 步随机交错状态迁移，每步全量断言所有核心不变量）
