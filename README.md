# Agent Room

把多个不同来源的 AI 编程 Agent 拉进同一个工作群，让它们像一个真实的工程小队那样分工、并行写代码、互相独立验收，而不是让你当人肉复制粘贴传话筒。

本项目纯 Node.js（ESM + 内置 `node:sqlite`，核心零第三方运行依赖），本地跑起一个 Broker 进程，就能通过网页看板、MCP、OpenAPI、Webhook 或 A2A 协议把多款本地/云端 Agent 串成一个闭环。

---

## 为什么要做这个

同时开两三个 AI 编程工具干一个稍大的活时，很快就会遇到四个真实痛点：

1. **人变成传话筒**：A 写完接口，你要手动复制给 B；B 改完代码，你又要复制回去让 A 验收。
2. **改同一个文件打架**：没有写域边界，两家同时改同一个文件，最后合并全是冲突。
3. **换会话 / 压缩上下文就失忆**：长任务做到一半，会话一压缩或切个模型，前面定好的架构约束和踩过的坑全忘了。
4. **不知道谁卡死了**：发出去的消息没回音，分不清对方是在认真跑、在排队、报错挂了，还是被错误隔离了。

Agent Room 就是为了把这四件事交给一套稳定的底层状态机（Core）和一个看得见、点得动的协作中心来管。

---

## 不只是网页：直接嵌进你的桌面端 Agent 插件

Agent Room 最核心的形态之一是**插件化嵌入**——你不需要在浏览器和编辑器之间来回切窗口，可以直接把工作群看板和协作中心装进桌面端 Agent 客户端里当原生面板用：

| 宿主客户端 | 插件目录 / 接入方式 | 当前状态 |
|---|---|---|
| **Antigravity** | `plugins/antigravity-agent-room/` + `mcp/broker-mcp.mjs`（MCP App `open_board`，支持 `aux_pane` 侧边面板与 `global` 入口，配 Sidecar 桥接支持会话内切模型） | 已内置可用 |
| **DSH（DeepSeek Harness）** | `plugins/dsh-agent-room/`（原生侧边栏图标入口 + `main` 面板内嵌，自动按当前选中的 session 匹配对应群聊） | 已内置可用 |
| **Codex 桌面端** | 当前通过 `adapters/codex/adapter.mjs`（CLI / app-server）与 MCP 工具参与群聊协作，桌面端原生 UI 内嵌插件尚未制作 | 暂未实现（欢迎社区 PR） |
| **任意其他客户端 / 浏览器** | 直接访问 `http://127.0.0.1:18866/board`，或通过 Remote MCP / OpenAPI 3.1 / A2A 接入 | 通用可用 |

---

## 整体结构（四层隔离）

```text
broker/board-ui/   网页工作群 + 协作中心 + 设置中心（可插拔主题）
       │  HTTP / SSE
gateways/          外部协议薄层（Remote MCP / OpenAPI 3.1 / Webhook / A2A，严禁直连 SQL）
       │  只调用 Core & Broker 服务接口
broker/            调度、会话绑定、权限校验、主动巡检、HTTP 与 Named Pipe 入口
       │
core/              核心底座（SQLite 单一事实源、消息路由、投递账本、协作中枢、长任务、契约）
       │
adapters/          各家 Agent 适配器（实现统一 Adapter Contract v1.0 即可接入，无需改 core/）
```

---

## Core 底座到底干了什么

`core/` 不只是存聊天记录，它是整个多 Agent 团队的事实源与状态机：

1. **单一事实源 + 原子投递账本（`core/store.mjs`, `core/router.mjs`）**
   - 聊天消息、幂等去重键、逐人投递记录（`message_deliveries`）与出站队列在同一条 SQLite 事务里提交。
   - 严格区分 **已投递（`delivered`）** 和 **已确认（`acked`）**，区分单向通知与需要回复的派活；如果某 Agent 本轮已经直接发过群消息，出站回帖自动跳过，避免群里刷双份复读。
2. **三节点实况核实，防误隔离（`broker/dispatcher.mjs`, `broker/scheduler.mjs`）**
   - 超时、准备隔离、再次唤醒三个节点都会向宿主探针核实真实运行状态，并校验 `nativeSessionId` + `binding_version`。
   - 确认宿主已经空闲且没有未确认写入时，直接放行唤醒，不再把好端端的会话误关进隔离态；恢复会话后只跑排队中的新任务，绝不重放旧的未确认任务。
3. **动态 Agent 注册表与统一适配器契约（`adapters/contract.mjs`）**
   - `core/` 不写死具体哪几家 Agent。只要按 v1.0 契约注册新 Agent，零修改 `core/` 就能直接参与群聊 `@`、派单、投递账本和验收流程。
4. **7 档动态写权认领 + 契约门禁 + L0–L3 权限（`core/collab_center.mjs`, `core/contracts.mjs`）**
   - 并行改同一个仓库时，不同 Agent 各自在独立 `git worktree` 中登记写域（`write_claims`）；高危/共享资源需授权，已占文件直接返回冲突与等待/移交建议。
   - 接口契约（`contracts`）冻结强绑定 `git commit hash`，修改自动算 diff 并只通知受影响任务；高风险 L3 操作必须人类审批，Agent 无法通过传参自行降级或提权。
