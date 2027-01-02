<div align="center">

# DSH 客户端 UI 接缝

中文

</div>

本文记录外部 Agent 会话在原生 Web 客户端里呈现所需的全部上游事实：事件到 UI 的完整管线、客户端扩展接缝清单、权限审批复用、composer/模型选择器/会话识别、打包与 Remote 调用、浏览器 E2E 可行性。M5 实现已完成，本文各结论的真实浏览器验证结果见 [dsh-upstream-seams.md](./dsh-upstream-seams.md) 与 [DSH Integration](../architecture/dsh-integration.md)。

**证据等级与版本**：全部事实为**静态源码**，于 2026-12-20 在上游仓库 `dsh-v0.3.0-rc.4` tag 的源码树中逐条重核——这是 ADR-0013 之后插件的唯一支持基线。早期基于 `0.2.2-rc.5` 的调研记录已被本次重核全面替换。插件实际使用的客户端 slot（`conversation.chat.node` keyed、`conversation.session.header.actions`、`conversation.input.left`、`conversation.input.dock`、`settings.section(.icon)`）在 rc.4 全部存在并经 host/浏览器测试验证。

**引用约定**：`包名@0.3.0-rc.4:路径:行号`。包名省略 `@deepseek-ai/` 前缀；路径为包内 `src/…` 相对路径（如 `dsh-client-ui-conversation` 位于上游仓库 `packages/client/ui-conversation/`）；cordis 为 `cordis@4.2.1`。生产代码只能经包入口导入——发布 tarball 不携带 `src/`，本文路径仅用于定位事实。

**包来源**：`dsh-session`、`dsh-session-store`、`dsh-api-session-controller`、`dsh-api-settings-controller`、`dsh-api-gateway`、`dsh-api-remotes`、`dsh-client-ui-*`、`dsh-client-connection`、`dsh-typert-protocol`、`dsh-session-projection`、`dsh-user-approval`、`dsh-agent`、`dsh-host-webserver`、`dsh-web-app`、`dsh-base` 均按 `0.3.0-rc.4` 上游树核对；运行时消费面为宿主安装树 `node_modules/.pnpm/@deepseek-ai+<pkg>@0.3.0-rc.4_*/node_modules/@deepseek-ai/<pkg>/`。

---

## 1. 会话时间线：事件到 UI 的完整管线

### 1.1 Host 侧：日志、历史与实时事件

- 会话日志是唯一事实源：`Session.append` 写入 `SessionEvent`，`plugin:<owner>/<kind>` 记录由 `appendPluginRecord(session, type, data)` 写入（`dsh-session-store@0.3.0-rc.4:src/index.ts:156-162`），读取用 `pluginRecordOf(event)`（同文件 `:172-176`）。记录被标记 `ignorable:true`，**永不进入 model-visible surface**（surface 事件类型只含 `system|developer|user|assistant/message` 与 `tool/result`，`dsh-session@0.3.0-rc.4:src/types.ts:439-447`；`isSurfaceEligibleType`/`isSurfaceEvent`/`isAppendSurfaceEvent` 经 `dsh-session@0.3.0-rc.4:src/index.ts:29` 导出），fork 与 resume 原样携带。
- 历史分页：`paginate()`（`dsh-api-session-controller@0.3.0-rc.4:src/history.ts:133-167`）只用 `MESSAGE_TYPES`（`:27`，`user/message`+`assistant/message`）决定**切点**（向前数够 `maxMessages` 条 surface append 事件；rc.4 新增可选 `turnWindow` 停界），但返回 `events.slice(cut, end)`——**区间内所有事件类型原样下发**，包括 `plugin:*` 记录、`turn/*`、`approval/*`、`inbox/*` 等。
- 实时订阅：`HistoryController.observeEvent`（`dsh-api-session-controller@0.3.0-rc.4:src/history/controller.ts:57-61`）由 `EventListener` 驱动，监听 cordis `session/event` 与 `session/created`（`src/history/listener.ts:37-50`）。每个已提交事件都进入观察流，无类型过滤。
- `HistoryController.events`（历史读，`controller.ts:38-49`）与 `projections`（投影读，`:69-105`）是同一 controller 的两个面；冷观察经 `usingObservation`（`:155-197`）不恢复 agent。

### 1.2 Wire 与客户端事件源

- 客户端事件契约（`dsh-api-session-controller@0.3.0-rc.4:src/client/contract/events.ts`）：
  - `SessionEventLike = SessionEvent | AssistantLiveChunkEvent`（`:20`）；`AssistantLiveChunkEvent` 是客户端瞬态类型（`'assistant/live-chunk'`，`:7-17`），不落日志。
  - `SessionEventLikeEntry = {type:'event'} | {type:'transient'}`（`:23-25`）；窗口变更在 rc.4 有**四种**：`replace | prepend | append | settle-assistant`（`SessionEventChange` `:98-106`）。
  - `SessionEventWindow {entries, hasMore, revision, change}`（`:109-114`）+ `MutableSessionEventSource`（`:120`，`replace/prepend/append/settleAssistant`，同步发布）。
- Wire 校验 `assertSessionWireEvent` 显式允许 `ignorable` 字段（`src/client/session-wire-event.ts:14-46`：只接受信封键 `type/seq/time/data/ignorable/surfaceOp/sourceEventSeqs`，`ignorable` 仅允许 `true`）——`plugin:*` 记录**可以合法地到达浏览器**；事件名/payload 保持声明合并可扩展。
- 客户端装配（`src/client/index.ts`）：inject 列表 `connection/fileUpload/typert/remote/remote.commands/remote.session/remote.subagents`（`:107-115`）；`ctx.remote.$on('api-session/*')` 处理会话增删/状态/活动/错误（`:125-135`），reconnecting 控制流驱动事件窗口与投影（`:137-149`），并经 `ctx.typert.contexts.registerClient('agent', …)` 注册客户端 agent context（`:150-156`）。

