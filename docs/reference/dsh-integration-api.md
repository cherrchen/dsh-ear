# DSH 集成 API 事实备忘（M3 step 1）

本文是 M3（DSH Integration）设计的事实依据：对 DSH `0.2.2-rc.5` 已发布包逐条核对公开 API 与内部实现，为 [ADR-0004](../decisions/ADR-0004-dsh-integration-plugin-owned-external-agent.md) 决策 2–5 的可行性结论提供证据。上游接缝的宏观结论见 [dsh-upstream-seams.md](./dsh-upstream-seams.md)；本文只补充其未覆盖的精确签名、调用点与事务细节。

**证据等级**：本文全部事实均为**静态源码**——在 `0.2.2-rc.5` 发布包的 `src/`（随包发布）或 `packages/plugin/node_modules/@deepseek-ai/*` 安装树中读取。M3 实现已完成，本文各假设的真实 Host 验证结果见 [dsh-upstream-seams.md §8](./dsh-upstream-seams.md#8-真实-host-验证结果m3testsintegrationdsh-hostspectts-pnpm-testhost) 与 [DSH Integration](../architecture/dsh-integration.md) §7。

**引用约定**：`包名@0.2.2-rc.5:路径:行号`。包名省略 `@deepseek-ai/` 前缀（如 `dsh-agent` = `@deepseek-ai/dsh-agent`）；cordis 为 `cordis@4.1.0`。生产代码只能经包入口（`.` / `./types` / `./fork` / `./surface` 等 `exports`）导入，本文路径仅用于定位事实。

**包来源**：`dsh-agent`、`dsh-session`、`dsh-storage*`、`dsh-client-ui-*` 等在 `packages/plugin/node_modules/@deepseek-ai/` 下（`0.2.2-rc.5`）；`dsh-agent-loop`、`dsh-session-persistence(-jsonl)`、`dsh-session-query`、`dsh-api-session-controller`、`dsh-session-projection`、`dsh-api-gateway`、`dsh-client-ui-workspace`、`dsh-client-ui-agent-preset`、`dsh-base` 在 `node_modules/.pnpm/@deepseek-ai+<pkg>@0.2.2-rc.5_*/node_modules/@deepseek-ai/<pkg>/` 下。上游 checkout 已漂移到 `0.2.3-alpha.2`，本文不引用它。

## 1. Agent 合同

**静态源码**。`Agent` 基础接口只有身份：`{ readonly id: SessionId }`（`dsh-agent@0.2.2-rc.5:src/types.ts:16-19`）。完整运行时面由 `declare module './types.ts'` 在 `dsh-agent@0.2.2-rc.5:src/runtime-types.ts` 中**合并为必填成员**（无可选标记）：

| 成员             | 签名                                                                                                                                 | 出处                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `options`        | `readonly options: AgentOptions`（`{provider?, model?, reasoningEffort?, maxTokens?}`；路由字段允许 live accessor，step 准备时取值） | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:32-41,193` |
| `session`        | `readonly session: Session`（日志即持久事实源）                                                                                      | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:195`       |
| `model`          | `readonly model: Model`                                                                                                              | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:197`       |
| `inbox`          | `readonly inbox: Inbox`                                                                                                              | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:199`       |
| `status`         | `readonly status: AgentStatus`（`'idle' \| 'running'`）                                                                              | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:136,201`   |
| `ctx`            | `readonly ctx: Context`（agent 作用域；随 dispose 回收）                                                                             | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:203`       |
| `cancel`         | `cancel(cause: AgentCancelCause, options?: CancelOptions): void`                                                                     | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:213`       |
| `whenIdle`       | `whenIdle(): Promise<void>`（当前整体活动静默后 resolve）                                                                            | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:221`       |
| `runMaintenance` | `runMaintenance<T>(task: (signal) => Promise<T>): Promise<T>`（忙时**同步**抛错）                                                    | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:232`       |
| `send`           | `send(message: UserMessage, target: InboxTarget, wakeup: boolean): void`                                                             | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:245`       |
| `followup`       | `followup(message: UserMessage): void`（排一个独立 follow-up turn 并唤醒 driver）                                                    | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:252`       |
| `steer`          | `steer(message: UserMessage): void`（提交给最近 step；idle driver 会开 turn）                                                        | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:261`       |
| `inject`         | `inject(message: UserMessage): void`（不唤醒的 next-pre-step 上下文）                                                                | `dsh-agent@0.2.2-rc.5:src/runtime-types.ts:271`       |

支撑类型：

- `AgentCancelCause` = `{kind:'user'} | {kind:'parent'} | {kind:'hook',reason} | {kind:'disposed'}`（`dsh-session@0.2.2-rc.5:src/types.ts:194-198`）；`CancelOptions.keepInbox` 保留待处理输入且不记 canceled splice（`dsh-agent@0.2.2-rc.5:src/runtime-types.ts:44-51`）。
- `Model` = `{ current(): Readonly<ModelSelection>|undefined; select(selection): void }`（`dsh-agent@0.2.2-rc.5:src/runtime-types.ts:54-72`）。`select()` 语义：「追加使用 Session 既有持久化与失败保证」（:68）；实现 `AgentModel.select()` 去重后 `session.append('model/selection', …)`（`dsh-agent@0.2.2-rc.5:src/model-selection.ts:112-115`）。`AgentModel` 是**公开导出类**，构造函数 `(readState, session, options)`（:98-103；经 `dsh-agent@0.2.2-rc.5:src/index.ts:23` 导出）——非 loop 的 agent 可以自行构造；`modelSelectionProjectionDefinition`（key `'modelSelection'`，fold `model/selection`→pending、`request/header`→lastUsed）同为公开导出（:72-90）。`installModelSelection(agentCtx)` 返回 disposer，在 agent setup scope 注册 `agent/pre-step` 监听补 model-switch notice（:157-174）。
- `Inbox` = `{ nextTurn, nextStep }` 只读数组 + `clear()/append(target,msg)/prepend(target,msg)/replace(messageId,msg)→bool/remove(messageId,msg)→bool/splice(target,start,deleteCount,inserted)→UserMessage[]`（`dsh-agent@0.2.2-rc.5:src/runtime-types.ts:75-127`）。splice「应用标准 splice 语义并持久记录规范化结果」（:114）。
- Inbox 的持久载体是 session 事件 `agent/inbox/spliced` `{target,start,removedCount?,inserted:UserMessage[],outcome?:'canceled'}`（`dsh-agent@0.2.2-rc.5:src/types.ts:110-116`；driver 在 `dsh-agent-loop@0.2.2-rc.5:src/inbox.ts:223` 追加）；投影键 `inbox`（`InboxWireState`）经 `SessionProjectionMap` 合并（`dsh-agent@0.2.2-rc.5:src/types.ts:54-64`）。进程内还有作用域事件 `agent/inbox/inserted|claimed|discarded`（`dsh-agent@0.2.2-rc.5:src/runtime-types.ts:311-337`）。
- `status` 取值 `'idle'|'running'`（`dsh-agent@0.2.2-rc.5:src/runtime-types.ts:136`）；disposal 不产生第三种状态。
- `SessionStartSource` = `'startup'|'resume'|'clear'|'compact'`（`dsh-agent@0.2.2-rc.5:src/runtime-types.ts:152`）。

`ctx` 铸造：agent 作用域 Context 由 factory 在 unpublished setup 期间铸造——`initializeAgent` 在 `ownerCtx.effect`/`loopCtx.effect` 中构造 `ReactLoopAgent`（`dsh-agent-loop@0.2.2-rc.5:src/index.ts:573-596`），setup 回调收到 `(agent.ctx, agent)`（:631），注册经 `agentCtx`/`loopCtx` 的 effect 归属。`Scoped<Agent>` 由 `scopeTarget(agent, agent)` 产生（`dsh-agent@0.2.2-rc.5:src/index.ts:479`），所有 agent 事件以它为 `this` 做 scope 过滤。

Session controller 对 `Agent` 的实际调用点（`dsh-api-session-controller@0.2.2-rc.5`）：

- `dsh-api-session-controller@0.2.2-rc.5:src/agent.ts`：`ctx.agents.get` 判活（:168,:184,:277,:309,:334）；`agent.session`、`session.header.origin==='subagent'` 所有权判定（:98-100,:305,:335,:355）；`ctx.agents.resume`（:313-317,:367-371）。
- `dsh-api-session-controller@0.2.2-rc.5:src/commands.ts`：`agent.followup`/`agent.steer`（:332,:373-374,:512）；`agent.model.current`/`select`（:350,:179）；`agent.inbox.nextTurn/nextStep/replace/remove`（:483-484,:497-503,:511）；`agent.status`（:492,:142）；`agent.cancel({kind:'user'},{keepInbox:true})`（:538）；`agent.whenIdle`（`dsh-api-session-controller@0.2.2-rc.5:src/state/controller.ts:205`）；`agent.runMaintenance`（:326）；`agent.session.seq/isOwnSeq/append`（:323,:348,:398,:479；`dsh-api-session-controller@0.2.2-rc.5:src/agent.ts:140`）。
- typert 解析：`lookups 'agent'`/`'session'`、`contexts 'agent'` 都经 `resolveAgent` 返回 `agent`/`agent.session`/`agent.ctx`（`dsh-api-session-controller@0.2.2-rc.5:src/agent.ts:129-143`）；`ctx.agents.turnBoundaryOf(session)` 是 registry 公开方法（`dsh-agent@0.2.2-rc.5:src/index.ts:300-302`，被 `dsh-api-session-controller@0.2.2-rc.5:src/agent.ts:418` 用于 `isBlank`）。

## 2. AgentLoop create/resume 事务

**静态源码**。`AgentLoop`（`dsh-agent-loop@0.2.2-rc.5:src/index.ts:290`，`export default AgentLoop` :838）实现 `AgentFactory`。

### createAgent（`dsh-agent-loop@0.2.2-rc.5:src/index.ts:719-747`）

1. `ctx.sessions.prepare(options.sessionId, {seed?, meta?, inheritedEventCount?})`（:720-724）得到**未进入**的 Session；`SessionPreparation.create` 包裹（:720）。`prepare` 组装 header：`version/id/createdAt/cwd?/parentSession?/isSeeded/origin?/delegationDepth?/agentPreset?`（`dsh-session@0.2.2-rc.5:src/index.ts:1272-1282`）。
2. `createStoredSession`（:690-698）：`ctx.get('sessionPersistence')`（:691）→ `persistence.create(session.header, {inheritedEventCount})`（:693-696）取得**写句柄** → `{handle, storedCount:0}`。`signal` 时经 `raceAbortCall` 包裹，取消后关闭迟到句柄（:728-735）。
3. `initializeAgent(ownerCtx, {session, stored, agentOptions, setup, signal, source:'startup'})`（:736-743）。

### resume（`dsh-agent-loop@0.2.2-rc.5:src/index.ts:755-761` → `resumeWith` :764-835）

1. `ctx.get('sessionPersistence')` 缺失即抛 `'cannot resume: session persistence is not configured'`（:756-759）。
2. `persistence.open(id, 'write', {signal})` **先取写所有权**（:790-795；注释 :788-789「Taking write ownership FIRST excludes a concurrent resume」）。
3. `handle.read(0)` 读全量已存事件（:800）→ `interruptedTurnClosers(persisted)`（:803；公开导出，`dsh-session@0.2.2-rc.5:src/index.ts:32`，实现在 `dsh-session@0.2.2-rc.5:src/repair.ts:209-211`，为中断尾 turn 合成 `interrupted` closers）→ `handle.append(closers)`（:804，**已持久化**）。
4. `sessions.prepare(id, {seed:[...persisted,...closers], meta:structuredClone(handle.header), inheritedEventCount: handle.inheritedEventCount, eventState: coldRead.eventState})`（:805-810）→ `stored={handle, storedCount: persisted.length+closers.length}`（:811）→ `appendUnstoredSuffix`（:812）。
5. 句柄所有权移交 `initializeAgent`（:819 注释）→ `source:'resume'`（:826）。失败路径 `preparation` dispose + `handle.close()`（:829-831）。

### initializeAgent（`dsh-agent-loop@0.2.2-rc.5:src/index.ts:464-658`）

- 融合取消：caller signal + factory ownership（:474-482）。
- `teardown()` 记忆化（:494-546），逆序：等 `publication`（:506）→ `machine.cancel({kind:'disposed'},{keepInbox:!ready})`（:515）→ `machine.whenIdle()`（:520）→ `machine.scope.dispose()`（:526）→ `stored.handle.close()`（:535）→ `detachAgent?.()`/`detachSession?.()`（:540-541）→ `untrack()`（:543）→ 聚合失败抛出（:545）。
- `this.ownership.track(dispose)`（:556）；`assertAgentOptions` 校验 maxTokens（:558；:152-157）。
- `loopCtx.agents.turnBoundaryOf(session).lastTurn`（:568）；投影读器 `modelSelection`/`inbox`（:569-572）。
- `agent.runMaintenance` 内（:622-651）：`appendUnstoredSuffix`（:626；:705-711 用 `session.snapshotEvents(storedCount)` 取未存后缀 → `handle.append` → `storedCount` 前移）→ `agent.ctx.sessions.enter(session)`（:628）→ `agent.ctx.sessions.announce(session)`（:629）→ `setup?.(agent.ctx, agent)`（:631）→ `setupCommit?.commit()`（:633）→ `loopCtx.agents.enter(agent)`（:637）→ `loopCtx.agents.announce(agent, source, abort.signal)`（:638）→ `ready=true`（:640）→ 返回 `{agent, dispose}`（:642）。
- 任一步失败：`agent.cancel({kind:'disposed'},{keepInbox:true})`（:645）→ 外层 `dispose()`（:653）→ 重抛（:656）。`AgentFactory.createAgent` 文档确认「初始化开始后失败会在 scope 与写句柄清理完毕后 reject；已写入的 Session 事件保留」（`dsh-agent@0.2.2-rc.5:src/index.ts:180-184`；createStoredSession 注释 :683-685 同述）。
- 另有便捷入口 `create(id, options, meta)`（:670-679，仅 `sessions.prepare(id,{meta})` → 同一事务，`source:'startup'`），以及构造期按 `configuredAgentIdentities`/`ctx.inject(['sessionPersistence'])` 做的 resume 路径（:343-418）。

### 事务中插件可直接调用的公开符号

| 步骤            | 公开符号                                                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| prepare         | `ctx.sessions.prepare(id, options)` / `SessionPreparation.create`（`dsh-session@0.2.2-rc.5:src/index.ts:1238-1286`；`SessionPreparation` 导出 :29） |
| 写句柄          | `ctx.sessionPersistence.create/open`（`dsh-session-persistence@0.2.2-rc.5:src/index.ts:159,174`）                                                   |
| closers         | `interruptedTurnClosers`（`dsh-session@0.2.2-rc.5:src/index.ts:32`）                                                                                |
| 进入/公告       | `ctx.sessions.enter/announce`（`dsh-session@0.2.2-rc.5:src/index.ts:1311,1367`）                                                                    |
| agent 进入/公告 | `ctx.agents.enter/announce`（`dsh-agent@0.2.2-rc.5:src/index.ts:474,551`）                                                                          |
| setup           | `AgentSetup`/`AgentSetupCommit`（`dsh-agent@0.2.2-rc.5:src/index.ts:40-57`）                                                                        |

需要受限/内部符号的步骤：driver 本体 `ReactLoopAgent`、`initializeAgent`、`resumeWith`、`StoredSession`、`appendUnstoredSuffix` 均为 `dsh-agent-loop` 模块私有（`dsh-agent-loop@0.2.2-rc.5:src/index.ts:160-173,464,690,705,764`），**不可复用**——插件必须自实现等价事务，且不能复用 loop 的 inbox/driver（这正是 ExternalAgent 的定位）。`turnBoundaryOf` 在 `ctx.agents` 上是公开的（`dsh-agent@0.2.2-rc.5:src/index.ts:300-302`）。

### 事件写入归属

- 创建/恢复事务本身只追加：resume 的 `interruptedTurnClosers` 合成 closers（`turn/end` reason `'interrupted'`，`dsh-session@0.2.2-rc.5:src/types.ts:222-227`）与 setup 期间任何 append（如 controller 的 `agent-preset/selected`，`dsh-api-session-controller@0.2.2-rc.5:src/commands.ts:410`）。
- `turn/start {turn}`、`step/start|end {turn,step}`、`turn/end {turn,reason}`、`user/message`、`assistant/message`、`request/header`、`request/context`、`agent/inbox/spliced` 由 **loop driver** 在 turn/step 期间追加（`dsh-agent-loop@0.2.2-rc.5:src/agent.ts:342,367,394,428,473-482,511,582,683-696,728`；`dsh-agent-loop@0.2.2-rc.5:src/inbox.ts:223`）。payload 形状：`turn/end.reason` 为 `TurnEndReason`（`completed|aborted{reason}|blocked|error{error:LlmFailure}|max-tokens|interrupted|forked`，`dsh-session@0.2.2-rc.5:src/types.ts:206-238`）；`request/header.reason` 为 `'initial'|'resume'|'change'|'series'`（:279）。
- `model/selection` 由 `AgentModel.select()` 或等价 append 写入（`dsh-agent@0.2.2-rc.5:src/model-selection.ts:114`）。
- 持久化路由：jsonl 后端在 `ctx.on('session/event')`/`'session/flush'`/`'session/disposed'` 把已公告 live 事件按 session id 路由进写句柄缓冲（`dsh-session-persistence-jsonl@0.2.2-rc.5:src/storage.ts:549-568`；缓冲 `enqueueLive` :274-281，`drainLive` :288-316）；agent-loop 注释确认「mounted backend routes announced live events into the active write handle by session id」（`dsh-agent-loop@0.2.2-rc.5:src/index.ts:635-636`）。**插件自建事务只要句柄由 `sessionPersistence.create/open('write')` 取得，live 事件自动落盘**——前提是 session 已 `announce`（`session/event` 只在公告后派发，`dsh-session@0.2.2-rc.5:src/index.ts:979-985`）。

## 3. AgentRegistry

**静态源码**。`AgentRegistry extends Service` 为 `ctx.agents`（`dsh-agent@0.2.2-rc.5:src/index.ts:246`；`static inject=['sessionProjections']` :247）。

- `create(options)`/`resume(options)` 只 `Reflect.apply` 委托给 `setFactory` 注册的单个 Factory（:410-420,:429-435）；无 factory 抛 `NO_FACTORY_MESSAGE`（:209,:397）。
- `register(agent)`（:455-460）：`ctx.effect` 生成器 `yield enter(agent)` → `await announce(agent,'startup')`，返回 effect disposer；重复 id 或 serial `agent/created` 监听器失败会 reject。
- `enter(agent)`（:474-508）：`agent.id===agent.session.id` 校验（:476-478）→ `store.has` 冲突抛 `'already registered'`（:482）→ 插入 `{announced:false,announcing:false,detachRequested:false}`（:483-490）→ 返回幂等 detach 闭包（:493-507；announcing 期间 detach 被推迟 :501-504）。
- `announce(agent, source, signal?)`（:551-573）：精确条目校验（:552-555）→ 已公告/公告中抛错（:556-558）→ **先置 `announcing=true; announced=true` 再 dispatch**（:561-562）→ `await ctx.serial(entry.carrier,'agent/created',{agent,source,signal?})`（:564-568）→ finally 复位并执行推迟 detach（:570-571）。
- `get(id)`（:580-582）、`list()`（:588-590）。
- **非 factory agent 的移除路径**：公开原语只有 `enter()` 返回的 detach 闭包与 `register()` 的 effect disposer；registry **没有** `unregister`/`remove` 方法。`AgentHandle.dispose()` 由 factory 持有（`dsh-agent@0.2.2-rc.5:src/index.ts:160-163`；loop 的 dispose 即 teardown）。`ctx.agents.register` 适合「已构造 agent 登记」但仍要求 agent 自带 `session`（enter 校验 :476-478）——session 必须先经 `sessions.prepare/enter/announce`。
- `agent/created` 事件：`@mode serial`，payload `{agent, source: SessionStartSource, signal?}`，`this: Scoped<Agent>`（`dsh-agent@0.2.2-rc.5:src/runtime-types.ts:291`）。cordis `ctx.serial` 依序 await 监听器、首个 bail 值返回、监听器异常向上传播（`cordis@4.1.0:src/events.ts:56-64,209-220`）。
- `agent/disposed`：`@mode emit`，payload `{agent}`（`dsh-agent@0.2.2-rc.5:src/runtime-types.ts:300`）；`emitDisposed` 逐监听器 try/catch 记 warn（`dsh-agent@0.2.2-rc.5:src/index.ts:527-539`）。`detachEntered` 在 `!entry.announced` 时**不发** `agent/disposed`（:518-523）；announce 在 dispatch 前已置 `announced=true`，故 serial 监听器中途抛错的 agent 仍会配对 `agent/disposed`。
- 回滚与持久日志：`agent/created` 监听器抛错 → `announce` reject → `initializeAgent` catch（`dsh-agent-loop@0.2.2-rc.5:src/index.ts:643-656`）→ `dispose()`/`teardown` 逆序清理（:494-546）→ `detachEntered` 删条目并发 `agent/disposed`（`dsh-agent@0.2.2-rc.5:src/index.ts:511-524`）→ `detachSession` 使 session `detachEntered` 发 `session/disposed`（`dsh-session@0.2.2-rc.5:src/index.ts:1347-1356`）→ `stored.handle.close()` 落盘已写事件（:535）。resume 已 `handle.append(closers)` 的 closers **保留在持久日志中**（合法 `interrupted` turn/end，不破坏日志）；已 append 的 live 事件经 `session/event` 路由进句柄缓冲随 close 排空。serial 派发中「已通知的监听器看到了创建、随后看到销毁」由 `announced` 先置位保证（:519-521 注释）。
- initiator ALS：`currentInitiator/requireInitiator/withInitiator/withoutInitiator`（:314-363）；`setFactory` 单次注册、disposer 清槽（:377-393）。
- 构造时注册 typert lookups `'agent'`/`'session'`（:261-276）；`installTurnArchiveAdmission`（:288）让 workspace 归档询问「该 session 是否有 running turn」。

## 4. Sessions 与持久化

**静态源码**。`ctx.sessions` = `SessionStore extends Service`（`dsh-session@0.2.2-rc.5:src/index.ts:1144`）。

- `prepare(id?, options?)`（:1238-1286）：无 id 铸 `session-N`（:1241）；重复 id 抛（:1246）；`eventState:'detached'|'shared-frozen'` 走 `Session.fromRestore`（:1250-1262）；否则组装 header（:1272-1282）→ `Session.create`（:1283）。`CreateSessionOptions.meta` 字段：`cwd/parentSession/createdAt/isSeeded/origin:'subagent'/delegationDepth/agentPreset`（`dsh-session@0.2.2-rc.5:src/types.ts:143-165`）。**`agentPreset` 是持久 header 字段**（`SessionHeader.agentPreset` :129-135，注释说明「preset 决定 session 的 tools 与 prompt，resume 必须恢复同一组合」）。
- `enter(session)`（:1311-1344）：重复/已附着校验（:1316-1317）→ entry `announcement:'pending'`（:1318-1327）→ 返回幂等 detach（dispatching/appending 期间推迟 :1337-1340）。**写在 `announce` 完成前被禁用**（:1290-1291,:957-959）。
- `announce(session)`（:1367-1396）：pending 校验 → `announcement='dispatching'` → `session/created` 回调同步抛错即否决并置 `'failed'`（:1375-1393；async 拒绝只记 warn :1385-1387）。失败后 session 保持只读且**不可重试**。
- 无 store 级 `remove`：离开 store 只有 `enter()` 返回的 detach 闭包；未 prepare 的 `SessionPreparation` 经 `[Symbol.dispose]` 释放（`dsh-session@0.2.2-rc.5:src/preparation.ts:20-49`）。
- `Session.append` 重载（:809-857）：`append(type,data,opts?)` 要求 `SurfaceIntent`（`surfaceOp` + `sourceEventSeqs`）用于 `SurfaceEventType`（`system/developer/user/assistant message`、`tool/result` 五类，`dsh-session@0.2.2-rc.5:src/types.ts:447-452,478-491`）；data 须 lossless-JSON（:530,:542-544）；store 所有 session 须公告完成（:957-959）。`seq` getter = `log.length`（:791-793）；`isOwnSeq(seq)` = `seq>=inheritedEventCount && seq<this.seq`（:786-788）；`snapshotEvents/ownEvents/eventAt` 为 **deprecated** 读面（:745-779）。`requestHeader()/requestContext()/toolHistory()/deriveMessages()` 为增量 fold（:1007,:1028,:1048,:1079）。
- `fork(source, boundary?, childSessionId?)`（:1483-1500）：live source → `buildForkSeed` → `create`（`isSeeded:true`，`inheritedEventCount=boundary+1`）；controller 的 fork 远程方法**不走此 API**，而是 `agents.create({seed, inheritedEventCount, meta:{isSeeded:true,...}})`（`dsh-api-session-controller@0.2.2-rc.5:src/commands.ts:264-292`）。
- `appendPluginRecord(session, type, data)`（:498-504 → `#appendRecord` :929-946）：type 须匹配 `plugin:` 语法（`PLUGIN_RECORD_TYPE` 正则 :443；`assertPluginRecordEvent` :462-467），记录强制 `ignorable:true`（:941），返回 `SessionSeq`；未公告/非 store 所有 session 抛（:952-963）。`pluginRecordOf(event)` 读回（:514-518）。**文档限定「仅 `packages/experimental/` 生产源码可调用，`verify-plugin-record-callers` 门禁拒绝其他生产调用方」**（:482-484）——上游仓库内门禁，树外插件运行时可用但属受限依赖（ADR-0007 已记录）。
- `KNOWN_SESSION_EVENT_TYPES`：63 个类型的静态集合（`dsh-session@0.2.2-rc.5:src/known-event-types.ts:22-86`），含 `agent/inbox/spliced`、`model/selection`、`agent-preset/selected`、`session/title`、`turn/start|end`、`step/start|end`、`user/message`、`assistant/message`、`tool/call|result`、`request/header|context`、`session/end-seed` 等；注释明确「下游（仓库外）插件事件按构造不在此列，`ignorable` 信封标记是兼容机制」（:8-20）。
- `validateStoredEvents(meta, events, location?)`（`dsh-session-persistence@0.2.2-rc.5:src/storage-contract.ts:69-104`）：未知且非 `ignorable` 类型 → `SessionFormatUnsupportedError`（:75-80）；`request/header` 带 `reason:'fallback'` → 拒绝（:83-91）；逐条 `adoptSessionEvent` 校验，失败 → `SessionPersistenceCorruptionError`（:94-102）。另有 `assertVersion`（:46-53）、`materializeCreateHeader`（:112-121）、`materializeAppendBatch`（:131-137）、`assertContiguous`（:145-151）。
- `ctx.sessionPersistence`（`dsh-session-persistence@0.2.2-rc.5:src/index.ts:144-211`）：`create(header,{signal?,inheritedEventCount?})`（:159）、`open(id,'read'|'write',{signal?})`（:174；read 不占所有权、write 单写者 :164-166）、`flush()`（:187）、**`stat(id,{signal?}) → SessionPersistenceSnapshot|undefined`**（:203；snapshot 含 `header/formatStatus?/revision/eventCount?/sizeBytes?/location?` :51-68，**不读事件日志、不取写所有权**）、`list({signal?})`（:210）。语义：append best-effort、`flush`/`close` 为持久屏障（:124-143）。
- `SessionHandle`：`{id,header,inheritedEventCount,access,read(offset?,length?,opts?),append(events,opts?),flush(opts?),close()}`（`dsh-session-persistence@0.2.2-rc.5:src/handle.ts:59-117`，类型经 `dsh-session-persistence@0.2.2-rc.5:src/index.ts:18-25` 导出）。
- cordis 事件：`session/created`/`session/disposed`/`session/event`（均 `@mode emit`，`this:Scoped<Session>`）与 `session/flush`（`@mode parallel`）（`dsh-session@0.2.2-rc.5:src/index.ts:56,65,79,87`）。

## 5. Session Controller（原生 API）

**静态源码**。`dsh-api-session-controller@0.2.2-rc.5`：`SessionController`（`dsh-api-session-controller@0.2.2-rc.5:src/index.ts`）持有 `ApiSessionAgentController`（`dsh-api-session-controller@0.2.2-rc.5:src/agent.ts:116`）、`ApiSessionCommandsController`（`dsh-api-session-controller@0.2.2-rc.5:src/commands.ts`）、history/state/web 控制器。

### 解析与创建

- `resolveAgent(sessionId)` → `resolve`（agent.ts:151-210）：**先 `liveAgent`（`ctx.agents.get` + subagent 判定 :276-282）命中即返回，不触碰 factory**（:168-169）；否则 `resumes` Map 去重并发恢复（:175-179）→ `resume()` → `ctx.sessionQuery.observeSession` 观察（:287）→ `resumeObserved` → `ctx.agents.resume({resumeSessionId, agentOptions, setup})`（:313-317）。错误映射：not-found→`session/not-found`、subagent→`session/agent-busy`、`SessionAlreadyOwnedError`→`session/writer-held`、其他→`gateway/internal`（:186-209）。
- `createSession(request)`（:229-233）：无 `sessionId` → `createMinted`（`session-${randomUUID()}` :432-434）；有 `sessionId` → `inOrder` 按 id 串行 `claim`（:320-329）。`claim`（:332-380）：live → cwd 冲突检查 + `reuseLive`（blank + preset 可复用 :383-401）；无存储记录 → `createAgent`；有记录 → cwd/复用判定（`!events.some('turn/start')` :361）→ 可复用走 `agents.resume` + `reuseSetup`（blank 复核 + `agent-preset/selected` append :404-414），不可复用 `createMinted`。`createAgent` → `ctx.agents.create({sessionId, agentOptions, meta:{cwd, agentPreset?}, setup})`（:436-451）。**native create 永远走原生 factory**。
- `composeAgent(presetId)`（:261-274）：无 `agentPresets` 服务 → setup 仅 `installModelSelection`；有 → `presets.resolve` + setup 内 `presets.mount(agentCtx, resolvedId)`。`agentOptions()` 用 `ctx.agentDefaultModel.currentSelection()` 的 live getter（:453-461）。

### Remote 方法全集（`@Remote` 装饰器，`dsh-api-session-controller@0.2.2-rc.5:src/index.ts`）

`list` :281、`search` :295、`create` :306、`selectModel` :316、`modelCatalog` :343、`openWorkspacePath` :373、`workspacePathApplications` :403、`rename` :436、`fork` :448、`prompt` :467、`attachment` :499、`updateQueue` :509、`cancel` :519、`page`（deprecated）:531、`events` :542、`observeEvent`（stream）:553、`observeProjections`（stream）:564、`state` :575、`observeState`（stream）:586、`wait` :597、`follow`（stream）:609、`projections` :620、`control`（stream）:630。

请求/响应形状（`dsh-api-session-controller@0.2.2-rc.5:src/types.ts`）：`SessionCreateRequest{workspaceId?,cwd?,sessionId?,agentPreset?}`（:268-277）、`SessionPromptRequest{requestId,sessionId,mode:'queue'|'steer',content,clientTimeZone?}`（:324-332）、`SessionUpdateQueueRequest{sessionId,itemId,action}`（:354-358）、`SessionCancelRequest{sessionId}`（:366-368）、`SessionSelectModelRequest extends ModelSelection {sessionId}`（:288-290）。

各方法对 Agent 的触达：`prompt` → `resolveAgent`（**冷会话先恢复**）→ `agent.followup`/`agent.steer`（`dsh-api-session-controller@0.2.2-rc.5:src/commands.ts:322,373-374`）；`selectModel` → `resolveAgent` → `agent.model.select`（:167,:179）；`rename` → `resolveAgent` → `sessionTitle.rename(agent.session,…)`（:203,:209）；`fork` → 观察源 → `agents.create`（**fork 出的子 session 走原生 factory**，`dsh-api-session-controller@0.2.2-rc.5:src/commands.ts:279-292`）；`updateQueue` → `agents.get` 未命中再 `resolveAgent`（冷恢复）→ `inbox.replace/remove` + `agent.steer`（:465-512）；`cancel` → **只 `ctx.agents.get`，冷会话不恢复**，直接 `session/not-found`（:527-534）→ `agent.cancel({kind:'user'},{keepInbox:true})`（:538）；`state`/`observeState` → `agents.get` 命中给 live 态（`cursor=session.seq-1, active:true, queue=queueItems(inbox), running=status==='running'`），未命中走 `historyController.usingObservation` **被动观察不恢复**（`dsh-api-session-controller@0.2.2-rc.5:src/state/controller.ts:134-162`）；`wait` → live 时 `agent.whenIdle()` 竞速（:200-208）；`list`/`search` → `listState` 只读持久层，**不恢复任何 agent**（`dsh-api-session-controller@0.2.2-rc.5:src/index.ts:281-299`）。

### 会话列表与外部 session 可见性

- `list()`：`ctx.sessionQuery.listSessions` 全量记录 → live 的 `ctx.sessions.get` 命中走 `summaryFor`，其余 `header.cwd!==undefined` 的冷记录走 `summarizeCold`（`dsh-api-session-controller@0.2.2-rc.5:src/list.ts:145-178`）；`agentAvailable = ctx.agents.get(id)?.session===session`（:131）、`running = status==='running'`（:133）；冷行 `agentAvailable:false, running:false`（:186-188）。**外部 session 只要 `meta.cwd` 在创建时写入 header，重启后即出现在原生列表**；`header.cwd===undefined` 的记录被冷路径过滤（:157）。
- `agent/created`/`agent/disposed` 触发 `api-session/added|removed`（`dsh-api-session-controller@0.2.2-rc.5:src/index.ts:225-236`；`publishAgentAvailability` 要求 `ctx.sessions.get(agent.id)===agent.session` :231）；`agent/status`→`api-session/status`、`agent/error`→`api-session/error`、`session/event` user 消息→`api-session/activity`（:237-246）。
- typert 远程解析 `agent`/`session`/host `agent` context 全部经 `resolveAgent`（`dsh-api-session-controller@0.2.2-rc.5:src/agent.ts:129-143`）——**任何经 Remote 的 agent 寻址调用都会触发冷恢复**。
- `follow`（`dsh-api-session-controller@0.2.2-rc.5:src/web/controller.ts:32-77`）：`activate:true` 且 `header.origin!=='subagent'` 且 `observation.source==='prepared'` 时 `promote()` 在交付 opening snapshot **之前**启动后台 `resolveObservedAgent`（:62-71；`dsh-api-session-controller@0.2.2-rc.5:src/index.ts:253-264`）——即「用户打开会话」是最主要的冷恢复触发点；失败只发 `api-session/error`，不使 follow 失败（`dsh-api-session-controller@0.2.2-rc.5:src/index.ts:258-261`）。
- `ctx.sessionQuery`（`dsh-session-query@0.2.2-rc.5:src/index.ts:98-188`）：`observeSession`（:140，被动观察不恢复）、`inspectSession`（:155）、`listSessions`（:186）、`readSession`（:196）；`SessionObservation{source:'live'|'prepared',header,inheritedEventCount,events,cursor,revision?,projections?}` + `retain()`（`dsh-session-query@0.2.2-rc.5:src/observation.ts:17-41`）。基线 profile 中 `session-query-sqlite` 以 `path:':memory:'`、`openAt:'never'` 挂载（`dsh-base@0.2.2-rc.5:cordis.patch.yml:157-161`）——服务在、内容搜索禁用。

## 6. 插件持久化存储

**静态源码**。宿主 profile 挂载 `storage` + `storage-json`（`root: dshHomePath('storages')`）+ `storage-domain`（`backend:'json'`）（`dsh-base@0.2.2-rc.5:cordis.patch.yml:179-190`）。

- `ctx.storage`（`Storage extends Service`）：`backend: BackendRegistry`（`register(name,backend)`/`get(name)`/`names()`，`dsh-storage@0.2.2-rc.5:src/registry.ts:25-60`）、`mount(form,facility)`/`form(form)`/`domain` getter（`dsh-storage@0.2.2-rc.5:src/index.ts:47-92`）。`StorageBackend{kv?:KvFacet,close()}`；`KvFacet.open(descriptor)→KvUnit`；`KvUnitDescriptor{name,version,tables,hasGlobal,layout?,compatibleVersions?}`；`KvUnit{loadAll,putRecord,deleteRecord(s),backupRecord?,setGlobal,close}`（`dsh-storage@0.2.2-rc.5:src/backend.ts:17-27,30-44,47-76,88-168`）。`UNIT_NAME_RE=/^[a-z][a-z0-9_]*$/`（:10）。
- `ctx.storageDomain`（`DomainFacility`，`dsh-storage-domain@0.2.2-rc.5:src/index.ts:69-195`，插件 `apply` 提供 :217-237）：`open<S extends DomainSpec>(spec)→Promise<Domain<S>>`（:103-174；单开强制 :104-107；后端路由 `config.backend`/`routes` :52-62,:109-110；`invalid-record` 校验 + `backup-and-skip` 策略 :119-151）。`ctx.storage.domain` 是同一设施的 `StorageForms` 入口（:29-33,:90-92）。
- `DomainSpec{name,version,layout?,compatibleVersions?,invalidRecords?,global?,tables}`（`dsh-storage-domain@0.2.2-rc.5:src/spec.ts:35-72`）；`defineDomain`/`domainTable`/`descriptorOf`（:91-163）；`Domain<S>{name,global,table(name),close()}`（`dsh-storage-domain@0.2.2-rc.5:src/domain.ts:115-137`）；`KvTable{get,entries,keys,size,put,delete,deleteMany,update}`（:43-108）；`DomainGlobal{get,set}`（:20-36）。写路径：写链串行 → 后端持久 → 内存 → `domain/changed` 事件（`dsh-storage-domain@0.2.2-rc.5:src/domain.ts:1-10`；事件 `{domain,table,key,operation:'put'|'deleted',value?}` `@mode emit`，`dsh-storage-domain@0.2.2-rc.5:src/events.ts:11-47`）。
- `storage-json`：`JsonStorageBackend` 注册为 backend `'json'`，`Config{root}` 必填（`dsh-storage-json@0.2.2-rc.5:src/index.ts:18-36,39-62`）；每 unit 一个 `<unit>.json` 或 `<unit>/` 目录、原子重写（:1-5）。
- **结论性事实**：插件自有 durable 记录的公开路径是 `ctx.storageDomain.open(defineDomain({...}))`（或 `ctx.storage.backend.get('json').kv.open` 直用后端，但 domain 层才是推荐消费面）；数据落在 `dshHomePath('storages')` 下，按 profile 隔离。

## 7. Composer / 新建会话 UI

**静态源码**。

- 原生客户端创建路径：`UiWorkspace.startSession(workspaceId?, options?: StartSessionOptions)`（`dsh-client-ui-workspace@0.2.2-rc.5:src/client/navigation.ts:337-368`）→ `openWorkspace` → `connectBlank`（blank 复用 + `agentPreset` 匹配 :215-250）→ `sessions.create({workspaceId?,sessionId?,agentPreset?})`（:257-270）→ client `ISessions.create` → `remote.session.create`（`dsh-api-session-controller@0.2.2-rc.5:src/client/sessions/manager.ts:490-505`；contract `dsh-api-session-controller@0.2.2-rc.5:src/client/contract/sessions.ts:88-93`）。`StartSessionOptions extends DraftInitializationOptions {agentPreset?}`（`dsh-client-ui-workspace@0.2.2-rc.5:src/client/navigation.ts:34-37`）。`agent-preset` 包的 `startCreatorDraft` 即以 `agentPreset:'cordis'` 调 `startSession`（`dsh-client-ui-agent-preset@0.2.2-rc.5:src/client/index.ts:216-222`）。
- 公开客户端扩展点（`dsh-client-ui-slots@0.2.2-rc.5`）：`SlotMap{}`/`SlotFactoryMap{}`/`LocaleNamespaceMap{}` 声明合并点（`dsh-client-ui-slots@0.2.2-rc.5:src/index.ts:26-39`）；`SlotEntryDef{kind:'single'|'list'|'keyed'|'chain'|'hoc', scope:'root'|'session-maybe'|'session', inline?,owner?,keyProps?,hookContext?,inject?}`（:116-140）；`ChildrenDecl` 让父注册声明并独占子 slot（:182）；`SlotCore.register(options, component)→disposer`（:1266）；`ctx.slots.inject(key, fn)` 以 key 存在性门控嵌套注册（用法见 `dsh-client-ui-agent-preset@0.2.2-rc.5:src/client/index.ts:246,283`）。已存在的挂点：`conversation.hero.agentPreset`、`conversation.session.header.actions`（id `'agent-preset'` order -10）、`plugins.add.actions`、`settings.section`（`dsh-client-ui-agent-preset@0.2.2-rc.5:src/client/index.ts:226-246,283`）。
- 结论性事实：原生「新建」只产原生 Agent（经 `session.create` → factory）；插件要加「agent/runtime 选择」需在 composer/sidebar 的 slot 上注册自己的入口（如 hero 或 header actions），由插件 Remote API 创建 External Session 后 `uiWorkspace.openSession(id)` 交给原生会话视图。插件包 `dsh.client.inject` 已含 `dsh-client-ui-sidebar` 等（`packages/plugin/package.json:158-166`）。

## 8. 冷恢复触发与最早拦截点

**静态源码**。重启后**没有**任何 eager resume：`list`/`search`/`state`/`page`/`events`/`projections`/`observeEvent`/`observeProjections`/`observeState`/`control` 全部走被动读（§5）；唯一的 resume 入口是 `ApiSessionAgentController.resolve`（`dsh-api-session-controller@0.2.2-rc.5:src/agent.ts:164-210`），被以下触发：

1. `follow` 带 `activate:true`（打开会话；`dsh-api-session-controller@0.2.2-rc.5:src/web/controller.ts:62-71` → `promote` → `resolveObservedAgent` `dsh-api-session-controller@0.2.2-rc.5:src/index.ts:253-264`）；
2. 任何命令方法的 `resolveAgent`：`prompt`、`selectModel`、`rename`、`updateQueue`（冷时）、`fork` 的源观察不恢复但 fork 产物走 factory；
3. typert Remote 解析 `agent`/`session`/host `agent` context（`dsh-api-session-controller@0.2.2-rc.5:src/agent.ts:129-143`）——任何按 agent 寻址的远程调用。

最早拦截点：`agents.resume` 在 `initializeAgent` 内部于 `agents.enter`（:637）→ `agents.announce`（:638）→ `ctx.serial('agent/created')`（`dsh-agent@0.2.2-rc.5:src/index.ts:564-568`）处派发。插件的 `agent/created` **serial** 监听器在此抛错即可否决原生恢复（回滚见 §3）；更早的 `session/created` 监听器（`dsh-session@0.2.2-rc.5:src/index.ts:1367-1396`，同步抛错即否决、置 `'failed'` 不可重试）也能在 agent 进入前否决整个创建，但会连 session attach 一起回滚。判定「该 session 是否外部」的只读依据：`sessionPersistence.stat(id).header`（不取写所有权，§4）或 `sessionQuery.observeSession` 的 `header`（§5），以及创建时写入的 `meta.agentPreset`/插件自有 binding 存储（ADR-0004 决策 4 以插件存储为准）。

## 可行性结论（ADR-0004 决策 2–5）

| 决策                                         | 结论                                         | 依据                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **2. 独立创建事务**                          | **FEASIBLE（公开 API）**，但需自实现事务本体 | `sessions.prepare/enter/announce`、`sessionPersistence.create/open('write')`、`agents.enter/announce`、`AgentSetup(Commit)` 全部为包入口公开符号（§2 表）；`ReactLoopAgent`/`initializeAgent`/`resumeWith`/`StoredSession`/`appendUnstoredSuffix` 为 `dsh-agent-loop` 模块私有不可复用（`dsh-agent-loop@0.2.2-rc.5:src/index.ts:160-173,464,690,705,764`）。插件须自持写句柄生命周期：`handle.append` best-effort + `session/flush`/`close` 屏障（`dsh-session-persistence@0.2.2-rc.5:src/index.ts:124-143,187`；jsonl 路由 `dsh-session-persistence-jsonl@0.2.2-rc.5:src/storage.ts:549-568`）。live 事件自动落盘的前提是 session 已 `announce`。                                                                              |
| **3. Runtime-aware 创建入口 + 原生视图复用** | **FEASIBLE（公开 API）**                     | 原生 prompt/stop/queue/selectModel 全部经 `ctx.agents.get`→公开 `Agent` 方法（§1 调用点清单）；插件 Remote API（typert `@Remote` 模式，`dsh-typert-protocol@0.2.2-rc.5:src/index.ts:236-300`）+ 客户端 slot 入口（§7）即可；创建后原生 `follow`/`state`/`list` 直接可用（§5；`header.cwd` 必填才进冷列表）。注意 `session/fork` 远程方法会把外部 session fork 成**原生** agent（`dsh-api-session-controller@0.2.2-rc.5:src/commands.ts:279-292`）——M3 需决定是否在 `agent/created` 拦截 fork 产物或接受该行为。                                                                                                                                                                                                                 |
| **4. Fail-closed 冷恢复**                    | **FEASIBLE（公开 API）**                     | `agent/created` 为 `@mode serial`，监听器抛错 → `announce` reject → `initializeAgent` 回滚（`dsh-agent@0.2.2-rc.5:src/index.ts:551-573`；`dsh-agent-loop@0.2.2-rc.5:src/index.ts:638,643-656`）；回滚配对 `agent/disposed`/`session/disposed`、已写事件保留不损坏日志（§3）。「是否外部」判定可用 `sessionPersistence.stat`/`observeSession` header + 插件 binding 存储（§8）。竞态窗口：并发 resume 由 `resumes` Map 与 `open('write')` 单写者去重（`dsh-api-session-controller@0.2.2-rc.5:src/agent.ts:175-179`；`dsh-agent-loop@0.2.2-rc.5:src/index.ts:790-795`），veto 在 announce 阶段生效，先到者赢、后到者得 `session/writer-held`/`gateway/internal`（`dsh-api-session-controller@0.2.2-rc.5:src/agent.ts:199-208`）。 |
| **5. 模型选择隔离**                          | **FEASIBLE（公开 API）**                     | ExternalAgent 的 `model` 成员是 `Model` 接口（`current/select`），`select()` 语义由实现自定——拒绝实现即可；原生 `selectModel` 远程方法会调 `agent.model.select`（`dsh-api-session-controller@0.2.2-rc.5:src/commands.ts:179`），ExternalAgent 返回拒绝/空操作即隔离。`AgentModel`/`installModelSelection` 是公开导出可复用（`dsh-agent@0.2.2-rc.5:src/index.ts:23`；`dsh-agent@0.2.2-rc.5:src/model-selection.ts:98-174`），但 ADR-0004 要求拒绝原生选择，故 ExternalAgent 应自带 `Model` 实现；外部配置面走插件自有 Remote/Config（M5）。                                                                                                                                                                                      |

**意外发现 / 需注意**：

1. `header.agentPreset` 是持久字段且 `reuseLive`/`restoreBlank` 会按它恢复 preset（agent.ts:390-400；navigation.ts:279-291）——**M6 复审后结论反转**：external session 现在**故意写入未注册哨兵** `agentPreset: 'dsh-ear'`（`EXTERNAL_SESSION_AGENT_PRESET`）。原预判「不设 agentPreset 可避开 preset 恢复」只覆盖 `reuseLive`/`restoreBlank`，漏掉了 `resumeObserved`→`composeAgent`→`presets.resolve` 这条更早的冷恢复路径——哨兵正是利用它让插件缺席时原生接管 fail closed。配套：scope 预绑定封锁 `agent-preset/selected` 覆写哨兵。注意 `session/create` 的 `claim`/`reuseSetup` blank-reuse 用**请求方** preset、不读 header 哨兵（残余，见 `docs/architecture/dsh-integration.md` §5）。
2. `cancel` 远程方法**不恢复冷会话**（commands.ts:527-534）——外部 session 冷态下 Stop 返回 `session/not-found`，插件如需冷态取消语义要在自有 API 处理。
3. `fork` 远程方法对外部 session 产出原生子 agent（commands.ts:264-292），其新 session id 无 binding，`agent/created` veto 不会命中——是否需要额外防护是 M3 设计点。
4. `appendPluginRecord` 的 `plugin:` 记录强制 `ignorable:true` 且不进模型面（`dsh-session@0.2.2-rc.5:src/index.ts:929-946`；`dsh-session@0.2.2-rc.5:src/types.ts:537-545`），但上游文档限定 experimental 调用方（:482-484）——ADR-0007 已裁定为受限依赖，运行时公开可用。
5. `session-query-sqlite` 在基线 profile `openAt:'never'`/`:memory:`（`dsh-base@0.2.2-rc.5:cordis.patch.yml:157-161`）——`listSessions`/`observeSession`/`readSession` 可用，内容搜索不可用；插件不应依赖 search。
6. 插件 `peerDependencies` 目前不含 `dsh-session-persistence`、`dsh-session-query`、`dsh-session-projection`、`dsh-storage*`（`dsh-storage*` 仅在 devDependencies）——M3 消费这些服务前需按不变量 5 同步 peers/allowlist/compat 契约。

## 9. Phase B 原生模型/会话接缝事实（真实 Host 验证）

证据：`tests/integration/dsh-host-native-seams.probe.spec.ts`（P1–P5）与 `artifacts/native-seams/2026-12-13/probe-run.log`；实现与决策见 [ADR-0009](../decisions/ADR-0009-native-session-integration.md)。

| 事实                                                 | 结论                                                                                                                                                                                                                                              | 依据                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 插件 `LlmAdapter` 进入原生 catalog                   | `ctx.llm.registerAdapter([provider], adapter)` 后 `modelCatalog().groups` 出现该 provider 组；`selectModel` 校验 catalog + `resolveCallConfig` 后调用 `agent.model.select`                                                                        | P1：`probe-ext` 组 + `m1/m2`；`selectModel` 成功 |
| 虚拟 stream 失败关闭                                 | 原生回合在 step 内调用虚拟 `stream()`；抛出后 `turn/end reason=error`，无 assistant 消息                                                                                                                                                          | P1 日志 `turnEnds` 为 error                      |
| `agent/pre-step` 可拦截                              | 根上下文监听器返回 `{kind:"reject"}` 时回合以 `blocked` 结束、不调用 stream；`next()` 放行                                                                                                                                                        | P4                                               |
| 默认模型被后台写入                                   | `selectModel` 先 `agent.model.select`（append），再 `void agentDefaultModel.saveSelection(selected)`；事件监听器内读取 `currentSelection()` 仍是旧值，事件后短延迟内变为新值                                                                      | P1 `immediate` vs `settled`                      |
| 默认模型可恢复                                       | 在后台保存后 `saveSelection(prev)` 生效，且重启后仍为真实默认                                                                                                                                                                                     | P5                                               |
| live external session 不可被原生 adopt               | `session.create({workspaceId, sessionId: E})` 在 `agentPresets.select` 阶段被 scope 预绑定拒绝（`gateway/internal`），不产生接管                                                                                                                  | P2                                               |
| external 的 `model/selection` 投影可见               | ExternalAgent 会话追加 `model/selection` 后 `projections().values.modelSelection.next` 可见；原生 `selectModel` 的跨 Harness/普通模型选择由集成服务承接新会话（`plugin:dsh-ear/handoff` 记录 + 客户端导航），不再返回 `session/model-unavailable` | P3（2026-12-13 探针）+ 承接改造                  |
| Harness 推理等级进入原生 picker                      | ACP `thought_level` 的 values 经发现持久化后由虚拟 adapter 以 `reasoning` 暴露；`modelCatalog` 的虚拟 provider 组带 `efforts`/`defaultEffort`，选中的 effort 写入 Harness `thought_level`                                                         | agy 实测（low/medium/high/xhigh）+ 单测/集成测试 |
| 虚拟标签不污染部署默认                               | 选择虚拟模型（promotion 或跨 Harness handoff）后，控制器后台保存的虚拟选择会被多延迟恢复为上一个真实默认                                                                                                                                          | 探针 P5 + `dsh-host-native-model` 用例           |
| `session.append` 不可在 `session/event` 监听器内重入 | 重入 append 抛 `session append cannot reenter while another append is being published`；旁路写入必须 defer 到微任务/事件循环下一拍                                                                                                                | Phase B 实现中实测（fail-closed 回退修复）       |
| 删除 Harness 不被历史会话阻塞                        | GUI 注册表删除只移除启动定义与虚拟 provider 路由，不关闭/删除已有会话；已有会话本次运行期间继续，重启后不可恢复（历史保留）                                                                                                                       | 单测 + 设置页 e2e                                |
| 提升时机                                             | 选择虚拟模型时 blank 原生会话仍持有原生 Agent，不能原地替换；可在同一 cwd 创建 ExternalAgent 会话并经投影导航                                                                                                                                     | P1/P2 + `host-native-model` 验收                 |

实现位置：`packages/adapter-dsh/src/native/`（`runtime-config.ts`、`virtual-models.ts`、`service.ts`）、`packages/adapter-dsh/src/agent/harness-selection.ts`（模型 + 推理等级写入）、`packages/adapter-dsh/src/service.ts`（跨边界承接）；组合根 `packages/plugin/src/service.ts`（发现探针）；客户端 `packages/plugin/src/client/runtime-settings.tsx`（设置页）、`surfaces.tsx`（promotion/handoff 导航）。
