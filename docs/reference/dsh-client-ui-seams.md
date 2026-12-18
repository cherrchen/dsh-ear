<div align="center">

# DSH 客户端 UI 接缝（M5 调研）

中文

</div>

本文是 M5（Native UI & Event Projection + Browser E2E）的只读调研记录：回答「外部 Agent 会话在原生 Web 客户端里如何呈现」所需的全部上游事实。**不实现任何 UI**；结论与推荐设计供 M5 决策。

**证据等级**：全部事实为**静态源码**——在 `0.2.2-rc.5` 发布包的 `src/`（随包发布）中读取。标注「待验证」的条目指机制静态成立但尚未经真实浏览器/真实 host 验证。

**引用约定**：`包名@0.2.2-rc.5:路径:行号`。包名省略 `@deepseek-ai/` 前缀；cordis 为 `cordis@4.1.0`。生产代码只能经包入口导入，本文路径仅用于定位事实。

**包来源**：`dsh-session`、`dsh-api-session-controller`、`dsh-api-gateway`、`dsh-api-remotes`、`dsh-client-ui-*`、`dsh-client-connection`、`dsh-typert-protocol`、`dsh-session-projection`、`dsh-user-approval`、`dsh-agent`、`dsh-host-webserver`、`dsh-web-app`、`dsh-base` 均解析自 `node_modules/.pnpm/@deepseek-ai+<pkg>@0.2.2-rc.5_*/node_modules/@deepseek-ai/<pkg>/`。

---

## 1. 会话时间线：事件到 UI 的完整管线

### 1.1 Host 侧：日志、历史与实时事件

- 会话日志是唯一事实源：`Session.append` 写入 `SessionEvent`，`plugin:<owner>/<kind>` 记录由 `appendPluginRecord(session, type, data)` 写入（`dsh-session@0.2.2-rc.5:src/index.ts:498`），读取用 `pluginRecordOf(event)`（同文件 `:511`）。记录被标记 `ignorable:true`，**永不进入 model-visible surface**（`surface.ts:50-56` 的 `SURFACE_EVENT_TYPES` 只含 `system|developer|user|assistant/message` 与 `tool/result`；`isSurfaceEligibleType`/`isSurfaceEvent`/`isAppendSurfaceEvent` 在 `surface.ts:63/72/89`），fork 与 resume 原样携带（`index.ts:473-497` docstring）。
- 历史分页：`paginate()`（`dsh-api-session-controller@0.2.2-rc.5:src/history.ts:132-163`）只用 `MESSAGE_TYPES`（`:27`，`user/message`+`assistant/message`）决定**切点**（向前数够 `maxMessages` 条 surface append 事件），但返回 `events.slice(cut, end)`——**区间内所有事件类型原样下发**，包括 `plugin:*` 记录、`turn/*`、`approval/*`、`inbox/*` 等。
- 实时订阅：`HistoryController.observeEvent`（`src/history/controller.ts:57`）由 `EventListener` 驱动，监听 cordis `session/event` 与 `session/created`（`src/history/listener.ts:37-50`）。每个已提交事件都进入观察流，无类型过滤。
- `HistoryController.events`（历史读，`:38`）与 `projections`（投影读，`:69`）是同一 controller 的两个面。

### 1.2 Wire 与客户端事件源

- 客户端事件契约（`dsh-api-session-controller@0.2.2-rc.5:src/client/contract/events.ts`）：
  - `SessionEventLike = SessionEvent | AssistantLiveChunkEvent`（`:20`）；`AssistantLiveChunkEvent` 是客户端瞬态类型（`'assistant/live-chunk'`，`:7`），不落日志。
  - `SessionEventLikeEntry = {type:'event'} | {type:'transient'}`（`:23-25`）；窗口变更只有 `replace | prepend | append`（`:99-101`）。
  - `SessionEventWindow {entries, hasMore, revision, change}`（`:109-117`）+ `MutableSessionEventSource`（`:120`，`replace/prepend/append/settleAssistant`）。
- Wire 校验 `assertSessionWireEvent` 显式允许 `ignorable` 字段（`src/client/session-wire-event.ts:26,39`）——`plugin:*` 记录**可以合法地到达浏览器**。
- 客户端装配（`src/client/index.ts:103-148`）：`apply()` 注入 `remote.commands`/`remote.session`/`remote.subagents`，`ctx.remote.$on('api-session/*')` 处理会话增删/状态/活动/错误，另有一条 reconnecting 控制流驱动事件窗口与投影。

### 1.3 会话装配引擎（UiConversation）

- `ctx.uiConversation`（`dsh-client-ui-conversation@0.2.2-rc.5:src/client/index.ts:110-113` declare module；`apply.ts:164` 构造 `UiConversation`）是「目标中立」的会话装配层：事件 → `ConversationNodeDefinition` 状态机 → `ConversationViewNode` → 各 view builder（`contract/conversation.ts`）。
- `ConversationNodeDefinition<State>`（`contract/conversation.ts:213-273`）：`kind` + `target`（如 `'chat'`）+ `match(event)`（可为按事件类型分派的 record，`:276-279`）+ `start/update/buildViewNode`。引擎负责 Context 键、严格回溯 `ConversationContextReader`、Location（Turn/Step）数据发布与 `buildViewNode` 物化。
- 原生节点注册清单（`dsh-client-ui-chat@0.2.2-rc.5:src/client/conversation-nodes/register.ts:22-37`）：inbox、message、request-prompt、assistant、turn-process、tool、command、compaction、retry、turn-error、turn-max-tokens、turn-tail、**unknownFallback**、chat view、process groups。
- **unknownFallback 的边界**：兜底定义只匹配 `isAppendSurfaceEvent`（即 `surfaceOp:'append'` 的 surface 事件）。`plugin:*` 记录不是 surface 事件 → **不会被兜底接住，也不会被任何原生定义接住——默认在 chat 视图中不可见**，但它们确实在事件窗口里，任何自定义 `match` 都能看到。

### 1.4 Chat 视图与 keyed 节点渲染