### 1.3 会话装配引擎（UiConversation）

- `ctx.uiConversation`（`dsh-client-ui-conversation@0.3.0-rc.4:src/client/assembly.ts:311`）是「目标中立」的会话装配层：事件 → `ConversationNodeDefinition` 状态机 → `ConversationViewNode` → 各 view builder。服务面：`events`（:313）、`views`（:315）、`groups`（:317）、`userText`（:319）、`interactions`（:321）、`binding`（:368-397）。
- `ConversationNodeDefinition<State>`（`contract/conversation.ts:214-274`）：`kind` + `target`（如 `'chat'`）+ `match(event)`（可为按事件类型分派的 record，`:277-280`）+ `start/update/buildViewNode`。`ConversationMatchResult`（`:9-22`）带 **exclusive claim** 语义（`:21`）；引擎负责 Context 键、严格回溯 `ConversationNodeContext`（`:169-177`）、Location（Turn/Step）数据发布（`ConversationLocation` `:117-121`；`buildLocationData` `:263-267`）与 `buildViewNode` 物化（`:273`）。
- 事件注册表（`src/client/event-registry.ts`）：`register(definition)`（`:24-32`）+ **`registerFallback(definition)`**（`:39-55`）——rc.4 起兜底定义走独立注册位。
- 原生节点注册清单（`dsh-client-ui-chat@0.3.0-rc.4:src/client/conversation-nodes/register.ts:23-40`）：inbox、message、request-prompt、assistant、turn-process、tool、command、compaction、inherited-history、retry、turn-error、turn-max-tokens、turn-tail、unknown fallback、chat view，随后 `ctx.uiConversation.groups.register(processGroupDefinition)`。
- **unknownFallback 的边界**：兜底定义只匹配 `isAppendSurfaceEvent`（即 `surfaceOp:'append'` 的 surface 事件；`dsh-client-ui-chat@0.3.0-rc.4:src/client/conversation-nodes/fallback.ts:19`），经 `registerUnknownConversationFallback` → `ctx.uiConversation.events.registerFallback` 注册（`:38-40`）。`plugin:*` 记录不是 surface 事件 → **不会被兜底接住，也不会被任何原生定义接住——默认在 chat 视图中不可见**，但它们确实在事件窗口里，任何自定义 `match` 都能看到。

### 1.4 Chat 视图与 keyed 节点渲染

- Chat 节点类型表 `ChatNodeDataMap` 是**可合并扩展**的空接口（`dsh-client-ui-chat@0.3.0-rc.4:src/client/contract/chat-nodes.ts:24`）；`ChatNodeKind = keyof ChatNodeDataMap`（`:27`）。`ChatConversationViewNode` 形状 `{key,kind,id,target,anchorSeq,location,visibility,groupTree?,data}`（`:9-21`）。
- 最终节点经 `conversation.chat.node` **keyed slot** 渲染：slot 定义 `kind:'keyed', scope:'session'`，keyProps 按 `ChatNodeKind` 分发（`dsh-client-ui-chat@0.3.0-rc.4:src/client/contract/slots.ts:471-478`）。「某 kind 无占用者则不渲染该行」。
- **官方先例（整条链路的模板）**：`dsh-client-ui-goal` 把 `/goal` 命令输入投为聊天节点——
  1. `goalCommandInputDefinition: ConversationNodeDefinition`（`dsh-client-ui-goal@0.3.0-rc.4:src/client/goal-command-input.ts:38-75`）：`match` 认 `command/run` 且 `name==='goal'` → `start` 收集 → `buildViewNode` 返回 `{kind:'command-input', target:'chat', anchorSeq, location, visibility, data}`；
  2. `declare module '@deepseek-ai/dsh-client-ui-chat/client' { interface ChatNodeDataMap { 'command-input': GoalCommandInputData } }`（同文件 `:16-21`）；
  3. `ctx.uiConversation.events.register(goalCommandInputDefinition)`（`dsh-client-ui-goal@0.3.0-rc.4:src/client/index.ts` apply 内）；
  4. `ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({name:'conversation.chat.node', key:'command-input', locale:NS}, GoalCommandInputView))`（同文件）。
- **本插件的同构实现**：`packages/plugin/src/client/nodes.ts` 用同一链路注册六个 kind（`external-message/-reasoning/-tool/-plan/-notice/-session-message`），`ChatNodeDataMap` 合并在 nodes.ts；渲染器经 keyed slot 注册（`packages/plugin/src/client/index.ts` apply）。`externalNode` 构造器镜像原生 `chatNode` helper，`groupTree:'turn'` 控制是否留在 turn-process 折叠之外。

### 1.5 plugin record 的流向结论（关键事实）

| 环节           | plugin record 是否通过  | 证据                                                                         |
| -------------- | ----------------------- | ---------------------------------------------------------------------------- |
| 会话日志持久化 | ✅                      | `appendPluginRecord`（`dsh-session-store@0.3.0-rc.4:src/index.ts:156-162`）  |
| 历史分页下发   | ✅ 区间内全量           | `paginate` 只按 MESSAGE_TYPES 定切点，`slice` 不过滤（`history.ts:133-167`） |
| 实时窗口推送   | ✅ 无类型过滤           | `observeEvent`/`EventListener`（`controller.ts:57-61`、`listener.ts:37-50`） |
| Wire 校验      | ✅ 允许 `ignorable`     | `session-wire-event.ts:14-46`                                                |
| 客户端事件窗口 | ✅ 作为 `'event'` entry | `events.ts:23-25`                                                            |
| 原生 chat 节点 | ❌ 默认不渲染           | 非 surface 事件，fallback 不匹配（§1.3）                                     |
| 自定义节点定义 | ✅ 可匹配               | `match` 收到原始 `SessionEventLike`（§2.1）                                  |

