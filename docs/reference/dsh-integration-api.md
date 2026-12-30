# DSH 集成 API 事实备忘

本文是 DSH Integration 的事实依据：对 DSH `0.3.0-rc.4` 逐条核对公开 API 与内部实现，为 [ADR-0004](../decisions/ADR-0004-dsh-integration-plugin-owned-external-agent.md) 决策 2–5 及后续 M3–M6 实现的可行性结论提供证据。上游接缝的宏观结论见 [dsh-upstream-seams.md](./dsh-upstream-seams.md)；本文只补充其未覆盖的精确签名、调用点与事务细节。

**证据等级与版本**：本文全部事实均为**静态源码**，于 2026-12-20 在上游仓库 `dsh-v0.3.0-rc.4` tag 的源码树（git tarball）中逐条重核——这是 ADR-0013 之后插件的唯一支持基线。早期版本基于 `0.2.2-rc.5` 的调查记录已被本次重核全面替换；M3 实现的真实 Host 验证结果见 [dsh-upstream-seams.md §8](./dsh-upstream-seams.md) 与 [DSH Integration](../architecture/dsh-integration.md) §7。

**引用约定**：`包名@0.3.0-rc.4:路径:行号`。包名省略 `@deepseek-ai/` 前缀（如 `dsh-agent` = `@deepseek-ai/dsh-agent`）；路径为包内 `src/…` 相对路径（上游仓库包目录与 npm tarball 内部布局一致，如 `dsh-agent` 位于 `packages/core/agent/`）。cordis 为 `cordis@4.2.1`。生产代码只能经包入口（`.` / `./types` / `./fork` / `./surface` 等 `exports`）导入——发布 tarball 不携带 `src/`，本文路径仅用于在上游仓库中定位事实。

**包来源**：`dsh-agent`、`dsh-agent-loop`、`dsh-session`、`dsh-session-store`、`dsh-session-data`、`dsh-session-persistence(-jsonl)`、`dsh-session-projection`、`dsh-session-query`、`dsh-api-session-controller`、`dsh-api-settings-controller`、`dsh-api-gateway`、`dsh-api-remotes`、`dsh-typert-protocol`、`dsh-user-approval`、`dsh-storage*`、`dsh-base`、`dsh-client-ui-*` 等全部按 `0.3.0-rc.4` 上游树核对；运行时消费面为宿主安装树 `node_modules/.pnpm/@deepseek-ai+<pkg>@0.3.0-rc.4_*/node_modules/@deepseek-ai/<pkg>/`（经 peer 单份共享）。

## 1. Agent 合同

**静态源码**。`Agent` 基础接口只有身份：`{ readonly id: SessionId }`（`dsh-agent@0.3.0-rc.4:src/types.ts:16-19`）。完整运行时面由 `declare module './types.ts'` 在 `dsh-agent@0.3.0-rc.4:src/runtime-types.ts` 中**合并为必填成员**（无可选标记）：

| 成员             | 签名                                                                                                                                 | 出处                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `options`        | `readonly options: AgentOptions`（`{provider?, model?, reasoningEffort?, maxTokens?}`；路由字段允许 live accessor，step 准备时取值） | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:32-41,193` |
| `session`        | `readonly session: Session`（日志即持久事实源）                                                                                      | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:195`       |
| `model`          | `readonly model: Model`                                                                                                              | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:197`       |
| `inbox`          | `readonly inbox: Inbox`                                                                                                              | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:199`       |
| `status`         | `readonly status: AgentStatus`（`'idle' \| 'running'`）                                                                              | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:136,201`   |
| `ctx`            | `readonly ctx: Context`（agent 作用域；随 dispose 回收）                                                                             | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:203`       |
| `cancel`         | `cancel(cause: AgentCancelCause, options?: CancelOptions): void`                                                                     | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:213`       |
| `whenIdle`       | `whenIdle(): Promise<void>`（当前整体活动静默后 resolve）                                                                            | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:221`       |
| `runMaintenance` | `runMaintenance<T>(task: (signal) => Promise<T>): Promise<T>`（忙时**同步**抛错）                                                    | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:232`       |
| `send`           | `send(message: UserMessage, target: InboxTarget, wakeup: boolean): void`                                                             | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:245`       |
| `followup`       | `followup(message: UserMessage): void`（排一个独立 follow-up turn 并唤醒 driver）                                                    | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:252`       |
| `steer`          | `steer(message: UserMessage): void`（提交给最近 step；idle driver 会开 turn）                                                        | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:261`       |
| `inject`         | `inject(message: UserMessage): void`（不唤醒的 next-pre-step 上下文）                                                                | `dsh-agent@0.3.0-rc.4:src/runtime-types.ts:271`       |

支撑类型：

- `AgentCancelCause` = `{kind:'user'} | {kind:'parent'} | {kind:'hook',reason} | {kind:'disposed'}`（`dsh-session@0.3.0-rc.4:src/types.ts:189-193`）；`CancelOptions.keepInbox` 保留待处理输入且不记 canceled splice（`dsh-agent@0.3.0-rc.4:src/runtime-types.ts:44-51`）。
- `Model` = `{ current(): Readonly<ModelSelection>|undefined; select(selection): void }`（`dsh-agent@0.3.0-rc.4:src/runtime-types.ts:54-72`）。`select()` 语义：「追加使用 Session 既有持久化与失败保证」（:68）；实现 `AgentModel.select()` 去重后 `session.append('model/selection', …)`（`dsh-agent@0.3.0-rc.4:src/model-selection.ts:113-116`）。`AgentModel` 是**公开导出类**，构造函数 `(readState, session, options)`（:98-103；经 `dsh-agent@0.3.0-rc.4:src/index.ts:23` 导出）——非 loop 的 agent 可以自行构造；`modelSelectionProjectionDefinition`（key `'modelSelection'`，stateVersion 3，fold `model/selection`→pending、`request/header`→lastUsed）同为公开导出（`dsh-agent@0.3.0-rc.4:src/model-selection.ts:73-75`）。`installModelSelection(agentCtx)` 返回 disposer，在 agent setup scope 注册 `agent/pre-step` 监听补 model-switch notice（:160-181）。
- `Inbox` = `{ nextTurn, nextStep }` 只读数组 + `clear()/append(target,msg)/prepend(target,msg)/replace(messageId,msg)→bool/remove(messageId,msg)→bool/splice(target,start,deleteCount,inserted)→UserMessage[]`（`dsh-agent@0.3.0-rc.4:src/runtime-types.ts:75-127`）。splice「应用标准 splice 语义并持久记录规范化结果」（:114）。
- Inbox 的持久载体是 session 事件 `agent/inbox/spliced` `{target,start,removedCount?,inserted:UserMessage[],outcome?:'canceled'}`（经 `SessionEventMap` 声明合并，`dsh-agent@0.3.0-rc.4:src/types.ts:110`；driver 在 `dsh-agent-loop@0.3.0-rc.4:src/inbox.ts:223` 追加）；投影键 `inbox`（`InboxWireState`）经 `SessionProjectionMap` 合并（`dsh-agent@0.3.0-rc.4:src/types.ts:43-57`）。进程内还有作用域事件 `agent/inbox/inserted|claimed|discarded`（`dsh-agent@0.3.0-rc.4:src/runtime-types.ts:318-340`）。
- `status` 取值 `'idle'|'running'`（`dsh-agent@0.3.0-rc.4:src/runtime-types.ts:136`）；disposal 不产生第三种状态。
- `SessionStartSource` = `'startup'|'resume'|'clear'|'compact'`（`dsh-agent@0.3.0-rc.4:src/runtime-types.ts:152`）。

