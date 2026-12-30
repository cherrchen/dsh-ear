# DSH Integration（adapter-dsh）

本文描述 `packages/adapter-dsh`（`@dsh-ear/adapter-dsh`）与 `packages/plugin` 组合根如何把 Runtime Core 的外部会话接入真实 DSH Host。设计决策见 [ADR-0004](../decisions/ADR-0004-dsh-integration-plugin-owned-external-agent.md)；上游 API 事实见 [DSH 集成 API 备忘](../reference/dsh-integration-api.md)；持久化记录策略见 [ADR-0007](../decisions/ADR-0007-event-projection-and-durable-records.md)。

**状态**：M3–M5 已实现。M3 通过真实 Host 验证（`pnpm test:host`）；M5 增加审批桥、`externalAgentRuntime` 会话投影与浏览器客户端 UI，并由 Playwright E2E（`pnpm test:e2e`）在真实 `web` profile + Chromium 上验证完整交互。

## 1. 定位与边界

- `adapter-dsh` 实现 DSH 公开 `Agent` 合同的 `ExternalAgent`，内部委托 core `RuntimeSessionHandle`；不运行模型循环。每次 Harness 提交写一对 `step/start` + `step/end`（0.3.0 起 inbox claim 在 `step/start` 结算——不写 step 的会话崩溃恢复后输入会被重复驱动）；`assistant/*`、`tool/*`、`request/*`、`model/*`（除虚拟路由的 `model/selection`）事件仍绝不写。
- `adapter-dsh` 只依赖 `@dsh-ear/contracts` 与 `@dsh-ear/core`（架构规则）；`@agentclientprotocol/sdk` 只在 `adapter-acp`。`packages/plugin` 是唯一组合根：`service.ts` 的 `apply` 创建 `createRuntimeService({ runtimes: [createAcpRuntime()] })`、`openBindingStore`，然后 `ctx.plugin(DshIntegrationService)` 与 `ctx.plugin(ExternalAgentRuntimeRemoteService)`。`cordis.patch.yml` 三行不变（compat 门禁 → service → client 锚点）；service 行 `config.agents[]` 声明外部 Agent 定义（默认空）。
- `DshIntegrationService`（service key `externalAgentDsh`）inject `agents` / `sessions` / `sessionData` / `sessionProjections` / `tools` / `systemPrompt` / `storageDomain` / `externalAgentRuntimeCompat`（0.3.0 起 `sessionData` 取代 `sessionPersistence` 成为数据接缝。`tools`/`systemPrompt` 不是功能依赖——0.3.0 源码核实本插件的事件集与生命周期没有任何代码路径触及它们——而是**在场门禁 + 顺序契约**：缺这两个注册表的 profile 不启动本服务（fail-closed）；启动顺序保证 eager 冷恢复的 `agent/created` 公告晚于两个注册表初始化，依赖它们的 per-agent 监听器不会漏掉恢复出的 agent；卸载顺序保证本服务先于它们卸载，其下游监听器在活会话拆除写入期间仍在场，与原生 `AgentLoop` 的 inject 对齐。可选的 `sessionPersistence` 后端不能 inject，改由一个声明该依赖的子插件把拆除钩子挂进正确顺序）；Remote namespace `externalAgentRuntime`（service `externalAgentRuntimeRemote`）inject compat + `externalAgentDsh`。

## 2. 创建事务（插件自有，ADR-0004 决策 2）

实现于 `lifecycle/transactions.ts`，全部使用包入口公开 API：

**create**（`createExternalSession`）：

1. `runtime.createSession({ agentId, cwd, sessionId: 'external-<uuid>', host: { kind: 'dsh', ref } })`——先建 runtime 会话，此时无 DSH 副作用；create 默认 eager attach，即 ACP 进程在此启动；
2. `sessionData.create(id, { cwd, agentPreset: EXTERNAL_SESSION_AGENT_PRESET })`（0.3.0 接缝，`@deepseek-ai/dsh-session-data`）——创建 Session 数据并（持久化后端在场时）取得写所有权；`agentPreset` 写入**刻意未注册的哨兵 id**（`dsh-ear`，见 §5）；
3. `sessions.prepare(data, { mode: 'create' })`；
4. `initialize`：构造 `ExternalAgent`（订阅 runtime 事件、建 agent 作用域与 inbox）→ `data.flush()`（构造期 seed 必须先落库——enter 之后持久化后端直接收 live 事件，再 flush 会写重）→ `sessions.enter` → `sessions.announce` → `agents.enter` → `agents.announce(agent, 'startup')` → `records.markBound(binding)`；
5. 默认启用原生委派时，集成服务在返回会话前写入首条 `access` 授权记录。写入失败即撤销工具授权，显式调用 `runtime.close()` 关闭绑定，再释放 Agent，避免下次启动重新注册失败的会话。
6. 其余创建步骤任一失败逆序回滚（agent dispose → scope dispose → `data.close()` → agent/session detach），并 `runtime.close()`（binding → `closed`）。

**resume**（`resumeExternalSession`，冷恢复路径）：

1. binding store 查 binding（无 → `NOT_FOUND`）；
2. `runtime.resumeSession(id, { attach: 'lazy' })`——校验 binding 并返回 detached 句柄，**不启动 Harness 进程**；
3. 无 `sessionPersistence` 后端即失败关闭（detach runtime）；`sessionData.open(id, { mode: 'write' })`——**读取持久日志、interrupted turn 崩溃修复与修复事件的落库全部由上游在这一步内完成**（插件不再自己调用 `interruptedTurnClosers`）→ `sessions.prepare(data, { mode: 'restore' })` → `data.flush()`；
4. 同一 `initialize`（source `'resume'`），announce 后 `restoreInterruptedClaims()` 恢复被崩溃修复关闭的未开 step 的 inbox claim。失败时 data close/runtime detach，binding 保持 `active` 供重试，未登记窗口由 veto 保护。