**结论**：plugin record 完整到达浏览器（实时+历史+重连重建），只是没有原生渲染器。要在时间线展示，必须注册自己的 `ConversationNodeDefinition`（注入 chat 流）或自建 `conversation.view` 页签——不存在「服务端丢弃」的阻塞点。

---

## 2. 客户端扩展接缝清单

### 2.1 ConversationNodeDefinition —— 时间线内自定义节点（推荐主路径）

- 注册点：`ctx.uiConversation.events.register(definition)`（`dsh-client-ui-conversation@0.3.0-rc.4:src/client/event-registry.ts:24-32`，返回 disposer）；兜底位 `registerFallback`（`:39-55`）。装配服务面含 `events/views/groups/userText/interactions/binding`（`assembly.ts:311-321`）。
- `match` 可接收 `SessionEventLike`（含瞬态 live-chunk），对 `plugin:*` 事件按 `event.type` 前缀分派即可；record 的 `data` 是 JSON，类型上 `SessionEventMap` 不含 plugin 类型——运行时无碍，TS 侧需一个窄化断言（本插件用 `externalRecordOf` 做运行时窄化，见 `packages/plugin/src/client/records.ts`）。
- `buildViewNode` 返回 `ChatConversationViewNode`（`target:'chat'`、`anchorSeq`、`location`、`visibility`、可选 `groupTree`、`data`），再由 keyed slot 渲染。**这是把外部输出「混进原生 chat 流」的唯一公开机制**，且不伪造任何原生事件类型。`location` 经 `context.matches.at(-1)?.location ?? context.start?.location` 取最新可得 Location（本插件 nodes.ts 的 `contextLocation`）。
- 限制：节点是「业务状态机 → 一个最终节点」，不是「一条 record 一行」；delta 需要在 `start/update` 里聚合。match 语义细节：每个匹配 record 返回 `role:'start'` 时，引擎把后续 start 视为同 Context 的 update——本插件利用这一点让 append/snapshot 折叠与历史 replay/实时 append/window prepend 共用一条代码路径（`packages/plugin/src/client/nodes.ts` 头注释）。

### 2.2 conversation.view —— 整页自定义视图（最稳的备选/并行）

- `conversation.view`：`kind:'list', scope:'session'`，owner `ConvViewOwnerProps`（`dsh-client-ui-conversation@0.3.0-rc.4:src/client/contract/slots.ts:291` 附近）；视图页签由 view registry 读 `options.id`/`options.label` 生成。
- 自定义视图组件可拿到会话事件窗口（`sessions.binding(id).session.events`）与投影，完全自绘——**零侵入原生 chat**，适合「External 会话专用视图」或「原生视图的补充页签」。
- `ConversationViewDefinition`（`contract/conversation.ts:318-330`）+ `ConversationViewBuilder`（`:289-315`）还允许注册独立 builder/快照，不强制走 chat。

### 2.3 Session Projection —— 服务端注册、客户端读取（状态/配置通道）

- 服务端：`ctx.sessionProjections.register(definition)`（`dsh-session-projection@0.3.0-rc.4:src/index.ts` register 重载 `:358-372`）返回 **`Promise<ProjectionHandle<S>>`**（`:52-77`，`stateOf` :64、`readerFor` :71、`dispose` :76）——rc.4 起注册句柄化，不再有裸 reader 返回；注册在调用方 fiber 上，dispose 自动释放。带 `wire` 的单位把 `view(state)` 结果推给客户端。
- `SessionProjectionMap` 是可合并空接口（`dsh-session-projection/types`；客户端侧 `dsh-api-session-controller/src/client/sessions/projection-store.ts` 再导出）——merge 一个 key（如 `'externalAgentRuntime'`）即可携带 `{agentId, runtimeStatus, configOptions, pendingPermission, lastTurnOutcome}` 等**非聊天**状态。
- 驱动：注册表监听 cordis `session/event`——**我们的 plugin record 本身就是 session event，projection 的 `apply` 可以直接折叠它们**，实时性免费获得。
- 客户端读取：标准 kit 的 `useProjection(key)` hook（`projection-store.ts:38-49` 的 `UseProjection` 类型，renderer 绑定实现）或 `sessions.binding(sessionId)?.session.projections.faceOf(key)`（`ProjectionValueStore.faceOf`，同文件；goal 先例用法见 `dsh-client-ui-goal@0.3.0-rc.4:src/client/index.ts`）。sequenced 行高 seq 赢、cached 行（冷列表读持久检查点）让位（同文件头注释）。
- **这是「外部会话标识 + 运行时状态 + 配置项」的推荐通道**：不需要任何自定义 cordis 事件（见 §3.2 的转发白名单限制）。

### 2.4 SlotMap 全量清单（conversation / chat / sidebar / approval / settings 相关）

`dsh-client-ui-conversation@0.3.0-rc.4:src/client/contract/slots.ts`（除注明外均为该文件）：