`ctx` 铸造：agent 作用域 Context 由 factory 在 unpublished setup 期间铸造——`initializeAgent` 在 `ownerCtx.effect` 中构造 `ReactLoopAgent`（`dsh-agent-loop@0.3.0-rc.4:src/index.ts:342-365`），setup 回调收到 `(agent.ctx, agent)`（:403），注册经 `agentCtx` 的 effect 归属。`Scoped<Agent>` 由 `scopeTarget(agent, agent)` 产生（`dsh-agent@0.3.0-rc.4:src/index.ts:546` 附近，`enter` 内），所有 agent 事件以它为 `this` 做 scope 过滤。

Session controller 对 `Agent` 的实际调用点（`dsh-api-session-controller@0.3.0-rc.4`）：

- `dsh-api-session-controller@0.3.0-rc.4:src/agent.ts`：`ctx.agents.get` 判活（:168,:193,:277,:309,:334）；`agent.session`、`session.header.origin==='subagent'` 所有权判定（:98-100,:305,:335,:355）；`ctx.agents.resume`（:313-317,:367-371）。
- `dsh-api-session-controller@0.3.0-rc.4:src/commands.ts`：`agent.followup`/`agent.steer`（:399-400）；`agent.model.current`/`select`（:175,:178）；`agent.inbox.nextTurn/nextStep/replace/remove`（:478-484,:525,:531）；`agent.status`（:492,:142）；`agent.cancel({kind:'user'},{keepInbox:true})`（:566）；`agent.whenIdle`（`dsh-api-session-controller@0.3.0-rc.4:src/state/controller.ts:202`）；`agent.runMaintenance`（commands.ts:351,:476）；`agent.session.seq/isOwnSeq/append`（:323,:348,:398,:479；`dsh-api-session-controller@0.3.0-rc.4:src/agent.ts:140`）。
- typert 解析：`lookups 'agent'`/`'session'`、`contexts 'agent'` 都经 `resolveAgent` 返回 `agent`/`agent.session`/`agent.ctx`（`dsh-api-session-controller@0.3.0-rc.4:src/agent.ts:128-145`）；`ctx.agents.turnBoundaryOf(session)` 是 registry 公开方法（`dsh-agent@0.3.0-rc.4:src/index.ts:344-346`，被 `dsh-api-session-controller@0.3.0-rc.4:src/agent.ts:421` 用于 `isBlank`）。

## 2. AgentLoop create/resume 事务

**静态源码**。`AgentLoop`（`dsh-agent-loop@0.3.0-rc.4:src/index.ts:290`，`export default AgentLoop`）实现 `AgentFactory`。0.3.0 起事务改经 `ctx.sessionData`（`dsh-session-data`）+ `sessions.prepare(data, {mode})`——**持久化句柄获取、stored log 读取、interrupted-turn 修复全部移入 `SessionDataService.create/open`**，loop 自身不再触碰 `sessionPersistence`。

### createAgent（`dsh-agent-loop@0.3.0-rc.4:src/index.ts:478-512`）

1. `createStoredSession(id, meta, options)` → `this.runtime.ctx.sessionData.create(id, meta, options)`（:456-462,:484）取得**写所有权 SessionData**——create 时持久化层已存储 header 与 constructor seed；`signal` 时经 `raceAbortCall` 包裹，取消后关闭迟到 data（:485-490）。
2. `sessions.prepare(data, {mode:'create'})`（:494）得到**未进入、只读**的 Session；`SessionPreparation.create` 包裹（:499；`dsh-session-store@0.3.0-rc.4:src/preparation.ts`）。
3. `initializeAgent(ownerCtx, {session, data, agentOptions, setup, signal, source:'startup'})`（:501-508）。

### createFromData（`dsh-agent-loop@0.3.0-rc.4:src/index.ts:521-546`）

调用方交付**可写、且没有任何 Session 由其构造**的 `SessionData`；`sessions.prepare(data, {mode: options.mode})`（:526，`mode: 'create' | 'restore'`，`dsh-agent@0.3.0-rc.4:src/index.ts:171`）；restore 模式先 flush（:528）；`source` 依 mode 取 `'startup'|'resume'`（:540）。**fork 出的子 session 正是经此入口创建**（`dsh-api-session-controller@0.3.0-rc.4:src/commands.ts:313-317`）。

### resume（`dsh-agent-loop@0.3.0-rc.4:src/index.ts:554-560` → `resumeWith` :563-619）

1. `ctx.get('sessionPersistence')` 缺失即抛 `'cannot resume: session persistence is not configured'`（:555-558）。
2. `sessionData.open(id, {mode:'write', signal: fused})` **先取写所有权**（:587-592；注释 :585-586「Taking write ownership FIRST excludes a concurrent resume」）。
3. **stored log 读取、interrupted final turn 修复合成 closers、closers 落盘全部发生在 `SessionDataService.open` 内部**（:593-595 注释；persisted 实现 `@deepseek-ai/dsh-session-data-persisted`）——`interruptedTurnClosers` 仍是公开导出（`dsh-session@0.3.0-rc.4:src/index.ts:27`，实现在 `dsh-session@0.3.0-rc.4:src/repair.ts:209-211`），插件自建事务可复用同一修复逻辑。
4. `sessions.prepare(data, {mode:'restore'})`（:596）→ `appendUnstoredSuffix`（:597，即 `data.flush()`，:468-470）。
5. data 所有权移交 `initializeAgent`（:603-604）→ `source:'resume'`（:611）。失败路径 `preparation[Symbol.dispose]()` + `data.close()`（:613-616）。

### initializeAgent 公告序列（`dsh-agent-loop@0.3.0-rc.4:src/index.ts:391-423`）

在 `agent.runMaintenance` 内：

1. `appendUnstoredSuffix(data)`（:395）→ `agent.ctx.sessions.enter(session)`（:397）→ `agent.ctx.sessions.announce(session)`（:398）；
2. `agent.inbox.restoreInterrupted()`（:401）→ `setup?.(agent.ctx, agent)`（:403）→ `setupCommit?.commit()`（:405）；
3. `loopCtx.agents.enter(agent)`（:409）→ `await loopCtx.agents.announce(agent, source, abort.signal)`（:410）→ `ready=true`（:412）。