**dispose**（host 关闭 / 插件卸载）：`agent.dispose()`（停 driver → runtime `detach()`，**不断开 binding**）→ scope dispose → `data.close()`（drain 已路由进写句柄的事件）→ agents detach → sessions remove。原生会话因此在宿主重启后可由插件重新登记。服务级拆除经 `shutdownLiveAgents` 幂等汇合：服务自身卸载路径与依赖可选持久化后端的子插件共用同一 shutdown，保证持久化后端的 `session/event` 监听还在挂载时活会话已完成拆除写入。

## 3. ExternalAgent 与回合驱动

实现于 `agent/external-agent.ts`、`agent/inbox.ts`、`agent/outcomes.ts`、`agent/content.ts`、`agent/model.ts`。

- **DSH inbox 即队列**：`followup` / `send` → `inbox.splice('next-turn', …)` + wake；driver 每次至多认领一个 next-turn 消息，runtime 侧队列因此不超过在飞 submit。`steer` 要求 runtime 协商支持 steering，否则抛 `UNSUPPORTED`（绝不静默转排队）；`inject` 恒 `UNSUPPORTED`；`cancel(cause, { keepInbox })` → 按 keepInbox 清 inbox + `runtime.cancel({ clearQueue: !keepInbox })`；`whenIdle` = phase idle + 无 maintenance + inbox 空 + runtime 非 running/starting；`runMaintenance` 仅在空闲时执行宿主任务（本框架不内建维护动作）。
- **回合**：`turn/start { turn }` → `step/start { turn, step: 1 }` + `user/message`（真实被接纳输入，`surfaceOp: 'append'`）→ `runtime.submit(input, { mode: 'queue' })` → 等 runtime `turn.ended`（期间 next-step 消息按 steering 送入运行中 Turn）→ `step/end` + `turn/end { turn, reason }`。一次 Harness 提交即外部 Agent 的单 step 边界。提交期间与回执并发的取消会在回执到达后重试。reason 由 `turnEndReasonFor` 映射：completed→`completed`；cancelled→`aborted`+cancelCause；failed/refused/max-turn-requests→`error`；max-tokens→`max-tokens`；精确 runtime outcome 另存 `plugin:…/turn` 记录。
- **提交前重连**：工具配置完成后，驱动对已分离的句柄先调用 `attach(signal)`。同一个回合的取消信号也传给空白会话替换和配置恢复。连接就绪前，当前输入只由宿主持有。等待用户配置写入、重连或恢复配置期间收到停止请求，当前回合按 `aborted` 结束，不向 Harness 发送该条消息。用户主动发起的配置写入仍可完成，后续回合会等待写入结果。`keepInbox` 仅保留待处理的其他消息。提交前重新应用已选择的模型和推理强度，按 Harness 返回的配置核对结果。拒写、回读不一致或此前提供的配置项消失时，本轮以 `INVALID_STATE` 结束。始终没有模型配置项的固定模型 Harness 仍可使用。
- **恢复失败**：惰性恢复遇到 `NOT_FOUND` 或 `RESUME_UNAVAILABLE` 时，Runtime 进入 `failed`，尚未启动的输入没有对应的 `turn.ended`。驱动保存终态错误并唤醒等待者，即使错误早于提交回执到达，也会关闭已打开的 DSH 步骤和回合，保留原错误码。驱动以持久化的取消记录清空两个 inbox 队列，后续用户输入在入队前按原错误拒绝。瞬时连接错误仍允许重试。见[会话生命周期](./session-lifecycle.md)。
- **inbox 持久化**：`agent/inbox/spliced` 是 inbox 的持久载体；`inboxProjectionDefinition`（key `'inbox'`，stateVersion 1）经 `ctx.sessionProjections.register` 注册，原生队列 UI/编辑/移除直接作用于它。
- **模型选择**：`model.current()` 返回已记录的虚拟选择，未选择时为 `undefined`。同一 Harness 的配置写入与跨 Runtime 切换见 §10。
- **状态**：`status` 由 driver phase 驱动（`idle`/`running`），`agent/status` 照常经 `agentEvents` 派发。

## 4. 事件与插件记录

- 原生 Session 事件只写真值：`turn/start`、`step/start`、`user/message`、`step/end`、`turn/end`、`agent/inbox/spliced`。
- 外部输出经 `SessionRecordWriter`（`persistence/plugin-records.ts`——**唯一**调用 `appendPluginRecord` 的模块，ADR-0007 受限依赖）写为 `plugin:dsh-ear/<kind>` ignorable 记录，基础记录如下，导航与子会话记录见[事件投影](./event-projection.md)：
  - `output`：message/reasoning delta（同 merge key 合并，约 250 ms 或边界冲刷，记录带 `stream` id）、`tool.observed`、`plan.updated`；
  - `turn`：runtime `turn.ended` 的精确 outcome；
  - `permission`：permission.requested/resolved；
  - `session`：config.updated、commands.updated、session.info、usage.reported、extension（另有 `writeConfigOptions` 在 attach 时补写的 config 快照——eager attach 的 `config.updated` 事件早于记录订阅，到不了 writer）；
  - `status`：`session.state`（运行状态与 failure）；
  - `capabilities`：attach 协商结果，变化时写入；
  - `binding`：创建/恢复发布完成后写一次的所有权标记——fork 的继承前缀会原样携带它，是 veto 识别原生 fork 的唯一持久证据。