| Slot                                        | kind   | scope         | 说明                                                   |
| ------------------------------------------- | ------ | ------------- | ------------------------------------------------------ |
| `conversation.view`                         | list   | session       | `:291` 附近 **整页视图页签**（id/label 由 options 给） |
| `conversation.composer`                     | chain  | session       | composer 链（approval 用它接管输入区）                 |
| `conversation.session.header`               | single | session       | 会话头                                                 |
| `conversation.session.header.lineage`       | list   | session       |                                                        |
| `conversation.session.header.actions`       | list   | session       | **本插件徽标位（order 30）**                           |
| `conversation.session.header.utilities`     | list   | session       |                                                        |
| `conversation.session.header.corner`        | single | session       |                                                        |
| `conversation.session.header.views.actions` | list   | root          | 视图切换器 More 菜单行                                 |
| `conversation.hero.workspace`               | single | root          | 空工作区 hero                                          |
| `conversation.hero.frame`                   | hoc    | root          |                                                        |
| `conversation.hero.brand.mark`              | single | root          |                                                        |
| `conversation.hero.agentPreset`             | single | session-maybe | agent-preset 占用                                      |
| `conversation.hero.options`                 | list   | session       | hero 页按钮区                                          |
| `conversation.input.dock`                   | list   | session       | goal 的 GoalBar 在此；**本插件 dock 位（order 20）**   |
| `conversation.input.overlay`                | list   | session       |                                                        |
| `conversation.input.left`                   | list   | session       | **本插件 Harness mode chip 位（order -1000）**         |
| `conversation.input.right`                  | list   | session       |                                                        |
| `conversation.input.permission`             | single | session       | permission-presets 占用                                |
| `conversation.input.plan`                   | single | session       | plan 包占用                                            |
| `conversation.input.model`                  | single | session       | model-selection 占用（§4.2）                           |

`dsh-client-ui-chat@0.3.0-rc.4:src/client/contract/slots.ts`：

| Slot                                  | kind                      | scope   | 说明                                |
| ------------------------------------- | ------------------------- | ------- | ----------------------------------- |
| `conversation.chat.flow`              | single                    | session | 整个 chat 流                        |
| `conversation.chat.node`              | **keyed by ChatNodeKind** | session | `:471-478` **自定义节点渲染器入口** |
| `conversation.chat.turnTail`          | list                      | session | 每 turn 尾部动作/通知               |
| `conversation.chat.assistant-actions` | list                      | session | assistant 消息动作                  |
| `conversation.chat.markdown.fence`    | hoc                       | session | markdown fence 委托                 |
| `shell.quota-notice`                  | chain                     | root    | 帧级通知条                          |

`dsh-client-ui-sidebar`：`sidebar.footer.action`（list,root）、`sidebar.session.action`（hoc,root）、`sidebar.workspaces`（workspace 区主体）等。`dsh-client-ui-settings`：`settings.section`（list,root，`:80` 附近）、`settings.section.icon`（list,root,inline，`:88` 附近）——**本插件的 runtime 管理入口**（order 40）。`dsh-client-ui-approval`：`conversation.approval.card`（children `conversation.approval.detail`）。

注册惯例：`ctx.slots.inject('<slot>', () => ctx.slots.register({name, key?, id?, order?, label?, locale?, inject?, children?}, Component))`——`inject` 让 slot 只在依赖齐备时挂载；`slots.inject` 本身是「软接缝」，slot 不存在则不注册、不报错。rc.4 新增 **`priority` 阴影排序**（`dsh-client-ui-slots@0.3.0-rc.4:src/client/index.ts:808-836`）：keyed/list/hoc 同 key/id 可共存于不同 priority，低值渲染；同 key/id 同 priority 抛错（`:1281-1314`）。`SlotKind`（:101）、`SlotScope`（:104）、`SlotEntryDef`（:116）、`ChildrenDecl`（:182）同前。

---

## 3. 权限请求：复用原生 approval waterfall（推荐）

### 3.1 Host 侧机制

- `ApprovalService`（`dsh-user-approval@0.3.0-rc.4:src/index.ts:168`）由 `dsh-base` 的 `approval` 行挂载（`dsh-base@0.3.0-rc.4:cordis.patch.yml:278-281`，policy 由 `DSH_PERMISSION_MODE` 决定 ask/never）→ **web profile 必然存在 `ctx.approval`**。
- `request(req: ApprovalRequest)`（`index.ts:243`）：`req = {agent, toolName, callId?, reason?, displayReason?, signal?}`（`:129` 起）。**硬性前置：`req.agent.session` 的 approvalState 投影 `turnOpen===true`**（`:245-249`，否则抛错——audit 对必须被 turn 包围）。投影由 `turn/start|turn/end` 折叠（`:90-109`），**我们的 driver 本来就原生写这两个事件** → 外部会话在 turn 内天然满足。
- 流程：append `approval/asked` → `ctx.waterfall(scopeTarget(req.agent, req.agent), 'approval/request', req, next)`（`:307-311`，fail-closed 默认 `'unavailable'`）→ append `approval/decided`。policy `'never'` 在 dispatch 前直接 `'rejected'`；无应答者/超时/异常 → fail closed `'unavailable'`。
- cordis 事件声明：`'approval/request'` `@mode waterfall`，scope-filtered 到 agent。

### 3.2 转发到客户端（唯一通道）

- `API_REMOTE_FORWARDED_EVENTS`（`dsh-api-remotes@0.3.0-rc.4:src/remote-events.ts:29-64`）是**宿主组装所有、不可扩展**的转发白名单：`approval/request` 为 `mode:'waterfall'`，`user-questions/request` 同。**插件不能新增自定义 cordis 事件上 wire**——任何「推送式」客户端通知只能走 plugin record（事件窗口）或 session projection（控制流），不能走 Remote event。rc.4 起条目还可声明 `resources`（如 `api-session/*` 按 session 授权）。
- **我们的 ExternalAgent 是正式 `Agent`**（`ctx.agents.enter` 注册、agent-scoped ctx）→ `request.agent` 就是它 → 转发链每一环都满足。真实浏览器应答已在 M5b E2E 验证。

### 3.3 客户端应答与呈现