注释确认 live 持久化路由：「The mounted backend routes announced live events into the active write handle by session id」（:407-408）。任一步失败：`agent.cancel({kind:'disposed'},{keepInbox:true})`（:417）→ 外层 `dispose()`（:424-429）→ 重抛。

teardown 逆序（:280-315）：`machine.cancel({kind:'disposed'},{keepInbox:!ready})`（:284）→ `machine.whenIdle()`（:289）→ `machine.scope.dispose()`（:295）→ `data.close()`（:304，close 排空已路由进句柄的事件；后端 live 监听须在 driver 关闭期间保持挂载，:299-302）→ `detachAgent?.()`/`detachSession?.()`（:309-310）→ `untrack()`（:312）→ 聚合失败抛出（:314）。

### 事务中插件可直接调用的公开符号

| 步骤            | 公开符号                                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 写所有权 data   | `ctx.sessionData.create(id, meta?, options?)` / `ctx.sessionData.open(id, {mode:'write'                                                                                    | 'read', signal?})`（`dsh-session-data@0.3.0-rc.4:src/data.ts:524-549,584,594`） |
| prepare         | `ctx.sessions.prepare(data, {mode})`（`dsh-session-store@0.3.0-rc.4:src/index.ts:656-662`；`SessionConstructionOptions` 在 `dsh-session@0.3.0-rc.4:src/types.ts:177-180`） |
| preparation     | `SessionPreparation.create`（`dsh-session-store@0.3.0-rc.4:src/preparation.ts:39`）                                                                                        |
| closers         | `interruptedTurnClosers`（`dsh-session@0.3.0-rc.4:src/index.ts:27`）——**通常不需手动调用**，`sessionData.open` 已在内部修复并落盘                                          |
| 进入/公告       | `ctx.sessions.enter/announce`（`dsh-session-store@0.3.0-rc.4:src/index.ts:664-697,711-740`）                                                                               |
| flush           | `data.flush()`（`dsh-session-data@0.3.0-rc.4:src/data.ts:247`）                                                                                                            |
| agent 进入/公告 | `ctx.agents.enter/announce`（`dsh-agent@0.3.0-rc.4:src/index.ts:542,619`）                                                                                                 |
| setup           | `AgentSetup`/`AgentSetupCommit`（`dsh-agent@0.3.0-rc.4:src/index.ts:40-57`）                                                                                               |

需要受限/内部符号的步骤：driver 本体 `ReactLoopAgent`、`initializeAgent`、`resumeWith` 均为 `dsh-agent-loop` 模块私有（`dsh-agent-loop@0.3.0-rc.4:src/index.ts:343,391,563`），**不可复用**——插件必须自实现等价事务，且不能复用 loop 的 inbox/driver（这正是 ExternalAgent 的定位）。`turnBoundaryOf` 在 `ctx.agents` 上是公开的（`dsh-agent@0.3.0-rc.4:src/index.ts:344-346`）。

### 事件写入归属

- 创建/恢复事务本身只追加：`sessionData.open` 内部的 interrupted-turn closers（`turn/end` reason `'interrupted'`）与 setup 期间任何 append（如 controller 的 `agent-preset/selected`，`dsh-api-session-controller@0.3.0-rc.4:src/agent.ts:413`）。
- `turn/start {turn}`、`step/start|end {turn,step}`、`turn/end {turn,reason}`、`user/message`、`assistant/message`、`request/header`、`request/context`、`agent/inbox/spliced` 由 **loop driver** 在 turn/step 期间追加。
- `model/selection` 由 `AgentModel.select()` 或等价 append 写入（`dsh-agent@0.3.0-rc.4:src/model-selection.ts:113-116`）。
- 持久化路由：jsonl 后端在 `ctx.on('session/event')`/`'session/flush'`/`'session/disposed'` 把已公告 live 事件按 session id 路由进写句柄缓冲（`dsh-session-persistence-jsonl@0.3.0-rc.4:src/storage.ts:562-575`；缓冲 `enqueueLive` :278，`drainLive` :292）。**插件自建事务只要 data 由 `sessionData.create/open({mode:'write'})` 取得，live 事件自动落盘**——前提是 session 已 `announce`（`session/event` 只在公告后派发）。

### `sessionData` 的 flush 边界（关键合同）

`SessionData`（`dsh-session-data@0.3.0-rc.4:src/data.ts:233-255`）的 `append`/`flush`/`close` 合同：flush 只应在**把 data 交给 Session Store / 进入 Session 之前**驱动 buffered seed/marker/recovery 事件落盘（:240-246 注释）；一旦 live，持久化写入直接走 `session/event` 路由，此时再调 `flush()` 会**重复写事件**。ExternalAgent 事务遵守同一边界：公告前 flush 一次，公告后不再 flush（`session/flush` checkpoint 由 `ctx.sessions.flush` 另行驱动，store.ts:62-70）。

## 3. AgentRegistry

**静态源码**。`AgentRegistry extends Service` 为 `ctx.agents`（`dsh-agent@0.3.0-rc.4:src/index.ts`；`turnBoundaryOf` 公开方法 :344-346）。