- `replay: true` 的 runtime 事件不记录（历史已在 DSH 日志中）。观察记录写入是 best-effort；委派授权、启动票据及投影所有权标记必须写入成功。普通观察记录追加失败时只记日志，不影响驱动；读者必须容忍缺失/未知记录。

## 5. 冷恢复与 fail-closed veto

- 插件 `start()` 对所有 `status: 'active' && host.kind === 'dsh'` 的 binding 执行 resume 事务（`Promise.allSettled`，单条失败仅 warn，该会话保持未登记、由 veto 保护）。
- `attach: 'lazy'` 保证首次提交前不启动 Harness 进程——真实 Host 已验证：重启后 fixture pidfile 不变，首次 prompt 才拉起进程并 `session/resume` 回**同一** `externalSessionId`（fixture 会话存储计数不变，无历史重放）。
- **veto**（`lifecycle/veto.ts`，serial `agent/created` 监听器）：agent 不是 `ExternalAgent` 且满足任一条件即抛错——(a) sessionId 在 binding store 中有 binding（任意状态）；(b) `header.parentSession` 有 binding，且不满足 [ADR-0015](../decisions/ADR-0015-native-subagent-delegation.md) 决策 5 的受信委派条件；(d) 会话自身日志带 `plugin:dsh-ear/child` 标记（[ADR-0016](../decisions/ADR-0016-harness-owned-child-sessions.md)）；(c) `header.isSeeded` 且继承前缀 `[0, inheritedEventCount)` 内含 `plugin:dsh-ear/` 记录。抛错使 `agents.announce` 失败、创建事务逆序回滚、已持久化日志仍可读（真实 Host 已验证两条路径）。
- **preset 哨兵（第二道 fail-closed 层，插件缺席时生效）**：每个 external session 的创建 header 写入 `agentPreset: 'dsh-ear'`（`EXTERNAL_SESSION_AGENT_PRESET`，adapter-dsh 导出）。原生 `dsh-api-session-controller` 的冷恢复路径 `resumeObserved` 在 `ctx.agents.resume` **之前**先 `composeAgent(presetForObservation(observation))` → `agentPresets.resolve(哨兵)` → `RemoteError('agent-preset/not-found')`——插件缺席（`plugin remove` / 兼容门禁拒绝）时，原生 prompt/follow/selectModel/rename/updateQueue/fork 等所有经 `resolve()` 的触发点都在原生 factory 介入前失败关闭。`dsh-headless` 的 `assertAdoptable` 对任何已记录 preset 一律拒绝收养，同样覆盖。前提：profile 挂载 `agent-preset-registry`（`web` profile 由 `dsh-web-app` 挂载，已核实）；不挂 registry 的 profile（acp/sdk/default）无 `composeAgent`，该层不生效。
- **preset 重绑封锁（哨兵防覆写）**：`agentPresets.select`/`recompose` 经 `bindScopeParent` 把 agent scope key 挂到 preset generation 下并追加 `agent-preset/selected`——会覆写哨兵。`ExternalAgent` 构造时把自身 scope key 预绑定到私有哨兵父级（`bindScopeParent` 对已绑定 key 抛错），使 select/recompose 在 bind 阶段失败、append 永不发生；`generationFor`/`composedPreset`/`serviceFor` 读到的组合与之前一致（无 preset）。真实 Host 已验证：对 blank external session 调 `agentPresets.select(agent,'minimal')` 被拒，projection 仍为哨兵、日志无 `agent-preset/selected`。
- **blank-reuse 残余（已知未覆盖）**：external session 与原生会话一样在创建/恢复时即 `attachSession` 进 workspace——这是 hero composer 工作所必需的（blank 会话只有 workspace 成员才能渲染可输入的 composer；延迟 attach 会让 blank external session 永远无法发出第一条 prompt，已实测否决该方案）。因此 blank 期间的 external session 是 `session/create` 的 blank-reuse 候选：workspace 作用域的 `session/create`（UI「新建会话」点击或刻意 API 调用）可经 `claim`/`reuseLive`/`reuseSetup` 用**请求方** preset 直走 `ctx.agents.resume`——该路径不读 header 哨兵、会追加 `agent-preset/selected` 覆写 projection。插件在场时 `agent/created` veto / preset scope 封锁兜底；其中 preset 封锁原先以裸 `dsh-scope` 错误抛到 `session/create`，会让 UI「新建会话」直接失败——现由 `installPresetSelectGuard` 把 external agent 的 `agentPresets.select` 拒绝翻译成会话控制器认识的 `agent-preset/locked`，控制器据此把该 blank 判为「不可复用」并新建原生会话（[troubleshooting](../troubleshooting/new-session-fails-scope-key-already-bound.md)）。插件缺席（或无 preset registry 的 profile）时此路径仍可接管——与 cwd-only 刻意调用同属残余，根治待上游提案 1（持久所有权标记）。
- **已知上游缺口（残余）**：插件未加载时 veto 不存在；哨兵覆盖所有 `resolve()`→`resumeObserved` 路径，但 `session/create` 的 `claim`/`reuseLive`/`reuseSetup`（workspace 作用域新建会话的 blank 复用 + cwd-only 刻意调用）用请求 preset 直接 `agents.resume`，不读 header 哨兵——blank external session 在插件缺席窗口内仍可被原生接管（见上条）。fork/subagent/agent-team 的 `ctx.agents.resume` 直调路径同样不经 `presetForObservation`——fork 已被 veto(c) 覆盖（插件在场），插件缺席时残余。根治方案见 [upstream-proposals.md](../reference/upstream-proposals.md) 提案 1（持久所有权标记）。