- `dsh-client-ui-approval@0.3.0-rc.4:src/client/index.ts`：`ctx.remote.$on('approval/request', ...)` waterfall → `answerApproval` 构造 `PendingApproval` → **`ctx.uiSession.registerPendingInteraction(precedence)` 取 publisher**（`dsh-client-ui-session@0.3.0-rc.4:src/client/index.ts` `:393-417`，domain 制：teardown 先移除可见值再 delegate 所有活跃 owner 请求）→ 注册 `conversation.approval.card` factory（children `conversation.approval.detail`）+ `conversation.composer` chain 条目（ApprovalPanel，`select` 匹配 `pendingInteraction instanceof PendingApproval`、`priority: 1`，Enter/Esc 快捷键经 shortcuts 注册）。
- 应答结果沿 waterfall 返回 host → `approval/decided` 落日志 → 我们的 host 侧 `await ctx.approval.request(...)` 拿到 `ApprovalOutcome`（`'allowed-once'` 是唯一 grant）→ 映射回 runtime 的 permission outcome。
- **结论**：外部 permission request 走 `ctx.approval.request()` 即可**完整复用原生审批 UI**（卡片、composer 接管、快捷键、audit 事件、policy 门），不需要任何自有 pending-interaction 通道。约束：必须在 open turn 内发起；`'never'` policy 下自动 rejected（与原生一致，属正确行为）；`displayReason` 可做本地化展示文案。
- 备选（不推荐为主路径）：自有 `SessionPendingInteractionMap` kind + `conversation.composer` chain + approval 风格卡片——但**触发通道不存在**（无自定义转发事件，§3.2），只能轮询 plugin record，延迟与复杂度都更差。

---

## 4. Composer / Model Picker / 外部会话识别

### 4.1 Composer 提交与停止 —— 原生零成本

- 提交链：composer → `ctx.conversation.send`（`IConversation` 在 `dsh-client-ui-conversation@0.3.0-rc.4:src/client/service.ts:40-71`，另含 `updateQueue` :60、`cancel` :65、`loadOlder` :70）→ `session.prompt(content,'queue')` → `remote.session.prompt` → host SessionController → `agent.followup`/`agent.steer`（`dsh-api-session-controller@0.3.0-rc.4:src/commands.ts:399-400`）→ **我们的 inbox**（M3 已验证 host 侧全链）。queue 模式原生入队、`updateQueue` 原生编辑/删除。
- 停止：composer stop → `session.cancel` → `agent.cancel` → runtime cancel（host lane 已验证 `turn/end reason:'aborted'`）。
- 附件/草稿/引用与外部会话兼容——它们都在 prompt 准入层，与 runtime 无关。

### 4.2 Model 选择器：per-session directory 与 pane 机制

- 0.3.0 起模型选择客户端重构为 **`ModelDirectoryResolver`（`ctx.modelDirectories`）**（`dsh-client-ui-model-selection@0.3.0-rc.4:src/client/service.ts:37`；`directoryFor(sessionId)` `:67-98`）——**/model 弹层与 composer seat 两个入口共享同一 per-session directory**（index.ts 头注释）：合并 Host `models/catalog`（settings controller 的 `models` namespace）与 Session 的持久 model-selection 投影，提交走同一会话的 Remote `selectModel`；`select` 用 generation 计数防止陈旧响应覆写（`directory.ts`）。
- composer seat `conversation.input.model`（single,session）由 `dsh-client-ui-model-selection` 注册（`src/client/index.ts` apply 末尾），children：**`conversation.input.model.label`**（single inline）、**`conversation.input.model.options`**（list）、**`conversation.input.model.pane`**（**keyed，rc.4 新增**——detail pane 位）。
- `available = modelSelectable(sessions.subagentAddress(sessionId))`——普通 Session 与 `continuable` subagent 可用；外部会话是根会话 → **`available=true`，选择器照常显示**。
- **菜单 pane 机制（`ModelSelect.tsx`）**：`pane` 状态分 `root/model/effort/detail`（`:50-58`）；`show()` 在 `currentChoice===undefined` 时直接 `setPane(MODEL_PANE)`（`:276`）——裸外部会话（无原生 `model/selection`）菜单永远落在 model pane（实测显示空态）；`conversation.input.model.options` 只在 `pane.kind==='root'` 渲染（`:579`）；退回 root 的 Escape 反向以 `currentChoice!==undefined` 为前置（`:333-334`）。**结论与 rc.5 一致：`input.model.options` 对无当前选择的会话实际不可达**；Phase B 后虚拟 `<runtime>/<model>` 是当前选择，该子槽可达，插件在此注册「DSH 子智能体」开关（order 为 -10，在默认顺序的智能体团队协作之前）。完整配置入口仍为 header 徽标 → `ExternalConfigModal`。
- 选择动作：`directory.select(selection)` → `session.selectModel` remote → host `commands.ts:165-194`：`requireModel` + `ctx.llm.resolveCallConfig` + `agent.model.select(selected)`（:169,:177,:178）→ ExternalAgent 的 `select()` 语义自定（拒绝/承接）；失败包成 `RemoteError('session/model-unavailable')`（:185-192）→ 客户端收到干净的 RemoteError。
- **没有公开 seam 按会话隐藏该 seat**（single-kind、owner 固定、`available` 只判 subagent）；当前保留该 seat 是有意的，虚拟模型与推理等级在其中可用。

### 4.3 外部会话识别与状态展示位