- `create(options)`/`resume(options)`/`createFromData(data, options)`（:454,:473,:489）只 `Reflect.apply` 委托给 `setFactory` 注册的单个 Factory；无 factory 抛 `NO_FACTORY_MESSAGE`。对应 factory 接口方法为 `createAgent(ownerCtx, options)`/`resume(ownerCtx, options)`/`createFromData(ownerCtx, data, options)`（`dsh-agent@0.3.0-rc.4:src/index.ts:226,238,249`）。`createFromData` 无 factory 时会代关闭交付的 data（:493-497）。
- `register(agent)`（:523-531）：`ctx.effect` 生成器 `yield enter(agent)` → `await announce(agent,'startup')`，返回 effect disposer；重复 id 或 serial `agent/created` 监听器失败会 reject。
- `enter(agent)`（:542-）：`agent.id===agent.session.id` 校验 → `store.has` 冲突抛 `'already registered'` → 插入 `{announced:false,announcing:false,detachRequested:false}` → 返回幂等 detach 闭包（announcing 期间 detach 被推迟）。
- `announce(agent, source, signal?)`（:619-）：精确条目校验 → 已公告/公告中抛错 → **先置 `announcing=true; announced=true` 再 dispatch** → `await ctx.serial(entry.carrier,'agent/created',{agent,source,signal?})` → finally 复位并执行推迟 detach。
- `get(id)`（:648）、`list()`（:656）。
- **非 factory agent 的移除路径**：公开原语只有 `enter()` 返回的 detach 闭包与 `register()` 的 effect disposer；registry **没有** `unregister`/`remove` 方法。`AgentHandle.dispose()` 由 factory 持有（loop 的 dispose 即 teardown）。`ctx.agents.register` 适合「已构造 agent 登记」但仍要求 agent 自带 `session`——session 必须先经 `sessions.prepare/enter/announce`。
- `agent/created` 事件：`@mode serial`，payload `{agent, source: SessionStartSource, signal?}`，`this: Scoped<Agent>`（`dsh-agent@0.3.0-rc.4:src/runtime-types.ts:291`）。cordis `ctx.serial` 依序 await 监听器、首个 bail 值返回、监听器异常向上传播。
- `agent/disposed`：`@mode emit`，payload `{agent}`（`dsh-agent@0.3.0-rc.4:src/runtime-types.ts:300`）；`emitDisposed` 逐监听器 try/catch 记 warn。`detachEntered` 在 `!entry.announced` 时**不发** `agent/disposed`；announce 在 dispatch 前已置 `announced=true`，故 serial 监听器中途抛错的 agent 仍会配对 `agent/disposed`。
- 回滚与持久日志：`agent/created` 监听器抛错 → `announce` reject → `initializeAgent` catch（`dsh-agent-loop@0.3.0-rc.4:src/index.ts:415-429`）→ `dispose()`/teardown 逆序清理（:280-315）→ `detachEntered` 删条目并发 `agent/disposed` → `detachSession` 使 session `detachEntered` 发 `session/disposed` → `data.close()` 落盘已写事件（:304）。resume 已在 `sessionData.open` 内部落盘的 closers **保留在持久日志中**（合法 `interrupted` turn/end，不破坏日志）；已 append 的 live 事件经 `session/event` 路由进句柄缓冲随 close 排空。serial 派发中「已通知的监听器看到了创建、随后看到销毁」由 `announced` 先置位保证。
- initiator ALS：`currentInitiator/requireInitiator/withInitiator/withoutInitiator`（`dsh-agent@0.3.0-rc.4:src/index.ts` 同文件）；`setFactory` 单次注册、disposer 清槽（:421-）。
- 构造时注册 typert lookups `'agent'`/`'session'`（`dsh-agent@0.3.0-rc.4:src/index.ts`；`dsh-session-store@0.3.0-rc.4:src/index.ts:628-637`）；`installTurnArchiveAdmission` 让 workspace 归档询问「该 session 是否有 running turn」。

## 4. Sessions 与持久化

**静态源码**。0.3.0 起 session 层拆为三个包：`dsh-session`（纯类型 + validation + repair + surface）、`dsh-session-store`（`Session` 实现与 `SessionStore` 服务）、`dsh-session-data`（数据层服务，桥接持久化）。

### SessionStore（`ctx.sessions`）

`SessionStore extends Service`（`dsh-session-store@0.3.0-rc.4:src/index.ts:608`）：

- `prepare(data, options)`（:656-662）：**签名已变为 `(data: SessionData, options: SessionConstructionOptions)`**——不再铸 id、不再组装 header（header 由 `sessionData.create` 写定）；构造 store 所有、未进入的 Session，重复 id 抛（:658），返回对象**在公告前只读**。`SessionConstructionOptions.mode: 'create'|'restore'`（`dsh-session@0.3.0-rc.4:src/types.ts:177-180`）。
- `enter(session)`（:664-697）：重复/已附着校验 → entry `announcement:'pending'` → 返回幂等 detach（dispatching/appending 期间推迟）。**写在 `announce` 完成前被禁用**。
- `announce(session)`（:711-740）：pending 校验 → `announcement='dispatching'` → `session/created` 回调同步抛错即否决并置 `'failed'`（:734-736；async 拒绝只记 warn :729-731）。失败后 session 保持只读且**不可重试**。
- `flush(session)`（:757-774）：`session/flush` 的 owner 入口，并行 await 所有监听器、首个拒绝上抛。
- 无 store 级 `remove`：离开 store 只有 `enter()` 返回的 detach 闭包；未使用的 preparation 经 `SessionPreparation[Symbol.dispose]` 释放。
- `registerMessageProjection(projection)`（:616-624）：message 投影注册，重复 type 抛错。
- 构造时注册 typert lookup `'session'`（:628-637），并经 `ctx.sessionData` 注册 `requestHeader`/`requestContext`/`toolHistory` 三个 state（:638-644）。

`Session`（`dsh-session-store@0.3.0-rc.4:src/index.ts:211`）：`append` 重载（:360,:367）对 surface 事件要求 `SurfaceIntent`（`surfaceOp`+`sourceEventSeqs`；`SurfaceEventType` 五类在 `dsh-session@0.3.0-rc.4:src/types.ts:439-447`）；data 须 lossless-JSON；**append 不可在 `session/event` 发布中重入**（:470 抛 `'session append cannot reenter while another append is being published'`）。`seq` getter（:352）；`isOwnSeq`（:348）；`snapshotEvents`/`ownEvents`/`eventAt` 为 **deprecated** 读面（:306,:345）；`requestHeader()/requestContext()/toolHistory()/deriveMessages()` 为增量 fold（:513,:534,:554,:573）。`ignorable?: true` 信封字段在 `dsh-session@0.3.0-rc.4:src/types.ts:516`，`surfaceOp`/`sourceEventSeqs` 对非 surface 事件为 `never`（:517-520）；格式注释明确 `ignorable` 只管未知事件**类型**的兼容，不管嵌套 payload 变化。

### appendPluginRecord / pluginRecordOf（0.3.0 起移至 session-store）

- `appendPluginRecord(session, type, data)`（`dsh-session-store@0.3.0-rc.4:src/index.ts:156-162`）：type 须匹配 `plugin:` 语法（`PLUGIN_RECORD_TYPE` 正则 :101；`assertPluginRecordEvent` :120 附近），记录强制 `ignorable:true`，**返回 `SessionSeq`**；未公告/非 store 所有 session 抛。
- `pluginRecordOf(event)`（:172-176）：只接受 `ignorable === true` 且 type 以 `plugin:` 开头的事件，否则返回 `undefined`。
- plugin 记录**不进 `SessionEventMap`**、永不进入 model-visible surface；不识别的读者按 `ignorable` 保留跳过；V3→V4 迁移把未知 ignorable V3 事件改名进 `plugin:` 命名空间。
- 上游文档仍限定「仅 `packages/experimental/` 生产源码可调用」——树外插件运行时可用但属受限依赖（ADR-0007 已记录）。

### SessionData 服务（`ctx.sessionData`）

`SessionDataService`（`dsh-session-data@0.3.0-rc.4:src/data.ts:385`；`Context.sessionData` 合并在 `dsh-session-data@0.3.0-rc.4:src/data.ts:15-18`）：