- Chat 节点类型表 `ChatNodeDataMap` 是**可合并扩展**的空接口（`dsh-client-ui-chat@0.2.2-rc.5:src/client/contract/chat-nodes.ts:24`）；`ChatNodeKind = keyof ChatNodeDataMap`（`:28`）。
- 最终节点经 `conversation.chat.node` **keyed slot** 渲染：`ChatNodeSeat` 调 `renderSlot('conversation.chat.node', routedOwner, {entryKey: routedNode.kind, node})`（`src/client/chat/ChatNodeSeat.tsx:166`）；slot 定义 `kind:'keyed', scope:'session'`，keyProps 按 `ChatNodeKind` 分发（`src/client/contract/slots.ts:448-455`）。「某 kind 无占用者则不渲染该行」。
- **官方先例（整条链路的模板）**：`dsh-client-ui-goal` 把 `/goal` 命令输入投为聊天节点——
  1. `goalCommandInputDefinition: ConversationNodeDefinition`（`dsh-client-ui-goal@0.2.2-rc.5:src/client/goal-command-input.ts:38-75`）：`match` 认 `command/run` 且 `name==='goal'` → `start` 收集 → `buildViewNode` 返回 `{kind:'command-input', target:'chat', data}`；
  2. `declare module '@deepseek-ai/dsh-client-ui-chat/client' { interface ChatNodeDataMap { 'command-input': GoalCommandInputData } }`（同文件 `:21-25`）；
  3. `ctx.uiConversation.events.register(goalCommandInputDefinition)`（`src/client/index.ts:71`）；
  4. `ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({name:'conversation.chat.node', key:'command-input', locale:NS}, GoalCommandInputView))`（`index.ts:81-84`）。

### 1.5 plugin record 的流向结论（关键事实）

| 环节           | plugin record 是否通过  | 证据                                                                         |
| -------------- | ----------------------- | ---------------------------------------------------------------------------- |
| 会话日志持久化 | ✅                      | `appendPluginRecord`（`dsh-session:src/index.ts:498`）                       |
| 历史分页下发   | ✅ 区间内全量           | `paginate` 只按 MESSAGE_TYPES 定切点，`slice` 不过滤（`history.ts:132-163`） |
| 实时窗口推送   | ✅ 无类型过滤           | `observeEvent`/`EventListener`（`controller.ts:57`、`listener.ts:37-50`）    |
| Wire 校验      | ✅ 允许 `ignorable`     | `session-wire-event.ts:26,39`                                                |
| 客户端事件窗口 | ✅ 作为 `'event'` entry | `events.ts:23-28`                                                            |
| 原生 chat 节点 | ❌ 默认不渲染           | 非 surface 事件，fallback 不匹配（§1.3）                                     |
| 自定义节点定义 | ✅ 可匹配               | `match` 收到原始 `SessionEventLike`（§2.1）                                  |

**结论**：plugin record 完整到达浏览器（实时+历史+重连重建），只是没有原生渲染器。要在时间线展示，必须注册自己的 `ConversationNodeDefinition`（注入 chat 流）或自建 `conversation.view` 页签——不存在「服务端丢弃」的阻塞点。

---

## 2. 客户端扩展接缝清单

### 2.1 ConversationNodeDefinition —— 时间线内自定义节点（推荐主路径）

- 注册点：`ctx.uiConversation.events.register(definition)`（`UiConversation` 装配层；goal 先例 `index.ts:71`）。`ConversationEventRegistry`/`ConversationDefinitionRegistry`/`ConversationViewRegistry`/`ConversationLocationIndex` 均从 `dsh-client-ui-conversation` 包入口导出（`src/client/index.ts:73-81`）。
- `match` 可接收 `SessionEventLike`（含瞬态 live-chunk），对 `plugin:*` 事件按 `event.type` 前缀分派即可；record 的 `data` 是 JSON，类型上 `SessionEventMap` 不含 plugin 类型——运行时无碍，TS 侧需一个窄化断言（实现细节，非阻塞）。
- `buildViewNode` 返回 `ChatConversationViewNode`（`target:'chat'`、`anchorSeq`、`location`、`visibility`、`data`），再由 keyed slot 渲染。**这是把外部输出「混进原生 chat 流」的唯一公开机制**，且不伪造任何原生事件类型。
- 限制：节点是「业务状态机 → 一个最终节点」，不是「一条 record 一行」；message/reasoning delta 需要在 `start/update` 里聚合（我们的 record 已按 ~250ms 合并，天然适配）。

### 2.2 conversation.view —— 整页自定义视图（最稳的备选/并行）

- `conversation.view`：`kind:'list', scope:'session'`（`dsh-client-ui-conversation@0.2.2-rc.5:src/client/contract/slots.ts:285`），owner `ConvViewOwnerProps`；视图页签由 `apply.ts` 的 `viewTabs()` 读 `options.id`/`options.label` 生成（trajectory 视图同机制，developerTools 门控先例）。
- 自定义视图组件可拿到会话事件窗口（`sessions.binding(id).session.events`）与投影，完全自绘——**零侵入原生 chat**，适合「External 会话专用视图」或「原生视图的补充页签」。
- `ConversationViewDefinition`（`contract/conversation.ts:317-333`）还允许注册独立 builder/快照，不强制走 chat。

### 2.3 Session Projection —— 服务端注册、客户端读取（状态/配置通道）