## 6. Remote API

`externalAgentRuntime` namespace（typert `@Remote`，`adapter-dsh/src/remote.ts`）的方法分两组：

- 会话面：`listAgents`、`probeAgent`、`createExternalSession({ agentId, cwd })`、`getBinding`、`listBindings`、`configOptions`、`setConfigOption`、`respondToPermission`、`closeSession`、`setNativeSubagents`、`cancelChildSession`；
- 原生注册表/模型路由面：`listRuntimes`、`detectKnownHarnesses`、`createRuntime`、`updateRuntime`、`deleteRuntime`、`setRuntimeEnabled`、`probeRuntime`、`discoverRuntimeModels`、`discoverDraftModels`、`promoteSession`、`acknowledgePromotion`。

所有方法签名统一为 `(request, signal)`——wire 契约由网关按参数名推导，`request`/`signal` 同时保证 `{request}` 载荷形状与真实取消通道。错误映射：`NOT_FOUND`→`external-agent/not-found`、`UNSUPPORTED`→`external-agent/unsupported`、`INVALID_INPUT`→`gateway/bad-request`、其余→`gateway/internal`。真实 `/api` wire 路径由 `tests/integration/dsh-host-api.spec.ts` 覆盖（HTTP RPC 打到 booted web host）。

## 7. 真实 Host 验证（G3 证据）

`pnpm test:host`（`vitest.host.config.ts`，opt-in；`pnpm test` 排除 `tests/integration/**`）：scratch `$DSH_HOME` + 真实 `dsh plugin --profile web add` + 进程内 `runProfile` 启动真实 `web` profile，`--patch` overlay 向 service 行注入 `agents[]`；Harness 为 adapter-acp stdio fixture agent（外加一个 `devin acp` 真实 Agent 用例）。已验证：native/external 共存、原生 `session.prompt`→external turn + 诚实事件 + 插件记录、原生 `session.cancel`→`aborted`、原生 `updateQueue` 移除排队输入、fork veto、重启懒恢复同会话、未登记 binding 的原生恢复被拒且日志可读、关闭无残留进程且 binding 仍 `active`、`devin acp` 真实 prompt completed。

## 8. M5：审批桥、会话投影与客户端 UI

### 8.1 权限请求 → 原生 ApprovalPanel

实现于 `agent/approvals.ts`（`ExternalAgentApprovals`），由 `external-agent.ts` 在 runtime `permission.requested`/`resolved` 时驱动：

- 每个 `permission.requested` 经 `ctx.get('approval').request({ agent, toolName, reason, signal })` 进入宿主审批瀑布——`dsh-user-approval` 在 web profile 中由 `dsh-base` 挂载，因此请求以原生 `approval/asked`/`decided` 审计对 + `approval/request` 事件到达浏览器，原生 ApprovalPanel 直接应答（`@deepseek-ai/dsh-user-approval` 是 adapter-dsh/plugin 的可选 peer，非 web profile 缺席时降级为 fail-closed）。
- 结果映射只选 harness 实际提供的 option：`allowed-once`→`allow-once`，`rejected`→`reject-once`；`ApprovalOutcome` 没有「总是允许」语义，`allow-always`/`reject-always` 永不选择；所需 kind 未提供、审批服务缺席、询问抛错或 turn 已关闭 → 应答 `cancelled`（fail closed，绝不自动允许）。
- 宿主审批策略（含 auto-approve/`never`）现在治理经客户端路由的 harness 权限请求；它不约束 harness 自身工具权限超出其实际询问的范围。
- 挂起的 ask 在所属 turn 结束、会话失败/关闭、dispose 时 abort；harness 自行 `permission.resolved` 时撤回 ask 并抑制迟到应答。

### 8.2 `externalAgentRuntime` 会话投影

`projection/external-runtime.ts` 注册 `key: 'externalAgentRuntime'` 的 `ProjectionDefinition`（`wire.view`，`stateVersion: 2`），与 inbox 投影一并在 `service.ts` 注册。它是纯 fold：把本插件的 `plugin:` 记录（含 `promotion` 与 `handoff` 导航标记）+ 原生 `approval/asked|decided` 审计对折叠成客户端可见的 `ExternalAgentRuntimeProjection`（`isExternal`、`agentDefinitionId`、`bindingStatus`、`runtimeState`、`runtimeFailure`、`capabilities`、`configOptions`、`commands`、`pendingPermissions`、`pendingApprovals`、`lastTurnOutcome`、`title`、`usage`、`promotedSessionId`、`handoffSessionId`、`handoffError`）。`output` 记录与无关事件原样返回同一 state 引用——token 流零投影成本。客户端在 `packages/plugin/src/client/projection.ts` 做同 key 的 `SessionProjectionMap` 合并（结构镜像，浏览器包不引用 `@dsh-ear/*`）。字段级映射见 [event-projection.md §4](./event-projection.md)。

### 8.3 浏览器客户端（`packages/plugin/src/client`）

全部走公开接缝，无私有 API、无虚构原生事件：