- `create(id, meta?, options?)`（重载 :524-549）：铸 header（`cwd/parentSession/isSeeded/origin/delegationDepth/agentPreset` 经 meta）、取写所有权、存储 header+seed，返回可写 `SessionData`。**`header.agentPreset` 是持久 header 字段**（preset 决定 session 的 tools 与 prompt，resume 必须恢复同一组合）。
- `open(id, options)`：**写开**（:584）关闭中断的最终 turn 并把 closers 存进日志；**读开**（:594）只在内存中关闭、且拒绝损坏的 stored log（`SESSION_DATA_CORRUPT` :258）。
- `SessionData`（:233-255）：`append`/`flush`/`close`/`readonlyView`；flush 边界见 §2 末。
- `ReadonlySessionData`（:160-230）：`header/inheritedEventCount/seq/isEmpty/persistedEventCount/readEvents/getState/getStates`，`fork(childId, options)`（:229）返回 `Promise<SessionData>`——fork 创建在 `buildForkCreation`（:317-350）。
- `register(stateDefinition)`（:412-466）+ `getState/getStates/getStatesFromCache`（:482,:492,:508-514）：**0.3.0 新增的数据驱动派生状态**——`turnBoundary`/`approvalState` 等投影改经此层，session-controller 的冷读经 `getStatesFromCache` 不恢复 agent。
- `validateSessionLog`（`dsh-session-store@0.3.0-rc.4:src/index.ts:52` 导出，实现 `src/validation.ts`）：先 `checkSessionLog`（`dsh-session@0.3.0-rc.4:src/validation.ts:498`）校验 header/envelope/sequence/inherited-cut，再经 `SurfaceManager` 重放事件校验 surface 迁移；**不重放内嵌 assistant 流**。`readSession` 用它（`dsh-session-query@0.3.0-rc.4:src/index.ts:203-217`）。

### 持久化契约与路由

- `validateStoredEvents(meta, events, location?)`（`dsh-session-persistence@0.3.0-rc.4:src/storage-contract.ts:69-104`）：未知且非 `ignorable` 类型 → 拒绝（:75）；`request/header` 带已退役的 `reason:'fallback'` → 明确拒绝；逐条 `adoptSessionEvent` 校验并冻结（:95），失败 → `SessionPersistenceCorruptionError`。另有 `assertVersion`（:46-53）、`materializeCreateHeader`（:112-121）、`materializeAppendBatch`（:131-137）、`assertContiguous`（:145-151）。
- `KNOWN_SESSION_EVENT_TYPES`：生成文件（`dsh-session@0.3.0-rc.4:src/known-event-types.ts`，`pnpm run gen-persistence-catalog` 再生成，勿手改），注释明确「下游（仓库外）插件事件按构造不在此列，`ignorable` 信封标记是兼容机制」；`MESSAGE_PROJECTION_EVENT_TYPES` 目前只含 `image/offload`。
- `ctx.sessionPersistence`（`dsh-session-persistence@0.3.0-rc.4`）：`create/open/flush/stat/list`——`stat(id)` 返回 snapshot（`header/formatStatus?/revision/eventCount?/sizeBytes?/location?`），**不读事件日志、不取写所有权**；write 开单写者。
- cordis 事件：`session/created`/`session/disposed`/`session/event`（均 `@mode emit`，`this:Scoped<Session>`）与 `session/flush`（`@mode parallel`）（`dsh-session@0.3.0-rc.4:src/index.ts:52,61,75,83`）。

## 5. Session Controller（原生 API）

**静态源码**。`dsh-api-session-controller@0.3.0-rc.4`：`SessionController extends TypertRemoteService`（`namespace: 'session'`，`dsh-api-session-controller@0.3.0-rc.4:src/index.ts:116`）持有 `ApiSessionAgentController`（`src/agent.ts:117`）、`SessionCommandController`、history/state/web/control 控制器。

### 解析与创建

- `resolveAgent(sessionId)` → `resolve`（agent.ts:165-211）：**先 `liveAgent`（`ctx.agents.get` + subagent 判定 :276-282）命中即返回，不触碰 factory**（:168）；否则 `resumes` Map 去重并发恢复（:175-179）→ `resume()` → `ctx.sessionQuery.observeSession` 观察（:287）→ `resumeObserved` → `ctx.agents.resume({resumeSessionId, agentOptions, setup})`（:315-319）。错误映射：not-found→`session/not-found`、subagent→`session/agent-busy`、`SessionAlreadyOwnedError`→`session/writer-held`、其他→`gateway/internal`（:186-209）。
- `createSession(request)`（:231-235）：无 `sessionId` → mint 新 id；有 `sessionId` → `inOrder` 按 id 串行 `claim`（:334-383）。`claim`：live → cwd 冲突检查 + `reuseLive`（blank + preset 可复用 :386-404）；无存储记录 → `createAgent`；有记录 → cwd/复用判定 → 可复用走 `agents.resume` + `reuseSetup`（blank 复核 :409 + `agent-preset/selected` append :413），不可复用 mint。`createAgent` canonicalize cwd 后 `ctx.agents.create({sessionId, agentOptions, meta:{cwd, agentPreset?}, setup})`（:439-454）。**native create 永远走原生 factory**。
- `composeAgent(presetId)`（:263-276）：无 `agentPresets` 服务 → setup 仅 `installModelSelection`；有 → `presets.resolve` + setup 内 `presets.mount(agentCtx, resolvedId)`。`agentOptions()` 用 `ctx.agentDefaultModel.currentSelection()` 的 live getter（:470-478）。
- `isBlank`（:420-423）调 `ctx.agents.turnBoundaryOf(session)`。agent-preset 错误：`agent-preset/no-default`（`dsh-agent-preset-registry@0.3.0-rc.4:src/index.ts:103` 附近）、`agent-preset/not-found`、`agent-preset/invalid`、`agent-preset/locked`（:408 附近，用 `owner.agents.turnBoundaryOf`）。

### Remote 方法全集（`@Remote` 装饰器，`dsh-api-session-controller@0.3.0-rc.4:src/index.ts`）

`list` :213、`search` :227、`create` :238、`selectModel` :248、`rename` :258、`fork` :270、`prompt` :281、`attachment` :313、`updateQueue` :323、`cancel` :333、`page`（deprecated）:345、`events` :356、`observeEvent`（stream）:367、`observeProjections`（stream）:378、`state` :389、`observeState`（stream）:400、`wait` :411、`follow`（stream）:423、`projections` :434、`control`（stream）:444。**0.2.2 的 `modelCatalog`/`openWorkspacePath`/`workspacePathApplications` 已移除**——模型 catalog 迁至 settings controller 的 `models` namespace：`ModelController`（`dsh-api-settings-controller@0.3.0-rc.4:src/models.ts:108`，`namespace 'models'` :113）的 `catalog()`（:143-146），catalog 形状 `{providers, defaults, updatedAt}`（:66-71）。