- 服务端：`ctx.sessionProjections.register(definition)`（`dsh-session-projection@0.2.2-rc.5:src/index.ts:282` 服务、`:322-338` register 重载）。`ProjectionDefinition`（`:83-121`）= `{key, stateSchema, init, apply, stateVersion, wire?:{viewSchema, view}}`；带 `wire` 的单位把 `view(state)` 结果推给客户端。注册在调用方 fiber 上，dispose 自动释放。
- `SessionProjectionMap` 是可合并空接口（`src/types.ts`；客户端侧 `dsh-api-session-controller/src/client/sessions/projection-store.ts:15,27` 再导出）——我们 merge 一个 key（如 `'externalAgentRuntime'`）即可携带 `{agentId, runtimeStatus, configOptions, pendingPermission, lastTurnOutcome}` 等**非聊天**状态。
- 驱动：注册表监听 cordis `session/event`（`index.ts:305-307`）——**我们的 plugin record 本身就是 session event，projection 的 `apply` 可以直接折叠它们**，实时性免费获得；历史冷启动由「惰性折叠 init」补齐（`:272-274`）。
- 客户端读取：`useProjection(key)` hook（`projection-store.ts:38-42`）或 `sessions.binding(sessionId)?.session.projections.faceOf(key)`（goal 先例 `dsh-client-ui-goal/src/client/index.ts:88`）。
- **这是「外部会话标识 + 运行时状态 + 配置项」的推荐通道**：不需要任何自定义 cordis 事件（见 §3.3 的转发白名单限制）。

### 2.4 SlotMap 全量清单（conversation / chat / sidebar / approval 相关）

`dsh-client-ui-conversation@0.2.2-rc.5:src/client/contract/slots.ts`（除注明外均为该文件）：

| Slot                                        | kind   | scope         | owner/说明                                        |
| ------------------------------------------- | ------ | ------------- | ------------------------------------------------- |
| `main.conversation`                         | single | session-maybe | `:229` 主会话区                                   |
| `conversation.view`                         | list   | session       | `:285` **整页视图页签**（id/label 由 options 给） |
| `conversation.composer`                     | chain  | session       | `:290` composer 链（approval 用它接管输入区）     |
| `conversation.composer.bar`                 | single | session-maybe | `:336` composer 条                                |
| `conversation.session.header`               | single | session       | `:239` 会话头                                     |
| `conversation.session.header.lineage`       | list   | session       | `:248`                                            |
| `conversation.session.header.actions`       | list   | session       | `:254`                                            |
| `conversation.session.header.utilities`     | list   | session       | `:260`                                            |
| `conversation.session.header.corner`        | single | session       | `:277`                                            |
| `conversation.session.header.views.actions` | list   | root          | `:283` 视图切换器旁动作                           |
| `conversation.header.leading`               | single | root          | `:266`                                            |
| `conversation.hero.workspace`               | single | root          | `:292` 空工作区 hero                              |
| `conversation.hero.frame`                   | hoc    | root          | `:294`                                            |
| `conversation.hero.brand.mark`              | single | root          | `:296`                                            |
| `conversation.hero.agentPreset`             | single | session-maybe | `:298` agent-preset 占用                          |
| `conversation.hero.options`                 | list   | session       | `:300` **hero 页按钮区（新建入口候选）**          |
| `conversation.input.dock`                   | list   | session       | `:305` goal 的 GoalBar 在此                       |
| `conversation.input.overlay`                | list   | session       | `:310`                                            |
| `conversation.composer.dock`                | list   | session       | `:315`                                            |
| `conversation.input.left`                   | list   | session       | `:320`                                            |
| `conversation.input.right`                  | list   | session       | `:325`                                            |
| `conversation.input.activity`               | single | session       | `:331`                                            |
| `conversation.input.attachments`            | single | session       | `:341`                                            |
| `conversation.input.plan`                   | single | session       | `:350` plan 包占用                                |
| `conversation.input.permission`             | single | session       | `:355` permission-presets 占用                    |
| `conversation.input.model`                  | single | session       | `:362` model-selection 占用（§4.2）               |
| `conversation.user.text`(+`.node` keyed)    | —      | session       | `:202-221` 用户消息文本                           |
| `conversation.images.content`               | —      | —             | `:211`                                            |

`dsh-client-ui-chat@0.2.2-rc.5:src/client/contract/slots.ts`：

| Slot                                                | kind                      | scope   | 说明                                |
| --------------------------------------------------- | ------------------------- | ------- | ----------------------------------- |
| `conversation.chat.flow`                            | single                    | session | `:436` 整个 chat 流                 |
| `conversation.chat.node`                            | **keyed by ChatNodeKind** | session | `:448-455` **自定义节点渲染器入口** |
| `conversation.chat.user.before`                     | chain                     | session | `:462`                              |
| `conversation.chat.message.images` / `.user.images` | single                    | session | `:472-474`                          |
| `conversation.chat.commandview`                     | keyed by 命令名           | session | `:480`                              |
| `conversation.chat.reasoning.body` / `.content`     | single/factory            | session | `:422,486`                          |
| `conversation.chat.user.content`                    | —                         | session | `:415`                              |
| `conversation.chat.markdown.fence`                  | hoc                       | session | `:433` markdown fence 委托          |
| `conversation.chat.text-interaction`                | keyed                     | session | `:431`                              |
| `conversation.chat.turnTail`                        | list                      | session | `:492` 每 turn 尾部动作/通知        |
| `conversation.chat.assistant-actions`               | list                      | session | `:498` assistant 消息动作           |
| `shell.quota-notice`                                | chain                     | root    | `:505` 帧级通知条                   |

`dsh-client-ui-sidebar@0.2.2-rc.5:src/client/contract/slots.ts`：`sidebar.footer.action`（list,root,`:75`）、`sidebar.session.action`（hoc,root,`:86`）、`sidebar.panellist.actions`（list,root,`:49`）、`sidebar.workspaces`（`:58`，workspace 区主体）、`sidebar.panel.icon`/`sidebar.brand.*`/`sidebar.settings` 等。workspace 行级 slot（`sidebar.workspaces.session.row.action`、`sidebar.session.row.leading/trailing/hover` 等）在 `dsh-client-ui-workspace` 的 SlotMap 合并中（§5）。

`dsh-client-ui-approval@0.2.2-rc.5:src/client/contract/slots.ts`：`conversation.approval.card`（`:37`，children `conversation.approval.detail` `:41`）。

`dsh-client-ui-tool`：`tool.call.toolview`、`tool.call.images`（session）——原生 tool 管线专用，见 §8.4。