- 原生 `SessionHeader`/`SessionSummary` 的固定 meta 字段不含「外部」标记；`agentPreset` 我们写入**未注册哨兵** `dsh-ear`（哨兵用于插件缺席时 fail-closed 拒绝原生接管，详见 `docs/architecture/dsh-integration.md` §5）。识别外部会话的可靠途径：**自己的 session projection**（§2.3）或 host 侧 `externalAgentRuntime/getBinding` Remote 读取。
- 本插件实际使用的展示位（`packages/plugin/src/client/index.ts` 为准）：
  - 会话头：`conversation.session.header.actions`（list，`id:'external-agent'`、`order:30`）——Harness 显示名、运行状态点与配置齿轮（`ExternalSessionBadge` + `ExternalConfigModal`）；
  - composer：`conversation.input.left`（`id:'external-agent-mode'`、`order:-1000`）Harness mode chip（`ExternalModeSelect`）；`conversation.input.dock`（`id:'external-agent'`、`order:20`）渲染 promotion/handoff 导航与紧凑错误行（`ExternalRuntimeDock`）；
  - 设置页：`settings.section`（`id:'external-runtimes'`、`order:40`）+ `settings.section.icon`——runtime 注册/编辑/删除/启用/probe/discover 的完整 GUI；
  - chat 节点：六个 keyed kind（§1.4）。
- **已验证（M5b 浏览器实测）**：会话处于 native「blank」态（尚无 `turn/start`、未 running、未 promptAttempted）时，`ConversationHeader` 给 `conversation.session.header` 传 `hideChrome:true`，`header.actions`/`utilities`/`lineage` 全部不挂载——**header 徽标在首个 turn 前不可见是原生行为**（原生会话同样）。因此完整 `ExternalConfigModal` 首轮前不可达；mode 类别已由 composer chip 覆盖，其它类别等首个 turn 后从 header 齿轮进入。

### 4.4 Composer permission/plan chips 的隐藏（结构相关 CSS）

`conversation.input.permission` 与 `conversation.input.plan` 是相邻的 single seats，不能被按会话返回空，也不能用 priority shadowing（那会同时影响原生会话）。当前实现把 Harness mode chip 放在 `conversation.input.left`；在 `InputBar` DOM 中，`<div class=modes>`（permission + plan）后一个兄弟就是 `[data-slot='conversation.input.left']` anchor，因此插件样式用：

```css
*:has(+ [data-slot='conversation.input.left'] .modeSelect) {
  display: none !important;
}
```

`.modeSelect` 是插件自己的 CSS-module 类，绝不引用上游 hash class。该选择器只在我们的 chip 存在（外部会话且 harness 报告 mode option）时命中；原生会话里组件返回 `null`，permission/plan 不受影响。**已知限制**：这依赖上游 composer 的 DOM 结构；若未来 slot renderer 或 InputBar 改变兄弟关系，选择器会失配，结果是两组 chips 同时可见，而不是破坏任一会话。

- 「Unsupported」提示：`steer`/`inject`/`fork`/`model.select` 的 UNSUPPORTED 错误沿 Remote/cordis 返回，原生错误面（promptError、RemoteError toast）已能呈现；需要更显式的常驻提示时用 header chip。

---

## 5. 会话创建 UI

- `ctx.uiWorkspace`（`dsh-client-ui-workspace@0.3.0-rc.4:src/client/navigation.ts:175`，`super(ctx,'uiWorkspace')` :208）对客户端插件公开：`openSession(target: SessionTarget)`（接口 `:47`，实现在 `:309-311` → `replaceMain(target,…,'reveal')`）、`startSession`（`:373`）、`openWorkspace`/`connectWorkspace`（`:224-226`）/`forkSession`/`archiveSession`/`pickDirectory`/`whenAccess`。
- `SessionTarget = {sessionId, subagentAddress?}`——**我们的 `createExternalSession` 返回的 sessionId 与原生会话同构**，`uiWorkspace.openSession({sessionId})` 直接可用（会话列表/侧边栏也自动出现，无需额外注册）。
- 独立「New external session」入口在 Phase B 已**移除**：创建走原生新建会话与模型 picker（选择虚拟 `<runtime>/<model>` 时 host 侧 promotion 把 blank 原生会话换成 ExternalAgent 会话）。历史上的候选 slot（`conversation.hero.options`、`sidebar.footer.action` 等）仍可用，但当前实现不采用。
- 本插件的软依赖处理：`uiWorkspace` **不经 inject 声明**，而是 `ctx.get` 读取——无 workspace UI 的 composition 里 chat 节点照常挂载、导航能力降级为诚实提示（`packages/plugin/src/client/index.ts:84` inject 列表与头注释）。

---

## 6. 客户端插件打包与 Remote 调用

### 6.1 lib/client.js 与发现机制（已有事实，复核一致）

- `packages/plugin/package.json`：`exports['./client'] → lib/client.js`；`dsh.client` 清单声明 `platform:'web'` 与 inject 列表。
- `tsdown.config.ts`：client 以 **CJS closure factory** 产出 `window.__ModuleLoader__.load({id, factory})`；`CLIENT_EXTERNALS` = react、react/jsx-runtime、react-dom(+client)、cordis、dsh-client-store、dsh-client-ui-slots、dsh-client-ui-primitives——**其余全部内联**。React/JSX 运行时与宿主共享同一实例（external），自定义组件可正常用 JSX。
- 裸包名 loader 行（`cordis.patch.yml` 第三行）是 client-module 扫描的唯一入口（AGENTS.md 不变量 1）。

### 6.2 Remote namespace 的消费方式

Host 侧：`ExternalAgentRuntimeRemoteService extends TypertRemoteService`（`packages/adapter-dsh/src/remote.ts:97`，`namespace:'externalAgentRuntime'`），方法用 `@Remote('name')` 标注；`TypertRemoteService`/`bindTypertRemote`/`@Remote` 在 `dsh-typert-protocol@0.3.0-rc.4:src/index.ts:250-264,236-247,282-317`。