各方法对 Agent 的触达：`prompt` → `resolveAgent`（**冷会话先恢复**）→ `agent.followup`/`agent.steer`（`dsh-api-session-controller@0.3.0-rc.4:src/commands.ts:399-400`；queue/steer 交付），图像模态校验 :375-386，幂等扫 `agent/inbox/spliced`/`user/message` 的 rpcIds :417-439；`selectModel` → `resolveAgent` → `requireModel`（catalog 校验 :169,:442-447）+ `ctx.llm.resolveCallConfig`（:177）→ `agent.model.select(selected)`（:178）→ 后台保存默认失败只警告（:179）→ 失败包成 `session/model-unavailable`（:185-192）；`rename` → `resolveAgent` → `sessionTitle.rename`；`fork` → 观察源 → `data.fork` 派生（commands.ts:303）→ **`agents.createFromData`**（:313-317，fork 产物走原生 factory）；`updateQueue` → `agents.get` 未命中再 `resolveAgent`（冷恢复）→ `inbox.replace/remove` + `agent.steer`（:525,:531,:539-540）；`cancel` → **只 `ctx.agents.get`，冷会话不恢复**，直接 `session/not-found`（:554-560）→ 要求 live attached 普通 Agent → `agent.cancel({kind:'user'},{keepInbox:true})`（:566）；`state`/`observeState` → `agents.get` 命中给 live 态（`cursor=session.seq-1, active:true, queue=queueItems(inbox), running=status==='running'`），未命中走 `historyController.usingObservation` **被动观察不恢复**（`dsh-api-session-controller@0.3.0-rc.4:src/state/controller.ts:134-162`）；`wait` → live 时 `agent.whenIdle()` 竞速（:202 附近）；`list`/`search` → `listState` 只读持久层，**不恢复任何 agent**。

### 会话列表与外部 session 可见性

- `list()`：`ctx.sessionQuery.listSessions` 全量记录 → live 的 `ctx.sessions.get` 命中走 `summaryFor`（`agentAvailable`/`running`/`blank` 在 `dsh-api-session-controller@0.3.0-rc.4:src/list.ts:90-103`），其余 `header.cwd!==undefined` 的冷记录走 `summarizeCold`（:145-159）。冷行投影经 `getStatesFromCache`/`getProjectionsFromCache`。**外部 session 只要 `meta.cwd` 在创建时写入 header，重启后即出现在原生列表**；`header.cwd===undefined` 的记录被冷路径过滤。
- `session/created`→`api-session/added`、`session/disposed`→`api-session/removed`（`dsh-api-session-controller@0.3.0-rc.4:src/index.ts:156-161`）；`agent/created`/`agent/disposed` 触发 `publishAgentAvailability`（:163-170，要求 `ctx.sessions.get(agent.id)===agent.session`）；`agent/status`→`api-session/status`、`agent/error`→`api-session/error`、`session/event` user 消息→`api-session/activity`（:171-179）。
- typert 远程解析 `agent`/`session`/host `agent` context 全部经 `resolveAgent`（`dsh-api-session-controller@0.3.0-rc.4:src/agent.ts:128-145`）——**任何经 Remote 的 agent 寻址调用都会触发冷恢复**。
- `follow`（`dsh-api-session-controller@0.3.0-rc.4:src/web/controller.ts:32-77`）：`activate:true` 且 `header.origin!=='subagent'` 且 `observation.source==='prepared'` 时 `promote()` 在交付 opening snapshot **之前**启动后台 `resolveObservedAgent`（:62-71）——即「用户打开会话」是最主要的冷恢复触发点；失败只发 `api-session/error`，不使 follow 失败。
- `ctx.sessionQuery`（`dsh-session-query@0.3.0-rc.4:src/index.ts:102`，inject `['sessions','sessionProjections']` :103）：`observeSession`（:159-164，被动观察不恢复）、`listSessions`（:193-195）、`readSession`（:203-217，经 `validateSessionLog` + `currentSessionMessageProjections`）；`SessionObservation{source:'live'|'prepared',header,inheritedEventCount,events,cursor,revision?,projections?,data,retain()}`（`dsh-session-query@0.3.0-rc.4:src/observation.ts:17-51`）。基线 profile 中 `session-query-sqlite` 以 `path:':memory:'`、`openAt:'never'` 挂载（`dsh-base@0.3.0-rc.4:cordis.patch.yml:166-170`）——服务在、内容搜索禁用。

## 6. 插件持久化存储

**静态源码**。宿主 profile 挂载 `storage` + `storage-json`（`root: dshHomePath('storages')`）+ `storage-domain`（`backend:'json'`）（`dsh-base@0.3.0-rc.4:cordis.patch.yml:193-204`）。

- `ctx.storage`（`Storage extends Service`，`dsh-storage@0.3.0-rc.4:src/index.ts:47`）：`backend: BackendRegistry`（`register/get`，`storageBackendServiceKey(name)` = `'storage.backend.'+name`）、`mount(form,facility)`（:64）。
- `ctx.storageDomain`（`DomainFacility`，`dsh-storage-domain@0.3.0-rc.4:src/index.ts:69`，声明合并 `StorageForms.domain`+`Context.storageDomain` 在 :29-39，插件 apply 挂载 `ctx.storage.mount('domain', facility)` 并 provide `storageDomain` 在 :217-237）：`open<S extends DomainSpec>(spec)→Promise<Domain<S>>`（:103-174；单开强制；后端路由 `config.backend`/`routes` :52-62；`invalidRecords:'backup-and-skip'` 策略）。
- `DomainSpec{name,version,layout?:'single'|'per-record',compatibleVersions?,invalidRecords?,global?,tables}`（`dsh-storage-domain@0.3.0-rc.4:src/spec.ts:35-72`）；`defineDomain` 校验（:107-147）、`domainTable`（:91-93）、`descriptorOf`（:154-163）经包入口导出（:21）。
- `storage-json`：注册为 backend `'json'`，`Config{root}` **必填**（无 cwd 回退）；按 descriptor 选 single-unit 或 per-record 布局。
- **结论性事实**：插件自有 durable 记录的公开路径是 `ctx.storageDomain.open(defineDomain({...}))`；数据落在 `dshHomePath('storages')` 下，按 profile 隔离。

## 7. Composer / 新建会话 UI

**静态源码**。