注册惯例：`ctx.slots.inject('<slot>', () => ctx.slots.register({name, key?, id?, order?, locale?, inject?}, Component))`——`inject` 让 slot 只在依赖齐备时挂载（goal 先例 `index.ts:75-105`）；`slots.inject` 本身是「软接缝」，slot 不存在则不注册、不报错（我们 `packages/plugin/src/client/index.ts` 头注释已述）。

---

## 3. 权限请求：复用原生 approval waterfall（推荐）

### 3.1 Host 侧机制

- `ApprovalService`（`dsh-user-approval@0.2.2-rc.5:src/index.ts:167`）由 `dsh-base` 的 `approval` 行挂载（`dsh-base@0.2.2-rc.5:cordis.patch.yml:259-262`，policy 由 `DSH_PERMISSION_MODE` 决定 ask/never）→ **web profile 必然存在 `ctx.approval`**。
- `request(req: ApprovalRequest)`（`index.ts:242-261`）：`req = {agent, toolName, callId?, reason?, displayReason?, signal?}`（`index.ts:128` 起）。**硬性前置：`req.agent.session` 的 approvalState 投影 `turnOpen===true`**（`:244-249`，否则抛错——audit 对必须被 turn 包围）。投影由 `turn/start|turn/end` 折叠（`types.ts:96-104`），**我们的 driver 本来就原生写这两个事件** → 外部会话在 turn 内天然满足。
- 流程：append `approval/asked` → `decide()` → `ctx.waterfall(scopeTarget(req.agent, req.agent), 'approval/request', req, next)`（`:293-310`）→ append `approval/decided`。policy `'never'` 在 dispatch 前直接 `'rejected'`（`:299-303`）；无应答者/超时/异常 → fail closed `'unavailable'`。
- cordis 事件声明：`'approval/request'` `@mode waterfall`（`types.ts:85-91`），scope-filtered 到 agent。

### 3.2 转发到客户端（唯一通道）

- `API_REMOTE_FORWARDED_EVENTS`（`dsh-api-remotes@0.2.2-rc.5:src/remote-events.ts:27-59`）是**宿主组装所有、不可扩展**的转发白名单：`approval/request` 为 `mode:'waterfall'`（`:29`），`user-questions/request` 同（`:58`）。**插件不能新增自定义 cordis 事件上 wire**——任何「推送式」客户端通知只能走 plugin record（事件窗口）或 session projection（控制流），不能走 Remote event。
- 转发实现（`dsh-api-remotes@0.2.2-rc.5:src/index.ts:54-77`）：root ctx `ctx.on('approval/request')` → `carrierKeyOf(this)` 取 scoped agent → 要求 `request.agent === carrierAgent`（`:65-71`，否则 TypeError）→ `forwardWaterfall` 把 `{agent.ctx, subject: agent, agentId}` 发给 gateway → 客户端 waterfall。
- **我们的 ExternalAgent 是正式 `Agent`**（`ctx.agents.enter` 注册、agent-scoped ctx）→ `request.agent` 就是它 → 转发链每一环都满足。静态验证成立；真实浏览器应答留待 M5 E2E（§7）。

### 3.3 客户端应答与呈现

- `dsh-client-ui-approval@0.2.2-rc.5:src/client/index.ts:90-109`：`ctx.remote.$on('approval/request', ...)` waterfall → `answerApproval` 构造 `PendingApproval` → `ctx.uiSession.registerPendingInteraction(pending, resolver)`（`dsh-client-ui-session` 的 publisher API，其 `SessionPendingInteractionMap` 可合并扩展）→ 注册 `conversation.approval.card` factory + `conversation.composer` chain 条目（ApprovalPanel，接管 composer，Enter/Esc 快捷键）。
- 应答结果沿 waterfall 返回 host → `approval/decided` 落日志 → 我们的 host 侧 `await ctx.approval.request(...)` 拿到 `ApprovalOutcome`（`'allowed-once'` 是唯一 grant）→ 映射回 runtime 的 permission outcome。
- **结论**：外部 permission request 走 `ctx.approval.request()` 即可**完整复用原生审批 UI**（卡片、composer 接管、快捷键、audit 事件、policy 门），不需要任何自有 pending-interaction 通道。约束：必须在 open turn 内发起；`'never'` policy 下自动 rejected（与原生一致，属正确行为）；`displayReason` 可做本地化展示文案。
- 备选（不推荐为主路径）：自有 `SessionPendingInteractionMap` kind + `conversation.composer` chain + `conversation.approval.*` 风格卡片——但**触发通道不存在**（无自定义转发事件，§3.2），只能轮询 plugin record，延迟与复杂度都更差。

---

## 4. Composer / Model Picker / 外部会话识别

### 4.1 Composer 提交与停止 —— 原生零成本

- 提交链：composer → `ctx.conversation.send(text)`（`dsh-client-ui-conversation@0.2.2-rc.5:src/client/service.ts:209-212`）→ `session.prompt(content,'queue')` → `remote.session.prompt` → host SessionController → `agent.prompt` → **我们的 inbox**（M3 已验证 host 侧全链）。queue 模式原生入队、`updateQueue` 原生编辑/删除（host lane 已验证）。
- 停止：composer stop → `session.cancel` → `agent.cancel` → runtime cancel（host lane 已验证 `turn/end reason:'aborted'`）。
- 附件/草稿/引用（`conversation.user.text`、`conversation.input.attachments` 等）与外部会话兼容——它们都在 prompt 准入层，与 runtime 无关。

### 4.2 Model 选择器在 `model.current()===undefined` 时的表现