- **会话节点**：`nodes.ts` 的 `ConversationNodeDefinition`（message/reasoning/tool/plan/turn-notice/status/session-message）经 `ctx.uiConversation.events.register` 注册，`ChatNodeDataMap` 合并声明六个 `external-*` kind，经 `conversation.chat.node` keyed slot 由 `views.tsx` 渲染。折叠逻辑在 `records.ts`（纯函数，无 React/cordis），历史回放与 live 同路径，重连走原生事件窗口。
- **槽位 UI**：`settings.section`「外部 Harness」设置页（预设注册、获取模型/推理等级、高级环境设置）；`conversation.session.header.actions` 的徽标（Harness 显示名 + 运行状态点 + 配置齿轮）；`conversation.input.left` 的 Harness 模式 chip（mode category config option，首个 left 条目；存在时经结构相关 CSS 隐藏原生 permission/plan chips）；`conversation.input.dock` 仍注册但正常渲染 `null`，只承载 `promotedSessionId` / `handoffSessionId` 导航与 `handoffError` / `promotionError` 的一行错误。Phase B 已移除独立的「New external session」入口。
- **配置权威**：配置项完全来自投影 `configOptions`（harness 自报的 model/mode/effort 分组）。model/effort 走原生模型 picker；mode 走 composer chip；完整分组弹窗由 header 齿轮打开，枚举值用原生 `Button` + `Menu` 呈现。写入经 Remote `setConfigOption` 和 ExternalAgent 交给 Runtime。`config.updated` 记录折叠回投影后界面自动刷新。
- **blank-header 事实（已实测）**：`conversation.session.header.actions` 位于 `ConversationSessionHeader` 的 `{!hideChrome}` 分支内，`blank` 会话（首个 `turn/start` 前）隐藏全部 header chrome——徽标与齿轮在首轮前不可达。mode chip 已在 composer 可用；完整配置弹窗等首个 turn 后由 header 齿轮打开，E2E 以 `[data-external-mode-select]` 为创建后就绪信号。
- **模型选择器**：原生 picker 中虚拟模型的模型与推理等级（来自 Harness 发现或 `agents[]` 声明）可选；同 Harness 切换映射到 Harness 的 `model`/`thought_level` config option，跨 Harness 或普通模型的选择由 Host 承接新会话并写入 `plugin:dsh-ear/handoff`（客户端 dock 导航，不归档当前会话），不再返回 `session/model-unavailable`；空白原生会话选择虚拟模型仍走 promotion。外部 Runtime 的配置权威不被覆盖。
- **Remote 客户端**：`rpc.ts` 直接 `connection.rpc.call('/api','externalAgentRuntime/<m>',{args:{request}})`，无 zod codegen；错误包装为 `ExternalAgentRpcError`（携带宿主 `RemoteError` code/details）。

### 8.4 M5 验证证据

- `/api` wire：`tests/integration/dsh-host-api.spec.ts`（真实 HTTP RPC：listAgents、createExternalSession、getBinding、config get/set、closeSession 等 10 例）。
- 审批映射单测：`adapter-dsh/test/unit/approvals.spec.ts`（14 例：全 option-kind 组合、abort、fail-closed）。
- 投影 fold 单测：`adapter-dsh/test/unit/external-runtime-projection.spec.ts`（33 例：各记录 kind、引用稳定性、wire schema）。
- 客户端 fold/节点单测：`packages/plugin/test/client-{records,nodes,rpc,surface-utils,views,surfaces}.spec.ts(x)`。
- Browser E2E：`pnpm test:e2e`（opt-in，`playwright.config.ts`）→ `tests/e2e/external-session.spec.ts` 8 场景全绿：富回合渲染原生样式节点类、composer 模式 chip 与状态点徽标、配置弹窗往返、reload 重放一致节点、原生 ApprovalPanel 应答 allow_once/reject_once、stop 取消慢回合、原生会话共存、host 重启后重开续聊；`tests/e2e/external-harness-settings.spec.ts` 覆盖设置页：只读配置行、注册自定义命令 Harness、高级设置折叠、获取 150 个模型的目录、保存后编辑回读、绑定会话后删除 Harness。截图/trace 在 `artifacts/e2e/<date>/`（gitignored）。

### 8.5 子 Agent 的两个方向

原生和外部父会话共用 DSH spawn。原生子模型由宿主执行，显式选择虚拟模型时由 `native/subagent-runtime.ts` 在同一个 DSH 子会话下执行文本任务。该路径不做主会话跳转。

每次提交前，通过 `workingDirectory.ensure(child, signal)` 读取 DSH 为子任务解析的实际工作目录。子会话头中的 `cwd` 可能继承自父会话，不能作为回退值。目录不可用或等待期间子会话已释放时拒绝启动。工作目录或 provider 改变时关闭旧句柄，使用新配置创建独立会话。

取消请求可以先于 Harness 确认返回。复用句柄前先等 Runtime 空闲，再配置模型并提交。每次提交分配独立的 `inputId`，通过 `turn.started` 或提交回执确定 `turnId`，仅接收本轮文本和结束事件。