- 原生客户端创建路径：`UiWorkspace.startSession(workspaceId?, options?: StartSessionOptions)`（`dsh-client-ui-workspace@0.3.0-rc.4:src/client/navigation.ts:373`）→ `connectBlank`（blank 复用 + `agentPreset` 匹配 :231-248）→ client `ISessions.create` → `remote.session.create`（`dsh-api-session-controller@0.3.0-rc.4:src/client/sessions/manager.ts:491-511`，:506）。`StartSessionOptions extends DraftInitializationOptions {agentPreset?}`（`dsh-client-ui-workspace@0.3.0-rc.4:src/client/navigation.ts:36-39`）。`openSession(target)`（:309-311）→ `replaceMain(target,…,'reveal')`。
- 公开客户端扩展点（`dsh-client-ui-slots@0.3.0-rc.4`）：`SlotMap{}`/`SlotFactoryMap{}`/`LocaleNamespaceMap{}` 声明合并点；`SlotEntryDef{kind:'single'|'list'|'keyed'|'chain'|'hoc', scope:'root'|'session-maybe'|'session', inline?,owner?,keyProps?,hookContext?,inject?}`（`src/client/index.ts:100-121`）；`ChildrenDecl` 让父注册声明并独占子 slot（:182）；`SlotCore.register(options, component)→disposer`（:1268，kind 专属校验 :1281-1314）；0.3.0 新增 **`priority` 阴影排序**（:808-836，keyed/list/hoc 同 key/id 不同 priority 共存，低者渲染）。
- 结论性事实：原生「新建」只产原生 Agent（经 `session.create` → factory）；插件要加「agent/runtime 选择」需在 composer/sidebar 的 slot 上注册自己的入口，由插件 Remote API 创建 External Session 后 `uiWorkspace.openSession(id)` 交给原生会话视图。

## 8. 冷恢复触发与最早拦截点

**静态源码**。重启后**没有**任何 eager resume：`list`/`search`/`state`/`page`/`events`/`projections`/`observeEvent`/`observeProjections`/`observeState`/`control` 全部走被动读（§5）；唯一的 resume 入口是 `ApiSessionAgentController.resolve`（`dsh-api-session-controller@0.3.0-rc.4:src/agent.ts:165-211`），被以下触发：

1. `follow` 带 `activate:true`（打开会话；`dsh-api-session-controller@0.3.0-rc.4:src/web/controller.ts:62-71` → `promote` → `resolveObservedAgent`）；
2. 任何命令方法的 `resolveAgent`：`prompt`、`selectModel`、`rename`、`updateQueue`（冷时）、`fork` 的源观察不恢复但 fork 产物走 factory（`createFromData`）；
3. typert Remote 解析 `agent`/`session`/host `agent` context（`dsh-api-session-controller@0.3.0-rc.4:src/agent.ts:128-145`）——任何按 agent 寻址的远程调用。

最早拦截点：`agents.resume` 在 `initializeAgent` 内部于 `agents.enter`（`dsh-agent-loop@0.3.0-rc.4:src/index.ts:409`）→ `agents.announce`（:410）→ `ctx.serial('agent/created')`（`dsh-agent@0.3.0-rc.4:src/index.ts:619` 附近）处派发。插件的 `agent/created` **serial** 监听器在此抛错即可否决原生恢复（回滚见 §3）；更早的 `session/created` 监听器（`dsh-session-store@0.3.0-rc.4:src/index.ts:711-740`，同步抛错即否决、置 `'failed'` 不可重试）也能在 agent 进入前否决整个创建，但会连 session attach 一起回滚。判定「该 session 是否外部」的只读依据：`sessionPersistence.stat(id).header`（不取写所有权，§4）或 `sessionQuery.observeSession` 的 `header`（§5），以及创建时写入的 `meta.agentPreset`/插件自有 binding 存储（ADR-0004 决策 4 以插件存储为准）。

## 可行性结论（ADR-0004 决策 2–5）

| 决策                                         | 结论                                         | 依据                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **2. 独立创建事务**                          | **FEASIBLE（公开 API）**，但需自实现事务本体 | `sessionData.create/open({mode:'write'})`、`sessions.prepare(data,{mode})/enter/announce`、`agents.enter/announce`、`AgentSetup(Commit)` 全部为包入口公开符号（§2 表）；`ReactLoopAgent`/`initializeAgent`/`resumeWith` 为 `dsh-agent-loop` 模块私有不可复用（`dsh-agent-loop@0.3.0-rc.4:src/index.ts:343,391,563`）。插件须自持 data 生命周期：公告前 `data.flush()` 一次、公告后不再 flush（§2 末；jsonl 路由 `dsh-session-persistence-jsonl@0.3.0-rc.4:src/storage.ts:562-575`）。live 事件自动落盘的前提是 session 已 `announce`。0.3.0 起 interrupted-turn 修复由 `sessionData.open` 内建，插件无需自行合成 closers。                                         |
| **3. Runtime-aware 创建入口 + 原生视图复用** | **FEASIBLE（公开 API）**                     | 原生 prompt/stop/queue/selectModel 全部经 `ctx.agents.get`→公开 `Agent` 方法（§1 调用点清单）；插件 Remote API（typert `@Remote` 模式，`dsh-typert-protocol@0.3.0-rc.4:src/index.ts:236-317`）+ 客户端 slot 入口（§7）即可；创建后原生 `follow`/`state`/`list` 直接可用（§5；`header.cwd` 必填才进冷列表）。注意 `session/fork` 远程方法经 `createFromData` 把外部 session fork 成**原生** agent（`dsh-api-session-controller@0.3.0-rc.4:src/commands.ts:303-317`）——M3 需决定是否在 `agent/created` 拦截 fork 产物或接受该行为。                                                                                                                                  |
| **4. Fail-closed 冷恢复**                    | **FEASIBLE（公开 API）**                     | `agent/created` 为 `@mode serial`，监听器抛错 → `announce` reject → `initializeAgent` 回滚（`dsh-agent@0.3.0-rc.4:src/index.ts:619`；`dsh-agent-loop@0.3.0-rc.4:src/index.ts:410,415-429`）；回滚配对 `agent/disposed`/`session/disposed`、已写事件保留不损坏日志（§3）。「是否外部」判定可用 `sessionPersistence.stat`/`observeSession` header + 插件 binding 存储（§8）。竞态窗口：并发 resume 由 `resumes` Map 与 `open({mode:'write'})` 单写者去重（`dsh-api-session-controller@0.3.0-rc.4:src/agent.ts:175-179`；`dsh-agent-loop@0.3.0-rc.4:src/index.ts:585-592`），veto 在 announce 阶段生效，先到者赢、后到者得 `session/writer-held`/`gateway/internal`。 |
| **5. 模型选择隔离**                          | **FEASIBLE（公开 API）**                     | ExternalAgent 的 `model` 成员是 `Model` 接口（`current/select`），`select()` 语义由实现自定——拒绝实现即可；原生 `selectModel` 远程方法会调 `agent.model.select`（`dsh-api-session-controller@0.3.0-rc.4:src/commands.ts:178`），ExternalAgent 返回拒绝/空操作即隔离。`AgentModel`/`installModelSelection` 是公开导出可复用（`dsh-agent@0.3.0-rc.4:src/index.ts:23`；`dsh-agent@0.3.0-rc.4:src/model-selection.ts:98-181`），但 ADR-0004 要求拒绝原生选择，故 ExternalAgent 应自带 `Model` 实现；外部配置面走插件自有 Remote/Config。                                                                                                                               |