- `conversation.input.model` 是 `single` seat（`slots.ts:362`），`dsh-client-ui-model-selection` 注册 `ModelSelect`（`src/client/index.ts:172-190`），children：`conversation.input.model.label`（single inline）与 `conversation.input.model.options`（**list**——可追加自定义菜单项）。
- `available = sessions.subagentAddress(sessionId) === undefined`（`index.ts:134,181`）——外部会话是根会话 → **`available=true`，选择器照常显示**。
- 数据源：`modelSelection` 投影（`dsh-agent@0.2.2-rc.5:src/model-selection.ts:72-90`，`view:{lastUsed,next}`）由 `model/selection` 事件与 epoch header 折叠；我们的会话不写 `model/selection`、prepare 不设 config → 投影为空 → 选择器大概率显示空态/占位（**具体空态文案待浏览器验证**）。
- 选择动作：`directory.select(selection)` → `session.selectModel` remote → host `commands.ts:166-190`：`requireModel` + `ctx.llm.resolveCallConfig` + `agent.model.select(selected)` → **我们的 `select()` 抛 UNSUPPORTED**（`packages/adapter-dsh/src/agent/model.ts`）→ `remoteErrorOf` 不认 → 包成 `RemoteError('session/model-unavailable')`（`commands.ts:183-189`）→ 客户端收到干净的 RemoteError。
- **阶段性结论（已被 Phase B 路由取代）**：在引入虚拟 `<runtime>/<model>` 路由前，裸外部会话的选择器可见但选择必失败。**没有公开 seam 按会话隐藏该 seat**（single-kind、owner 固定、`available` 只判 subagent）；当前保留该 seat 是有意的，虚拟模型与推理等级在其中可用。
- **已验证（M5b 浏览器实测 + 源码复核；描述的是虚拟路由前的裸外部会话）**：`conversation.input.model.options` 这个 list child 当时**对外部会话实际不可达**——`ModelSelect` 的菜单分 `root`/`model`/`effort` 三个 pane，`options` slot 只在 `pane==='root'` 渲染（`ModelSelect.tsx:489-513`）；而 `show()` 在 `currentChoice===undefined` 时直接 `setPane('model')`（`:225`），当时外部会话没有原生 `model/selection` → `currentChoice` 恒为 `undefined` → 菜单永远落在 `model` pane（实测显示 "No models available."）。退回 root 的唯二途径——`drill` 反向与 Escape/Shift+Tab（`:276-279,301-307`）——都以 `currentChoice!==undefined` 为前置条件，同样不可达。**因此运行时自有配置入口定为 header 徽标 → `ExternalConfigModal`**（`conversation.session.header.actions`），`input.model.options` 贡献已移除。Phase B 后虚拟 `<runtime>/<model>` 是当前选择，model/effort 不再使用该子槽。

### 4.3 外部会话识别与状态展示位

- 原生 `SessionHeader`/`SessionSummary` 的固定 meta 字段不含「外部」标记；`agentPreset` 我们写入**未注册哨兵** `dsh-ear`（M6 决策反转，原 M3 决策为不设置——哨兵用于插件缺席时 fail-closed 拒绝原生接管，详见 `docs/architecture/dsh-integration.md` §5）。识别外部会话的可靠途径：**自己的 session projection**（§2.3）——`externalAgentRuntime` view 里带 `{agentId, kind:'external', status, configOptions, pendingPermission}`，客户端 `useProjection`/`faceOf` 读取。
- 展示位（全部 plugin-owned slot UI）：
  - 会话头：`conversation.session.header.actions`（list）加 Harness 显示名、运行状态点与配置齿轮（无 `External` 来源 Tag）；显示名经 `listRuntimes()` 解析（失败/未加载时回退 agent id，纯展示、无副作用）。原生 agent-preset label 对未注册 id 原样渲染，因此哨兵取裸名 `dsh-ear`（不是 `dsh-ear/external`）；真正的 harness 显示名由我们的徽标在会话非 blank 后呈现。
  - composer 区：`conversation.input.left` 注册 Harness mode chip（`id: 'external-agent-mode'`、`order: -1000`）；`conversation.input.dock` 保留注册但正常渲染 `null`，只运行 promotion/handoff 导航并在 `handoffError` 时渲染一行错误；
  - hero（无会话时）：当前无创建入口贡献；Phase B 起创建走原生新建会话与模型 picker；
  - 全局通知：`shell.quota-notice`（chain,root）可挂框架级警告（如 runtime 断开）。
- **已验证（M5b 浏览器实测）**：会话处于 native「blank」态（尚无 `turn/start`、未 running、未 promptAttempted）时，`ConversationHeader` 给 `conversation.session.header` 传 `hideChrome:true`（`dsh-client-ui-conversation@0.2.2-rc.5:src/client/skeleton/ConversationHeader.tsx:15-26`），`ConversationSessionHeader` 只渲染 corner，`header.actions`/`utilities`/`lineage` 全部不挂载（`ConversationSession.tsx:148-216`）——**header 徽标在首个 turn 前不可见是原生行为**（原生会话同样）。`blank` 由 `sessionListMetadata.blank`（仅 `turn/start` 清零，`dsh-api-session-controller@0.2.2-rc.5:src/list.ts:51`）与 client engaged/running 位共同决定。因此完整 `ExternalConfigModal` 首轮前不可达；mode 类别已由 composer chip 覆盖，其它类别等首个 turn 后从 header 齿轮进入。

### 4.4 Composer permission/plan chips 的隐藏（结构相关 CSS）

`conversation.input.permission` 与 `conversation.input.plan` 是相邻的 single seats，不能被按会话返回空，也不能用优先级 shadowing（那会同时影响原生会话）。当前实现把 Harness mode chip 放在 `conversation.input.left`；在 rc.5 的 `InputBar` DOM 中，`<div class=modes>`（permission + plan）后一个兄弟就是 `[data-slot='conversation.input.left']` anchor，因此插件样式用：

```css
*:has(+ [data-slot='conversation.input.left'] .modeSelect) {
  display: none !important;
}
```

`.modeSelect` 是插件自己的 CSS-module 类，绝不引用上游 hash class。该选择器只在我们的 chip 存在（外部会话且 harness 报告 mode option）时命中；原生会话里组件返回 `null`，permission/plan 不受影响。**已知限制**：这依赖上游 composer 的 DOM 结构；若未来 slot renderer 或 InputBar 改变兄弟关系，选择器会失配，结果是两组 chips 同时可见，而不是破坏任一会话。E2E 在 rc.5 浏览器 DOM 中断言 slot anchor 确实是 modes 元素的下一兄弟且其 computed display 为 `none`。