**wire 契约（source-mode）**：gateway host 侧扫 `ctx.reflect.props` 收集 service 定义（`dsh-api-gateway@0.3.0-rc.4:src/index.ts:380-394`），`resolveSrcDescriptor`（`:868-894`）用 `methodParameterNames` **解析方法 `Function.prototype.toString` 的形参名**作为 wire 参数名（`wire:name`，`source:'json'`，`codec:{mode:'src-json'}`），`result` 同为 src-json；**只有字面名为 `signal` 的末位形参才注册 cancellation**。严格生成定义优先：`ctx.typert.local.get(endpoint)` 命中即用（`:856-865`）；`endpointOf` 在 `:1512`。typet loader 校验配置包的 `./typert` export（`TYPERT_HOST_EXPORT = './typert'`）。

→ 形参规范化**已完成**：`remote.ts` 全部方法现为 `(request, signal)`（历史 `_request`/`_signal` 已改名），wire 面整齐为 `{request:…}` + 全方法取消。
→ host lane 进程内直调之外的**真实 `/api` wire 路径已经 M5 浏览器 E2E 覆盖**（`tests/e2e/`）。

客户端消费方式（按推荐排序）：

1. **裸 RPC（本插件采用，零新依赖）**：`ctx.connection.rpc.call('/api', 'externalAgentRuntime/<method>', {args:{request:{…}}}, signal?)` → `ConnectionRpcResult<T> = {ok:true,value}|{ok:false,error:{code,message,details}}`（`dsh-client-connection@0.3.0-rc.4:src/rpc.ts:26-28`；`createWebConnectionRpc` 的 `call(channel, endpoint, payload, signal)` 在 `src/client/rpc.ts:28-63`；endpoint 即 `namespace/method`）。本插件的 typed 封装即此模式：`packages/plugin/src/client/rpc.ts`（`createExternalAgentClient(connection.rpc)`）。
2. **自装 contribution（其他插件也要用 typed namespace 时）**：`ctx.remote.$mount(contribution)`（`dsh-api-gateway@0.3.0-rc.4:src/client/index.ts:216-224`）；**每个参数 codec 必须 strict**（`requireStrictInputs` `:805-809`）→ 需要 zod schema。mount 后 namespace 同时作为 `remote.externalAgentRuntime` cordis 服务存在（`remoteServiceKey` `:767-769`），别的客户端插件可 `inject:['remote.externalAgentRuntime']`。**M5 非必需**。
3. `ctx.remote.$on` 只用于转发事件白名单内的事件（§3.2），与本 namespace 无关。

### 6.3 React / JSX 约束

- react、react-dom、react/jsx-runtime 均为 `CLIENT_EXTERNALS` → 与原生 client 共享同一 React 实例与 JSX runtime；自定义组件可用标准 JSX + hooks。`dsh-client-ui-primitives`/`dsh-client-ui-slots` 同为 external，可直接复用原生 UI 原语。
- locale：`ctx.locale.register(NS, {zh,en,…})` + slot `locale:NS`（goal/approval/本插件同例）提供命名空间化文案；`PropsLocale` 自动注入 `t`。

---

## 7. 浏览器 E2E 可行性

- **web profile 可服务浏览器**：`bootWebHost`（`tests/integration/support/host.ts`）`runProfile({profile:'web', args:['--no-open','--port','0','--host','127.0.0.1']})` 进程内启动完整 web 组合（dsh-base + dsh-web patch：frontend dist 服务 + glue）。`--port 0` → OS 分配；`WebServer.getOrigin()`（`dsh-host-webserver@0.3.0-rc.4:src/index.ts:505`；类在 `:432`，包路径已迁至上游 `packages/host/webserver`）返回 `http://127.0.0.1:<port>`。web 客户端模块扫描读 loader 行的 `dsh.client` → 我们的 `lib/client.js` 会进浏览器图。
- **Playwright**：`@playwright/test` 已在 devDependencies（`test:e2e` lane，opt-in）；浏览器二进制经 `pnpm exec playwright install chromium` 或本机缓存。
- **E2E 流程（已实现）**：`bootWebHost`（scratch $DSH_HOME + plugin + fixture）→ `ctx.webServer.getOrigin()` → 浏览器打开 origin → 原生新建会话 → 模型 picker 选虚拟 `<runtime>/<model>` → composer 输入 prompt → 断言：Harness 徽标/状态点、composer mode chip 与 chat rows 出现，turn/end 后状态回 idle；再测 cancel、permission waterfall（fixture 发 permission request → 原生 ApprovalPanel 出现 → 点击 → runtime 收到 outcome）、重连（断网恢复 → 窗口 replace 后节点重建）、设置页 runtime CRUD。

---

## 8. 可行性分类与已落地设计

### 8.1 逐项分类（rc.4 重核后维持原结论）