虚拟子会话按最近一次 `step/start` 后的消息 ID 选取当前步骤输入，按顺序转交父会话的委派消息（`agent-message`）和用户追问（`user`）。运行时上下文、技能目录和时间提醒也使用 `user` 角色，因此必须根据消息来源区分。启动或配置模型时取消会立即停止等待，迟到的句柄会单独关闭，不影响后续重试。协议层行为见 [ACP 适配器](./acp-adapter.md#4-会话session)。

设计与取舍见 [ADR-0015](../decisions/ADR-0015-native-subagent-delegation.md) 与 [ADR-0016](../decisions/ADR-0016-harness-owned-child-sessions.md)。

```text
委派（DSH 执行）
Harness ─MCP─▶ tool-bridge ─▶ core 授权 ─▶ NativeSubagentDelegation
        ─▶ 账本 requested ─▶ ctx.subagents.startActivation ─▶ veto 放行 ─▶ 原生子 Agent
结果：activation.result ─▶ 账本 settled ─▶ dsh_subagent_status ─▶ Harness

投影（Harness 执行）
Harness ─ACP 标准公告或已识别的委派工具─▶ adapter-acp ─▶ child-session.* 事件 ─▶ core
        ─▶ HarnessChildrenProjector ─▶ 只读投影会话 + subagent/catalog ─▶ 原生子 Agent 页面
取消：停止按钮 ─▶ Remote cancelChildSession ─▶ session/cancel（仅当已通告）
```

| 代码                            | 职责                                      |
| ------------------------------- | ----------------------------------------- |
| `subagents/delegation.ts`       | 三个工具、授权、模型与 preset 解析、取消  |
| `subagents/ledger.ts`           | 从会话记录重建的委派账本；veto 的放行依据 |
| `subagents/harness-children.ts` | 投影会话的创建、记录、断连与释放          |

创建时通过 [`prepareEvents`](./session-lifecycle.md#6-事件) 提前订阅。DSH 适配器按到达顺序暂存 `child-session.*` 与 `session.state`，父会话发布完成后同步交给投影器并切换到实时订阅。冷恢复从取得惰性句柄起暂存，等子会话崩溃修复结束再交接。每次发布最多暂存 1,024 条，超限会使本次发布失败并回滚，避免仅导入部分事件。

**首条消息前启用委派**是 [ADR-0015 决策 3](../decisions/ADR-0015-native-subagent-delegation.md) 的补充。部分 Harness 无法加载空会话，因此 `setNativeSubagents` 在 Agent 空闲维护期间检查回合记录。空白会话点击开关只写入委派选择，维护结束不唤醒驱动，避免误报 `running` 使 Hero 退出。首条有效输入进入 `step/start` 后、提交给 Harness 前才执行待处理的工具配置。

如果创建时已启用委派，关闭开关会立即撤权，同时保留刷新连接的要求。同一会话的开关请求按到达顺序执行，后一项会等待前一项完成再读取账本。首条消息前反复切换时，以最终选择决定是否挂载委派工具。即使授权已撤销，仍须在条件允许时刷新带有旧工具和提示词的连接。

只有 DSH 还没有回合且 Runtime 的 `snapshot().canRefreshBlankSession` 为真时才允许替换原生会话。若 Harness 在 `session/new` 返回前已经公告子会话，父会话保留原生 ID，按绑定的恢复策略重连。无法恢复时，关闭开关只撤权并保留连接，重新启用会返回 `UNSUPPORTED`。

`refreshBlankSession` 用独立连接执行 `session/new`，恢复并核对当前配置，按修订号更新持久绑定，再释放旧连接。替换过程中收到的子会话公告遵循[会话事件交接规则](./session-lifecycle.md#6-事件)。DSH 会话 ID 不变。准备失败时保留原连接并撤销授权，本轮报错且不自动重发，下一次提交可重试。已有回合的会话仍须成功完成至少一轮并支持恢复才能启用委派，不能用新会话覆盖历史。

父会话仅断开传输时保留委派账本。最终释放时，先清理原生子任务并停止 Agent，再撤销剩余授权、等待已排队的账本写入并释放内存。迟到的任务结果不能重建已释放的账本。

## 9. 已知限制

- 插件未加载窗口的残余路径（§5：哨兵已覆盖 `resolve()` 系触发点；`session/create` claim/blank-reuse 与无 registry profile 为已知残余，见 upstream-proposals 提案 1）。
- External Session 的原生 fork 不支持（veto 拒绝，AD-08）。
- 冷会话上的原生 `session.cancel` 返回 `session/not-found`（上游 cancel 不做冷恢复）；插件侧如需冷取消语义需另行设计。
- External Session 的 `header.agentPreset` 为**刻意未注册的哨兵**（`EXTERNAL_SESSION_AGENT_PRESET`）：原生 preset 选择器/标签会把它当未知 preset 原样展示（`presetForSession` 只读 projection、不校验注册表），对 blank external session 的 preset 挑选会被 scope 封锁拒绝（错误文案为底层 `dsh-scope` 原文，观感粗糙但语义正确）；哨兵只对哨兵引入之后创建的会话生效，旧会话仍只有 veto 一层。
- blank external session 在插件缺席窗口内是 workspace blank-reuse 候选（§5）：UI「新建会话」点击或 cwd-only `session/create` 可经 `claim`/`reuseSetup` 原生接管——需要上游持久所有权标记（提案 1）才能根治；blank 期本就短暂（首次 prompt 后即非 blank）。插件在场时，存活的外部 Agent 通过 `agent-preset/locked` 拒绝复用。冷复用会绕过 preset 选择，因此 `installBlankReuseGuard` 在 `sessionController.create` 入口检查可选的 `sessionId`。若它指向已关闭的 DSH 外部绑定，移除该复用提示，保留工作区、目录和 preset，由 DSH 分配新 ID。旧绑定、显式恢复路径和 `agent/created` 所有权检查均保持不变。
- `model.select` 对 external session 只在**同一 Runtime 且 harness 提供对应 model/thought_level config 选项**时原地写入；跨 Runtime / 原生模型选择不再返回 `UNSUPPORTED`，而是由集成服务承接新会话（普通模型 → 同工作区原生会话；其他 Harness → 该 Harness 外部会话）并记录 handoff（见 [ADR-0011](../decisions/ADR-0011-cross-boundary-model-handoff.md)）。
- 原生→外部切换只允许 blank 会话提升：非 blank 原生会话上选择虚拟模型会被回退（fail closed），同一原生会话不会原地变成外部会话；blank 会话的提升会创建并导航到新的外部会话，仅在草稿安全承接后归档原 blank 壳。外部→普通模型/其他 Harness 的选择则由 handoff 承接新会话，当前外部会话保留在历史。
- 虚拟模型提升依赖原生会话仍为 blank 且 Runtime 已通过「获取模型」发现（GUI 注册表）或 `agents[]` 声明 `models`；未发现的 harness 需先在设置页「获取模型」才能出现在 picker。
- 停用/删除 Runtime 只影响后续路由与（删除时）重启后的恢复：已存在的外部会话在本次 Host 运行期间仍可继续（`model.current()` 保留持久选择），但其虚拟 provider 不再出现在 picker；删除后重启，这些会话因缺少启动定义而无法恢复（历史保留）。图片能力查询等需要 provider 在册的路径会失败直到重新启用或重新注册。
- 提升标记（`plugin:dsh-ear/promotion`）是浏览器导航信号；写入失败时记录异常、关闭未提交目标并回退选项。DSH 的 `appendPluginRecord` 调用 Session 私有成员，同版本模块的不同实例也不能混用。组合根通过 `pluginPackages.resolution` 的 installation 映射解析 Session Store 公开入口，按 Session 原型选用所属模块的写入函数。无映射时仍用静态 peer。写入失败不重试，避免重复提交。
- 原生 Agent 回归在真实 Host 中只验证到创建/列表/状态（无模型凭据时不能发真实 prompt）。
- 审批桥只应答 `allow-once`/`reject-once` 对应的 option：原生 `ApprovalOutcome` 无「总是」语义，harness 若只提供 `allow-always` 类选项会得到 `cancelled`；审批服务缺席（非 web profile）同样 fail closed。
- 会话头部徽标在 blank 会话期被原生 chrome 规则隐藏（§8.3），完整配置弹窗因此首轮前不可达；mode chip 与原生模型 picker 仍可调整各自类别——这是上游布局事实，非插件缺陷。
- **启动时 eager 重注册**：插件启动会对每条 `status: 'active'` 且 `host.kind === 'dsh'` 的 binding 执行恢复事务——打开 session 持久化写句柄并读取每份日志、`sessions.prepare`/`enter`/`announce`、`agents.enter`/`announce`；但 runtime 侧保持 `attach: 'lazy'`，**不启动 Harness 进程**。这与原生「无 eager resume」策略不同：binding 数量大时启动开销与持久化读取量随会话数线性增长，是已知的规模化限制；单条失败被隔离并记 warn，该会话保持未注册、由 veto 保护。
- **重注册窗口内的 `session/writer-held`**：恢复事务从 `persistence.open`（取得写句柄与会话写入权）到 `agents.announce`（agent 对 `ctx.agents.get` 可见）之间存在一个窗口；此窗口内到达的 `session/prompt` 找不到 live agent，原生 resolver 会尝试自己 resume 并以 `SessionAlreadyOwnedError` 失败为 `session/writer-held`（上游 `resumes` 去重只覆盖它自己的恢复路径，不覆盖插件持有的写句柄）。窗口随 announce 完成即关闭，客户端重试即可；`dsh-host-crash.spec.ts` 的 SIGKILL→respawn→prompt 场景实测命中并以重试通过。

## 10. 原生会话接入（Phase B，ADR-0009）

Phase B 让用户完全走原生入口创建外部会话：原生「新建聊天」→ 原生模型选择器选择 `<runtime>/<model>` → EAR 调度完整外部 Harness。实现位于 `adapter-dsh/src/native/`（注册表、虚拟模型适配器、原生集成服务）与 `plugin/src/service.ts`（组合根）/ `plugin/src/client/`（设置页、提升/承接导航）。

### 10.1 虚拟模型路由

- 每个启用且声明了模型的 Runtime（`agents[]` 配置或 GUI 注册表）都注册为一个虚拟 LLM provider（provider id = agent definition id）。`VirtualModelAdapter` 的 `listModels`/`resolveModel` 只报告声明/发现结果，`stream()` 默认拒绝推理，只有 [ADR-0017](../decisions/ADR-0017-subagent-routing.md) 限定的 DSH 子会话可调用外部 Runtime。
- 首次注册虚拟路由时才动态加载可选依赖 `@deepseek-ai/dsh-llm`，加载错误保留原始诊断。没有虚拟路由的组合无需加载适配器基类。兼容性检查按运行时实际解析到的副本核对版本，见 [ADR-0001](../decisions/ADR-0001-dsh-compat-contract.md)。
- 虚拟子会话复用句柄时，先等待前一轮结束，必要时重新附着，再按模型、推理等级的顺序写入配置。父子会话共用配置回读校验。曾经提供的选项消失或写入后值不符时，本次任务失败，任务文本不会提交给 Harness。
- 原生 `modelCatalog` 因此把 `<runtime>/<model>` 作为普通 provider 组展示；选择它先写原生 `model/selection`，随后由提升逻辑接管。
- 推理等级来自 Harness 的 ACP `thought_level`：发现结果随 GUI 注册表持久化（或由 `agents[]` 的 `reasoning` 声明），`resolveModel` 以 `LlmResolvedModelInfo.reasoning` 暴露给原生 catalog，picker 的 Effort 行与 `resolveCallConfig` 校验共用同一份列表；Harness 未报告时（如 OpenCode 1.18.32）Effort 行隐藏。
- 证据（B0 P1/P4）：虚拟 provider 进入 catalog；`selectModel` 在 blank 原生会话成功；`agent/pre-step` 能看到虚拟选择；`stream()` 失败使原生回合以 error 结束。

### 10.2 会话提升（promotion）

- `ExternalAgentNativeService` 监听 `session/event` 的 `model/selection`：provider 属于当前虚拟路由 + 目标会话是 **blank 原生会话**时，在相同 cwd 创建 ExternalAgent 会话（复用 §2 事务），并在新会话写同一条 `model/selection`（原生 picker 显示所选模型）。
- 原生会话写一条 `plugin:dsh-ear/promotion` 记录；投影 `externalAgentRuntime.promotedSessionId` 驱动浏览器 dock 打开目标绑定、承接草稿并调用 `uiWorkspace.openSession`。只在原草稿为空或已安全转移时归档原生壳。
- DSH 0.3 的 `followup` 和 `steer` 都经过 Agent 实例的 `send`。EAR 在创建目标之前临时包装该原生实例的公开方法，拒绝会唤醒原生回合的请求，保留非唤醒注入。此时尚未写入 inbox，若等到 `agent/pre-step` 则首轮已开始。客户端导航后以源和目标 ID 调用 `acknowledgePromotion`，宿主匹配后恢复原方法。提交标记本身不回退模型，也不解锁。是否已结算以最近的成功标记及其后的真实模型选择为准。再次提升期间改回真实模型会立即解除本次发送保护，上一轮的确认无法解锁新一轮。失败回滚、改选普通模型、会话销毁和服务卸载也会解除保护。该行为依赖宿主的调用路径，由真实宿主回归覆盖。
- 默认模型保护：控制器尝试后台保存选择；`agentDefaultModel.saveSelection` 的守卫跳过虚拟路由，真实选择原样委托。blank 源会话在视图离开并确认目标后才结算，详见 [ADR-0014](../decisions/ADR-0014-model-selection-settlement.md)。
- 非 blank 原生会话（原生→外部切换）一律 fail closed：不提升、回退选择、显示原因、记 warn。外部→普通模型/其他 Harness 的选择不再是 fail closed：集成服务承接新会话（handoff 记录 + 客户端导航），虚拟目标不写部署默认。B0 P2 证实 live external session 不能被原生 `session.create` 接管；B0 P5 证实默认模型恢复可持久。

### 10.3 ExternalAgent 模型面（修订 ADR-0004 决策 5）

- 创建事务把虚拟选择写入新会话；恢复事务从持久日志读最后一条 `model/selection`，并从历次 `plugin:dsh-ear/session` 的 `config.updated` 快照恢复曾经提供的模型和推理等级配置项。`model.current()` 返回它（供 picker 展示/图片能力判定），不再恒为 `undefined`。
- 齿轮与原生选择器共用配置写入队列。齿轮更改模型或推理等级时，按 Harness 确认的值写入 `model/selection`。重连返回的默认配置和其他选项的修改不改写选择。
- `model.select()` 对同 Runtime 且 harness `configOptions` 的 model 选项确实提供的值：追加 `model/selection` + 异步写 `model`（再写 `thought_level`），失败回退持久选择；Harness 尚未 attach、通告不到配置选项时选择先记账，在下一次 submit 前补写。跨 Runtime / 原生模型 → 交给集成服务承接新会话；无 handoff hook 的合成组合仍返回 `UNSUPPORTED`。外部 Harness 仍运行其完整原生流程。虚拟 provider 的子会话例外见 §10.1。

### 10.4 GUI Runtime 注册表

- 持久化在独立 storage domain `dsh_ear_native`（version 1，表 `runtimes`）；与 `agents[]` 合并为 `AgentDefinitionSource`，配置项只读、GUI 条目可编辑/删除/启停。
- Remote 只暴露环境变量**键名**；编辑省略 `env` 保留 Host 侧值（浏览器无法回读秘密）。`provider id` 不得与真实 LLM provider 冲突；删除不再被活动绑定拒绝——注册表删除只移除启动定义与虚拟 provider 路由，绑定与历史原样保留（[ADR-0012](../decisions/ADR-0012-deleting-harness-not-blocked-by-sessions.md)）。
- 环境变量策略（[ADR-0010](../decisions/ADR-0010-harness-environment-inheritance.md)）：Runtime 视图与配置页暴露 `envPolicy`（默认 `minimal`）与 `passEnv` 名称；旧记录解码为 `minimal`；`inherit` 只能显式声明。
- 连接检测：runtime `probe`；模型发现：一次性 ACP 探针会话读取 `model` 与 `thought_level` config options。无 `model` option 的 harness 只能经 `agents[]` 显式声明模型；无 `thought_level` 时原生 Effort 行隐藏。
- Settings「Harnesses / 外部 Harness」页（`settings.section` slot）提供全部生命周期操作：页头使用 DSH 原生 `Button` + 图标的「刷新 / 添加」，行启用使用原生 `Switch`；注册/编辑表单使用与 DSH 设置页 token 对齐的输入控件。注册表单的下拉框由 Host 的 PATH 检测（`detectKnownHarnesses`，仅检查可执行文件存在、不执行 Harness）填充已知 Harness 候选。`Remote` 方法见 §6。

### 10.5 入口收敛与兼容

- 移除「New external session」GUI 入口（hero/sidebar）；`createExternalSession` Remote 保留兼容/自动化。
- 既有 EAR 会话（无 `model/selection`）保持兼容：`model.current()` 为 `undefined`，历史、绑定、续聊无需迁移；跨边界选择同样按 ADR-0011 走 handoff。
- 验收：`tests/integration/dsh-host-native-model.spec.ts`（真实 Host）覆盖 catalog、提升、默认保护、原生 prompt/stop、同 Runtime 换模型、跨边界承接、重启续聊、旧 Remote 路径；`tests/integration/dsh-host-native-seams.probe.spec.ts` 保存 B0 探针证据。