- 「Unsupported」提示：`steer`/`inject`/`fork`/`model.select` 的 UNSUPPORTED 错误沿 Remote/cordis 返回，原生错误面（promptError、RemoteError toast）已能呈现；需要更显式的常驻提示时用 header chip。

---

## 5. 会话创建 UI

- `ctx.uiWorkspace`（`dsh-client-ui-workspace@0.2.2-rc.5:src/client/navigation.ts:151,195`，`super(ctx,'uiWorkspace')`）对客户端插件公开：`openSession(target: SessionTarget)`（接口 `:45`，实现在 `:293` → `replaceMain(target,…,'reveal')`）、`startSession`（`:91,337`）、`openWorkspace`/`connectWorkspace`/`forkSession`/`archiveSession`/`pickDirectory`/`whenAccess`。
- `SessionTarget = {sessionId, subagentAddress?}`——**我们的 `createExternalSession` 返回的 sessionId 与原生会话同构**，`uiWorkspace.openSession({sessionId})` 直接可用（会话列表/侧边栏也自动出现，无需额外注册）。
- 下列「New external session」入口候选是 Phase B 前的 seam 调研；当前实现不采用该独立入口：
  1. `conversation.hero.options`（list,session，`slots.ts:300`）——空会话 hero 上的按钮，最贴近「新建」心智；
  2. `sidebar.footer.action`（list,root，sidebar slots `:75`）——侧栏底部常驻动作；
  3. `sidebar.session.action`（hoc,root，`:86`）/ workspace 行 slot——会话级动作，较重；
  4. `plugins.add.actions`——插件管理语义，不符。
- 建议：hero.options 按钮 + （可选）sidebar.footer.action 快捷项；点击 → 自有对话框列 `listAgents`（§6.3 调用）→ 选 agent+cwd → `createExternalSession` → `openSession`。

---

## 6. 客户端插件打包与 Remote 调用

### 6.1 lib/client.js 与发现机制（已有事实，复核一致）

- `packages/plugin/package.json`：`exports['./client'] → lib/client.js`（`:21-23`）；`dsh.client` 清单声明 `platform:'web'` 与 inject 列表（`:66-69` 区域）。
- `tsdown.config.ts`：client 以 **CJS closure factory** 产出 `window.__ModuleLoader__.load({id, factory})`（`:104-139`）；`CLIENT_EXTERNALS`（`:48-56`）= react、react/jsx-runtime、react-dom(+client)、cordis、dsh-client-store、dsh-client-ui-slots、dsh-client-ui-primitives——**其余全部内联**。React/JSX 运行时与宿主共享同一实例（external），自定义组件可正常用 JSX。
- 裸包名 loader 行（`cordis.patch.yml` 第三行）是 client-module 扫描的唯一入口（AGENTS.md 不变量 1）——已具备，M5 只需填 `apply()`。

### 6.2 Remote namespace 的消费方式（重要新发现）

Host 侧：`ExternalAgentRuntimeRemoteService extends TypertRemoteService`（`packages/adapter-dsh/src/remote.ts:89`，`namespace:'externalAgentRuntime'`），方法用 `@Remote('name')` 标注（`:97-186`）。

**wire 契约（source-mode，静态新发现）**：gateway host 侧 `resolveSrcDescriptor`（`dsh-api-gateway@0.2.2-rc.5:src/index.ts:891-910`）扫描 `typertRemote` binding → `srcDescriptor`（`:917-970`）用 `methodParameterNames`（`:1586-1620`）**解析方法 `Function.prototype.toString` 的形参名**作为 wire 参数名（`wire:name`，`source:'json'`，`codec:{mode:'src-json'}`），`result` 同为 src-json；**只有字面名为 `signal` 的末位形参才注册 cancellation**（`:925-936`）。

→ 我们的实测签名（`remote.ts:97-186`）：`probeAgent(request, signal)` 得 `{request}` + 取消；`createExternalSession(request, _signal)`/`getBinding(request, _signal)`/`configOptions(request, _signal)`/`setConfigOption(request, _signal)`/`respondToPermission(request, _signal)` 得 `{request}`、**无取消**；`listAgents(_request, _signal)`/`listBindings(_request, _signal)` 得 **`{_request}`**（下划线进 wire 名）。

→ 功能自洽（客户端 contribution 会生成同样的 wire 名），但有两个 M5 前该收敛的点：

1. `_request`/`_signal` 形参数名直接成为 wire 协议字段——建议统一改名 `request`/`signal`（纯改名、零行为变化），让 wire 面整齐为 `{request:…}` + 全方法取消；
2. 目前 host lane 全部**进程内直调**（`tests/integration/*.spec.ts` 用 `service(ctx,'externalAgentRuntimeRemote')`），**真实 `/api` wire 路径未验证**——M5 浏览器 E2E 或一次 `rpc.call` 冒烟必须覆盖。

客户端三种消费方式（按推荐排序）：

1. **裸 RPC（M5 自用 UI 推荐，零新依赖）**：`ctx.connection.rpc.call('/api', 'externalAgentRuntime/<method>', {args:{request:{…}}}, signal?)` → `ConnectionRpcResult<T> = {ok:true,value}|{ok:false,error:{code,message,details}}`（`dsh-client-connection@0.2.2-rc.5:src/rpc.ts:26-28`；`call` 实现在 `src/client/rpc.ts:37-70`；`ConnectionHandle.rpc` 见 `src/client/index.ts:163`）。endpoint 即 `namespace/method`（gateway `endpointOf`，`api-gateway/src/client/index.ts:769`）。注意 `_request` 方法要发 `{_request:{}}`（或先做 §6.2-1 的改名）。
2. **自装 contribution（其他插件也要用 typed namespace 时）**：`ctx.remote.$mount(contribution)`（`dsh-api-gateway@0.2.2-rc.5:src/client/index.ts:214`；`TypertClientRemote.$mount` 契约 `dsh-typert-protocol@0.2.2-rc.5:src/types.ts:626`）。contribution = `{package, descriptors: InvocationDescriptor[]}`（`types.ts:527-531`）；**每个参数 codec 必须 `mode:'strict'`**（`requireStrictCodec`，`api-gateway/src/client/index.ts:803-810`）→ 需要 zod schema（`createTypertRemoteInfo(spec, zod)`，`remote-info.ts:28`）。`dsh-api-remotes` 的装配清单（`src/client/index.ts:196-209`）是固定上游列表、不含我们——但 `$mount` 公开，**我们的 client `apply()` 可以自己 mount**；mount 后 namespace 同时作为 `remote.externalAgentRuntime` cordis 服务存在（`remoteServiceKey`，`api-gateway/src/client/index.ts:765`），别的客户端插件可 `inject:['remote.externalAgentRuntime']`。生成器 `@deepseek-ai/dsh-typert-generator` 不在依赖树（上游构建工具），要么手写 descriptors+zod（zod 需加 exact dep），要么等上游提案——**M5 非必需**。
3. `ctx.remote.$on` 只用于转发事件白名单内的事件（§3.2），与本 namespace 无关。