| 需求                                | 分类                                             | 落地设计                                                                                                                                                       | 风险/备注                                                                                               |
| ----------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Agent/runtime 选择 + 外部会话创建   | ✅ FEASIBLE（原生 picker promotion）             | 原生新建会话 + 虚拟 `<runtime>/<model>` picker 路由 → host promotion 换出 ExternalAgent                                                                        | 独立创建入口已移除（Phase B）                                                                           |
| 原生 composer 提交/停止/队列        | ✅ FEASIBLE（原生，零工作）                      | 不动；prompt/cancel/updateQueue 已通                                                                                                                           | model 选择器残留见 §4.2                                                                                 |
| 助手消息 + reasoning 展示           | ✅ FEASIBLE（plugin-owned 节点）                 | `ConversationNodeDefinition` 匹配 `plugin:…` record → `ChatNodeDataMap` merge → `conversation.chat.node` keyed 渲染（`external-message`/`external-reasoning`） | delta 在 start/update 聚合；TS 窄化 plugin 事件类型                                                     |
| 外部 tool call/result               | ✅ FEASIBLE（plugin-owned 节点）                 | `tool.observed` record → `external-tool` 节点卡片                                                                                                              | **不能复用** `tool.call.toolview`（原生 tool/call 管线）；自绘卡片                                      |
| Diff & terminal 输出                | ✅ FEASIBLE（plugin-owned 渲染）                 | tool.observed 的 content 在自定义节点内渲染，几何与 token 逐一复制原生行                                                                                       | 复用公开原语 `DiffBlock`/`TerminalBlock`；原生 ToolRow 卡片模型绑原生事件类型，不可复用                 |
| Permission 请求                     | ✅ FEASIBLE（**原生 approval waterfall**）       | host：runtime permission → `ctx.approval.request({agent:externalAgent,…})`（需 open turn ✓）→ 原生 ApprovalPanel → outcome → runtime respond                   | `'never'` policy 自动 rejected（正确语义）；turn 外请求会抛错需兜底                                     |
| Plan 展示                           | ✅ FEASIBLE（plugin-owned 节点）                 | plan record → `external-plan` 节点                                                                                                                             | 原生 plan 卡绑 plan 事件，不可复用                                                                      |
| Config options（model/mode/effort） | ✅ FEASIBLE（plugin-owned slot UI + projection） | model/effort 走原生 picker（虚拟路由）；mode 走 `conversation.input.left` chip；完整分组走 header 徽标齿轮 → `ExternalConfigModal` → `setConfigOption`         | `conversation.input.model.options` 对无当前选择会话不可达（§4.2）；permission/plan 隐藏依赖 §4.4 的 CSS |
| 状态/错误/Unsupported 提示          | ✅ FEASIBLE（plugin-owned slot UI）              | header actions 徽标+状态点、input.left chip、`external-notice` turn/runtime 节点                                                                               | UNSUPPORTED 错误本身原生可呈现                                                                          |
| 历史 replay                         | ✅ FEASIBLE（同节点路径）                        | plugin record 在历史分页全量下发（§1.5）→ 节点定义从头折叠重建                                                                                                 | 重连/刷新天然一致（事件溯源）                                                                           |
| Client reconnect                    | ✅ FEASIBLE（原生）                              | MutableSessionEventSource replace/prepend/append/**settle-assistant** + 控制流重连；节点定义是纯事件函数                                                       | 无额外工作；E2E 覆盖断言                                                                                |
| Runtime 管理 GUI                    | ✅ FEASIBLE（settings slot）                     | `settings.section` + `settings.section.icon`（runtime CRUD/probe/discover）                                                                                    | —                                                                                                       |

### 8.2 已实现架构（现状速览）

1. **Host 侧**：permission 走 `ctx.approval.request`；`externalAgentRuntime` Remote namespace（参数已规范化 `request`/`signal`）；promotion/handoff 由集成服务承接。
2. **Client 侧**（`packages/plugin/src/client/`）：inject `slots, locale, connection, sessions, uiConversation`（`uiWorkspace` 经 `ctx.get` 软读取）；裸 RPC typed helper；六个 `ConversationNodeDefinition` + `ChatNodeDataMap` merge + keyed 渲染器；header/input/settings 各 slot 表面。
3. **E2E**：`pnpm test:e2e`（opt-in）——`bootWebHost` + playwright 驱动真实浏览器走 §7 流程。

### 8.3 风险与已知限制（诚实清单）

- **已验证结论（M5b）**：① `externalAgentRuntime` namespace 真实 wire 可达（浏览器 E2E）；② `approval/request` waterfall 对 ExternalAgent 端到端转发+应答成功；③ plugin record 在 chat 装配中 `match` 的投递形态符合预期；④ ModelSelect pane 机制（§4.2）；⑤ `ui-settings-models` 的 `credentialOnboarding` 可通过 cordis patch overlay 关闭（`tests/e2e/support.ts` `E2E_OVERLAY_TAIL`）。
- **已知限制（记录不修）**：model 选择器无按会话隐藏 seam；原生 ToolRow 卡片模型不可复用（diff/terminal 走公开原语，行几何自行复制）；自定义 cordis 事件不能上 wire（白名单宿主所有）→ 一切推送走 record/projection；`appendPluginRecord` 的「仅 experimental」上游策略约束已由 ADR-0007 接受。
- **flow-gap 耦合（记录不修）**：`--dsh-chat-flow-gap` 是原生 ChatView 的未公开自定义属性（`@property` 注册，兄弟行 `margin-top` 消费）。插件节点（`external-message` 12px 回复间距、cancelled 标记 16px 正文间距）通过 `:where()` 零优先级规则写入该变量，刻意让原生 16px/0px 规则在任何重叠处获胜；上游若改名或改消费方式，外部节点间距静默退化但不破版。
- rc.4 相对 rc.5 的客户端漂移要点：`conversation.chat.node` 等 slot 名称未变；`registerFallback` 独立注册位（§1.3）；`conversation.input.model` 新增 keyed `pane` 子槽与 detail-pane 机制（§4.2）；slot 注册新增 `priority` 阴影排序（§2.4）；approval composer 条目改 `select`+`priority` chain（§3.3）；`MutableSessionEventSource` 新增 `settleAssistant`（§1.2）。

---

## 附：留待后续确认的边角

- `ChatConversationViewNode.location` 对「无 turn 边界」record（turn 外的 notice/usage）的取值约定——本插件目前用 `contextLocation` 回退 `{kind:'unresolved'}`；
- `conversation.view` 页签的 `options.id/label` 注册面（`ConvViewOwnerProps`）具体字段（当前未使用，属于降级备选）；
- zod exact pin（若走 typed contribution）与 `dsh-typert-generator` 上游可用性；
- `dsh-client-ui-primitives` 导出面（自定义组件可复用的原语清单——本插件已用其中若干，按需逐个核对）。