**意外发现 / 需注意**：

1. `header.agentPreset` 是持久字段且 `reuseLive`/blank 复用会按它恢复 preset（agent.ts:386-404；navigation.ts:231-248）——**M6 复审后结论反转**：external session 现在**故意写入未注册哨兵** `agentPreset: 'dsh-ear'`（`EXTERNAL_SESSION_AGENT_PRESET`）。原预判「不设 agentPreset 可避开 preset 恢复」只覆盖 `reuseLive`，漏掉了 `resumeObserved`→`composeAgent`→`presets.resolve` 这条更早的冷恢复路径——哨兵正是利用它让插件缺席时原生接管 fail closed。配套：scope 预绑定封锁 `agent-preset/selected` 覆写哨兵。注意 `session/create` 的 `claim`/`reuseSetup` blank-reuse 用**请求方** preset、不读 header 哨兵（残余，见 `docs/architecture/dsh-integration.md` §5）。
2. `cancel` 远程方法**不恢复冷会话**（commands.ts:554-560）——外部 session 冷态下 Stop 返回 `session/not-found`，插件如需冷态取消语义要在自有 API 处理。
3. `fork` 远程方法对外部 session 产出原生子 agent（commands.ts:303-317，`createFromData`），其新 session id 无 binding，`agent/created` veto 不会命中——是否需要额外防护是 M3 设计点。
4. `appendPluginRecord` 的 `plugin:` 记录强制 `ignorable:true` 且不进模型面（`dsh-session-store@0.3.0-rc.4:src/index.ts:156-176`），但上游文档限定 experimental 调用方——ADR-0007 已裁定为受限依赖，运行时公开可用。0.3.0 起返回 `SessionSeq`。
5. `session-query-sqlite` 在基线 profile `openAt:'never'`/`:memory:`（`dsh-base@0.3.0-rc.4:cordis.patch.yml:166-170`）——`listSessions`/`observeSession`/`readSession` 可用，内容搜索不可用；插件不应依赖 search。
6. 0.3.0 起 `turnBoundary`/`approvalState` 等派生状态改经 `ctx.sessionData` 的 state 注册层（`dsh-session-data@0.3.0-rc.4:src/data.ts:412-466`），冷列表读 `getStatesFromCache`——插件若注册自有 state，冷读同样免恢复。

## 9. Phase B 原生模型/会话接缝事实（真实 Host 验证）

证据：`tests/integration/dsh-host-native-seams.probe.spec.ts`（P1–P5）与 `artifacts/native-seams/2026-12-13/probe-run.log`；实现与决策见 [ADR-0009](../decisions/ADR-0009-native-session-integration.md)。探针运行于 `0.2.2-rc.5` 时期；下表机制描述已按 `0.3.0-rc.4` 重核（catalog 读取面迁至 `models` namespace 的 `catalog()`，见 §5），行为结论不变。

| 事实                                                 | 结论                                                                                                                                                                                                                                              | 依据                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 插件 `LlmAdapter` 进入原生 catalog                   | `ctx.llm.registerAdapter([provider], adapter)` 后 catalog 的 provider 组出现该 provider；`selectModel` 校验 catalog + `resolveCallConfig` 后调用 `agent.model.select`                                                                             | P1：`probe-ext` 组 + `m1/m2`；`selectModel` 成功 |
| 虚拟 stream 失败关闭                                 | 原生回合在 step 内调用虚拟 `stream()`；抛出后 `turn/end reason=error`，无 assistant 消息                                                                                                                                                          | P1 日志 `turnEnds` 为 error                      |
| `agent/pre-step` 可拦截                              | 根上下文监听器返回 `{kind:"reject"}` 时回合以 `blocked` 结束、不调用 stream；`next()` 放行                                                                                                                                                        | P4                                               |
| 默认模型被后台写入                                   | `selectModel` 先 `agent.model.select`（append），再 `void agentDefaultModel.saveSelection(selected)`；事件监听器内读取 `currentSelection()` 仍是旧值，事件后短延迟内变为新值                                                                      | P1 `immediate` vs `settled`                      |
| 默认模型可恢复                                       | 在后台保存后 `saveSelection(prev)` 生效，且重启后仍为真实默认                                                                                                                                                                                     | P5                                               |
| live external session 不可被原生 adopt               | `session.create({workspaceId, sessionId: E})` 在 `agentPresets.select` 阶段被 scope 预绑定拒绝（`gateway/internal`），不产生接管                                                                                                                  | P2                                               |
| external 的 `model/selection` 投影可见               | ExternalAgent 会话追加 `model/selection` 后 `projections().values.modelSelection.next` 可见；原生 `selectModel` 的跨 Harness/普通模型选择由集成服务承接新会话（`plugin:dsh-ear/handoff` 记录 + 客户端导航），不再返回 `session/model-unavailable` | P3（2026-12-13 探针）+ 承接改造                  |
| Harness 推理等级进入原生 picker                      | ACP `thought_level` 的 values 经发现持久化后由虚拟 adapter 以 `reasoning` 暴露；catalog 的虚拟 provider 组带 `efforts`/`defaultEffort`，选中的 effort 写入 Harness `thought_level`                                                                | agy 实测（low/medium/high/xhigh）+ 单测/集成测试 |
| 虚拟标签不污染部署默认                               | 控制器后台保存虚拟选择时由写入守卫跳过；源会话延迟结算见 ADR-0014                                                                                                                                                                                 | 探针 P5 + `dsh-host-native-model` 用例           |
| `session.append` 不可在 `session/event` 监听器内重入 | 重入 append 抛 `session append cannot reenter while another append is being published`（`dsh-session-store@0.3.0-rc.4:src/index.ts:470`）；旁路写入必须 defer 到微任务/事件循环下一拍                                                             | Phase B 实现中实测（fail-closed 回退修复）       |
| 删除 Harness 不被历史会话阻塞                        | GUI 注册表删除只移除启动定义与虚拟 provider 路由，不关闭/删除已有会话；已有会话本次运行期间继续，重启后不可恢复（历史保留）                                                                                                                       | 单测 + 设置页 e2e                                |
| 提升时机                                             | 选择虚拟模型时 blank 原生会话仍持有原生 Agent，不能原地替换；可在同一 cwd 创建 ExternalAgent 会话并经投影导航                                                                                                                                     | P1/P2 + `host-native-model` 验收                 |

实现位置：`packages/adapter-dsh/src/native/`（`runtime-config.ts`、`virtual-models.ts`、`service.ts`）、`packages/adapter-dsh/src/agent/harness-selection.ts`（模型 + 推理等级写入）、`packages/adapter-dsh/src/service.ts`（跨边界承接）；组合根 `packages/plugin/src/service.ts`（发现探针）；客户端 `packages/plugin/src/client/runtime-settings.tsx`（设置页）、`surfaces.tsx`（promotion/handoff 导航）。