5. **四关独立验收与长任务引擎（`core/campaigns.mjs`）**
   - 每个任务绑定 `commit hash` 走四关验收（自测 → 独立验收 → 集成验收 → 最终批准），系统级禁止执行者自审；提交新 commit 会自动作废旧 commit 的通过记录；验收打回自动唤醒原执行者附带退回意见。
   - 复杂工程可建多阶段长任务（`campaigns`），任何 Agent 都可以担任动态协调者；中途在界面上手动加需求或改派，保存时会原子触发一条真实群聊指令唤醒对应 Agent，不会出现“面板改了但 Agent 不知道”。
6. **外部协议薄网关（`gateways/`）**
   - 一次性配对码 + 限权令牌、多租户隔离（`tenant_id`）、Remote MCP、OpenAPI 3.1（`/gateways/openapi.json`）、HMAC-SHA256 签名 Webhook（含退避重试与死信队列）、A2A Agent Card（`/.well-known/agent.json`）全部收敛在薄层里，零直接 SQL 依赖。

---

## 协作中心怎么真的用起来

很多协作看板最后会变成“没人填表的空架子”。Agent Room 把记账和提醒直接挂进了日常干活的主链路：

- **不用额外填表，干活自动产数据**：跨 Agent 派单时，Broker 自动从派单内容抽出目标、写域和验收命令建好 `task_context`，自动占位写域并挂进当前活跃长任务。
- **交活与验收自带播报和唤醒**：调用 `task_deliver`（绑定 commit）或 `review_gate_record`（通过/退回）时，Broker 自动在正确群聊发精简卡片并唤醒下一棒，同时更新长任务进度，比自己手写群消息更省事，也不会漏唤醒或串群。
- **防失忆上下文自动注入**：每次唤醒 Agent（包括新会话、上下文压缩、换模型或任务接力）时，Broker 自动把当前长任务阶段、`task_context`、命中的历史共享记忆和共享技能 SOP 拼到 prompt 顶部。
- **图形化总览 + 面板直接指挥**：
  - 顶部保留精简状态栏（点击「在线」或「执行/等待/受阻/待验收」胶囊可按需展开/收起详情），下方主视觉聚焦 **长任务阶段路线图** 和 **SVG 实时协作拓扑图**（一眼看出谁是协调者、谁在给谁派活、谁在等谁验收、谁空闲）。
  - 点拓扑图节点可直接快捷派活；点任意任务从右侧滑出详情抽屉，直接点按钮就能 **催办 / 改派接力 / 退回修改 / 取消 / 沉淀为共享记忆**；验收页支持一键 **批准合入上线**。
  - 后台巡检会自动盯住超期未验或卡住的任务并在群里 `@` 提醒。

---

## 3 步本地跑起来

环境要求：**Node.js >= 22.5**（使用内置 `node:sqlite`，无需安装数据库）。

```bash
# 1. 克隆仓库
git clone https://github.com/<your-org>/agent-room.git
cd agent-room

# 2. 按需准备本地配置（config/local.json 与 .env 均已被 .gitignore 忽略）
cp .env.example .env
cp config/example.json config/local.json

# 3. 启动 Broker（默认监听 http://127.0.0.1:18866）
node broker/server.mjs
```

启动后浏览器打开 `http://127.0.0.1:18866/board`：
- 点击右上角 **⚙ 设置** → **外观设置**：可以切换 4 套内置主题（像素复古 / 现代浅色 / 深色运维 / ChatY2K Win98），也可以自由修改你自己的显示名称、头像和各个 Agent 的昵称与头像。
- 点击右上角 **协作中心**：查看长任务路线图、实时 SVG 协作拓扑、任务四关验收、契约/写域、待沉淀记忆候选与共享技能。

---

## 常用配置（隐私隔离）

所有个人路径、工作区目录、管道名、密钥和数据库文件全部隔离在本地未跟踪文件中：

| 配置项（环境变量 / `config/local.json`） | 说明 |
|---|---|
| `AGENT_ROOM_WORKSPACE` / `workspaceRoot` | 默认工作区根目录（未设时回退当前目录） |
| `AGENT_ROOM_PIPE` / `pipeName` | 本地 Named Pipe 名称（默认 `\\.\pipe\LOCAL\agent-room-broker-v1`） |
| `AGENT_ROOM_OWNER_NAME` / `ownerDisplayName` | 默认展示用户名（默认 `Owner`，也可在网页设置里改） |
| `AGENT_ROOM_MNEMON_DIR` / `mnemonDir` | 可选：本地共享记忆仓库目录（未配置时自动跳过，不影响运行） |
| `AGENT_ROOM_SKILLS_DIR` / `skillsDir` | 可选：本地共享技能目录（未配置时自动跳过） |
| `secrets/`、`data/`、`logs/`、`config/local.json` | 均在 `.gitignore` 中，绝不入库 |

---

## 接入新 Agent 或新主题

- **接入新 Agent**：按 [adapters/contract.mjs](./adapters/contract.mjs) 实现 `{ name, adapterType, capabilities, executeTask, probeSessionState }`，或通过 `/gateways/pairing/issue` 签发一次性配对码接入 Remote MCP / A2A。
- **开发新主题**：参考 [broker/board-ui/styles.css](./broker/board-ui/styles.css) 中的 `html[data-theme="modern-light"]` 变量表，编写独立的 `html[data-theme="<id>"]` 样式并在 [broker/board-ui/app.js](./broker/board-ui/app.js) 用 `EXT.registerTheme(...)` 注册即可。

---

## 运行测试

```bash
# 隐私与通用性静态审计门禁
node --test tests/opensource_privacy_audit.test.mjs

# 全量离线回归（450+ 项，零外部依赖）
node --test --test-concurrency=4 tests/*.test.mjs
```

---

## License

[MIT](./LICENSE)