### 6.3 React / JSX 约束

- react、react-dom、react/jsx-runtime 均为 `CLIENT_EXTERNALS`（`tsdown.config.ts:48-56`）→ 与原生 client 共享同一 React 实例与 JSX runtime；自定义组件可用标准 JSX + hooks。`dsh-client-ui-primitives`/`dsh-client-ui-slots` 同为 external，可直接复用原生 UI 原语（按钮/弹层/markdown 渲染等，具体导出面在 `dsh-client-ui-primitives/client`）。
- locale：`ctx.locale.register(NS, {zh,en,…})` + slot `locale:NS`（goal 先例）提供命名空间化文案；`PropsLocale` 自动注入 `t`。

---

## 7. 浏览器 E2E 可行性

- **web profile 可服务浏览器**：`bootWebHost`（`tests/integration/support/host.ts:100-116`）`runProfile({profile:'web', args:['--no-open','--port','0','--host','127.0.0.1']})` 进程内启动完整 web 组合（dsh-base + dsh-web-app patch：frontend dist 服务 + glue）。`--port 0` → OS 分配；`WebServer.getOrigin()`（`dsh-host-webserver@0.2.2-rc.5:src/index.ts:430-437`）返回 `http://127.0.0.1:<port>`（config 要求具体 IP 字面量、禁 wildcard，`src/index.ts:357-365`）。web 客户端模块扫描读 loader 行的 `dsh.client` → 我们的 `lib/client.js` 会进浏览器图。
- **Playwright**：仓库 devDeps **无 playwright**（根 devDeps 只有 vitest/oxlint/prettier/typescript/@dsh-ear/*/@modelcontextprotocol/client/@types/node）。可用项：`~/.codex/skills/playwright` skill 的 `playwright_cli.sh` 包装（底层 `npx playwright`，node v24 可用）+ `~/Library/Caches/ms-playwright` 已缓存 chromium-1228/1248 与 headless shell。**两个选项**：
  - A. **不加 devDep**：E2E 脚本用 skill 的 CLI 驱动（`playwright screenshot/click` 等命令或 `playwright-cli` node API），host 由 `bootWebHost` 拉起、origin 注入环境变量——适合先验证、无锁文件变更；
  - B. **加 devDep**：`@playwright/test` exact pin（发布 >7 天）进 devDependencies + `pnpm exec playwright install chromium`（浏览器已缓存）→ 正规 spec lane（`vitest` 之外独立 `test:e2e` script，opt-in 如 `test:host`）。**推荐 B**用于可重复 CI 证据，A 用于本次调研快速验证。
- **建议 E2E 流程**：`bootWebHost`（scratch $DSH_HOME + plugin + contributor fixture）→ `ctx.webServer.getOrigin()` → 浏览器打开 origin → 等会话列表 → 原生新建会话 → 模型 picker 选虚拟 `<runtime>/<model>` → composer 输入 prompt → 断言：Harness 徽标/状态点、composer mode chip 与原生样式 chat rows 出现，turn/end 后状态回 idle；再测 cancel、permission waterfall（fixture 发 permission request → 原生 ApprovalPanel 出现 → 点击 → runtime 收到 outcome）、重连（断网恢复 → 窗口 replace 后节点重建）。

---

## 8. M5 可行性分类与推荐设计

### 8.1 逐项分类

| M5 需求                             | 分类                                                 | 推荐设计                                                                                                                                                                                                               | 风险/备注                                                                                               |
| ----------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Agent/runtime 选择 + 外部会话创建   | ✅ FEASIBLE（plugin-owned slot UI）                  | hero.options/sidebar.footer.action 按钮 → 对话框（listAgents/probeAgent）→ createExternalSession → uiWorkspace.openSession                                                                                             | 需 §6.2 wire 路径验证；会话自动进原生列表                                                               |
| 原生 composer 提交/停止/队列        | ✅ FEASIBLE（原生，零工作）                          | 不动；prompt/cancel/updateQueue 已通                                                                                                                                                                                   | model 选择器残留见下                                                                                    |
| 助手消息 + reasoning 展示           | ✅ FEASIBLE（plugin-owned 节点）                     | `ConversationNodeDefinition` 匹配 `plugin:…/assistant*`/`reasoning*` record → `ChatNodeDataMap` merge 自定义 kind → `conversation.chat.node` keyed 渲染（markdown 复用 `conversation.chat.markdown.fence`/primitives） | 需把 delta record 聚合成 state；TS 窄化 plugin 事件类型                                                 |
| 外部 tool call/result               | ✅ FEASIBLE（plugin-owned 节点）                     | 同上，`tool.observed` record → 自定义 tool 卡节点                                                                                                                                                                      | **不能复用** `tool.call.toolview`（那是原生 tool/call 管线）；自绘卡片                                  |
| Diff & terminal 输出                | ✅ FEASIBLE（plugin-owned 渲染）                     | tool.observed 的 content（diff/terminal 文本）在自定义节点内渲染                                                                                                                                                       | 原生 diff/terminal 组件绑原生事件类型，不可复用                                                         |
| Permission 请求                     | ✅ FEASIBLE（**原生 approval waterfall**，强烈推荐） | host：runtime permission → `ctx.approval.request({agent:externalAgent,…})`（需 open turn ✓）→ 原生 ApprovalPanel → outcome → runtime respond                                                                           | 需 `dsh-user-approval` peer+inject；`'never'` policy 自动 rejected（正确语义）；turn 外请求会抛错需兜底 |
| Plan 展示                           | ✅ FEASIBLE（plugin-owned 节点）                     | `plan` record → 自定义 plan 卡节点（goal 式）                                                                                                                                                                          | 原生 plan 卡绑 plan 事件，不可复用                                                                      |
| Config options（model/mode/effort） | ✅ FEASIBLE（plugin-owned slot UI + projection）     | `externalAgentRuntime` session projection 携带 configOptions → model/effort 走原生 picker，mode 走 `conversation.input.left` chip，完整分组走 **header 徽标齿轮 → `ExternalConfigModal`** → `setConfigOption`          | `conversation.input.model.options` 已验证不可达（§4.2）；permission/plan 隐藏依赖 §4.4 的结构相关 CSS   |
| 状态/错误/Unsupported 提示          | ✅ FEASIBLE（plugin-owned slot UI）                  | header utilities/actions 徽标+状态点、input.left/right chip、shell.quota-notice 框架通知、turnTail 自定义条目                                                                                                          | UNSUPPORTED 错误本身原生可呈现                                                                          |
| 历史 replay                         | ✅ FEASIBLE（同节点路径）                            | plugin record 在历史分页全量下发（§1.5）→ 节点定义从头折叠重建                                                                                                                                                         | 重连/刷新天然一致（事件溯源）                                                                           |
| Client reconnect                    | ✅ FEASIBLE（原生）                                  | MutableSessionEventSource replace/prepend/append + 控制流重连（`client/index.ts:116-148`）；节点定义是纯事件函数                                                                                                       | 无额外工作；E2E 覆盖断言                                                                                |

### 8.2 推荐 M5 架构（供决策）

1. **Host 侧（adapter-dsh 小改）**：
   - permission：runtime `session/request_permission` → `ctx.approval.request({agent, toolName, reason, signal})`（新增 `dsh-user-approval` peer+optional inject；不可用时 fail-closed auto-deny 并记录）→ outcome 映射回 runtime；
   - projection：注册 `externalAgentRuntime` session projection（fold 我们的 plugin record：binding/agent/status/config/permission/turn outcome）→ 客户端状态总线；
   - remote 形参规范化：`_request`→`request`、`_signal`→`signal`（wire 协议整洁+全方法取消）。
2. **Client 侧（plugin `src/client/`，目前空 apply）**：
   - `inject`: `slots, locale, connection, sessions, uiConversation, uiWorkspace, remote`（按需）；
   - 通道层：裸 `ctx.connection.rpc.call('/api','externalAgentRuntime/…')` 封装成 typed helper（M5 自用）；typed `$mount` contribution 留作后续；
   - UI：`ConversationNodeDefinition` 组（assistant-text、reasoning、tool-card、plan、turn-notice）+ `ChatNodeDataMap` merge + `conversation.chat.node` keyed 渲染器 + header/input/settings 各 slot 的原生样式外部会话表面；
   - 状态：projection 读取驱动徽标/mode chip/配置界面。
3. **E2E**：`pnpm test:e2e`（opt-in）——`bootWebHost` + playwright 驱动真实浏览器走 §7 流程。

### 8.3 阻塞项与风险（诚实清单）

- **无硬阻塞**：plugin record 到达客户端、节点注册、projection、approval waterfall、slot UI、openSession、web profile 服务、Playwright 均为已验证/静态成立的公开接缝。
- **需 M5 验证的静态结论**：① `externalAgentRuntime` namespace 真实 wire 可达（host lane 全是进程内调用）；② `approval/request` waterfall 对 ExternalAgent 端到端转发+应答；③ plugin record 在 chat 装配中 `match` 的实际投递形态（`SessionEventLike` 窄化）。
- **已验证结论（M5b）**：④ ModelSelect 空态——菜单直落 `model` pane 显示 "No models available."，`input.model.options` 不可达（§4.2）；⑤ `dsh-user-approval` 的 `ctx.approval.request` 对 ExternalAgent 的 waterfall 转发在真实浏览器 ApprovalPanel 应答成功（probe + E2E 实测）；⑥ `ui-settings-models` 的 `credentialOnboarding` 可通过 cordis patch overlay 关闭（`OnboardingSurface` inert 根因，见 `tests/e2e/support.ts` `E2E_OVERLAY_TAIL`）。
- **已知限制（记录不修）**：model 选择器对外部会话可见但选择必败（无按会话隐藏 seam）；原生 tool/diff/terminal 卡片不可复用（自绘）；自定义 cordis 事件不能上 wire（白名单宿主所有）→ 一切推送走 record/projection；`appendPluginRecord` 的「仅 experimental」上游策略约束已由 ADR-0007 接受，不在本次范围。
- **工作量大头**：chat 节点定义组（delta 聚合 + 5+ 种节点）与各 slot UI；`conversation.view` 页签可作为降级/并行情页先落地。

---

## 附：本次调研未覆盖/留待 M5 实现时确认

- `SessionWireEvent` 对 `plugin:*` type 的 schema 校验细节（`assertSessionWireEvent` 是否按 `SessionEventMap` 拒绝未知 type——静态看 ignorable 分支已放行，E2E 复核）；
- `ChatConversationViewNode.location` 对「无 turn 边界」record（turn 外的 session.info/usage）的取值约定；
- `conversation.view` 页签的 `options.id/label` 注册面（`ConvViewOwnerProps`）具体字段；
- zod exact pin（若走 typed contribution）与 `dsh-typert-generator` 上游可用性；
- `dsh-client-ui-primitives` 导出面（自定义组件可复用的原语清单）。
