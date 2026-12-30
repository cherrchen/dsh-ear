# 公共 API 参考

本文件是**手写维护**的稳定参考：覆盖本插件对外暴露的全部公共面——包 exports、两个 cordis 服务（`ctx.externalAgentRuntime` / `ctx.externalAgentDsh`）、`externalAgentRuntime` Remote namespace，以及消费方会碰到的关键契约类型与错误码。类型的唯一事实来源是源码（`packages/contracts/src/*`、`packages/adapter-dsh/src/{service,remote}.ts`）；本文与源码冲突时**以源码为准**并视为本文档 bug。

稳定性约定：标注 **stable** 的签名在插件 0.x 期间保持语义兼容（字段只增不改名）；标注 **internal** 的导出仅供本仓库测试/内部包使用，不构成对第三方的承诺。

## 1. 包 exports（`dsh-ear`）

| export        | 内容                                                                                         | 面向对象      |
| ------------- | -------------------------------------------------------------------------------------------- | ------------- |
| `.`           | cordis plugin `apply`（组合根；正常安装由 `dsh plugin add` 挂载）                            | DSH 组合      |
| `./compat`    | 兼容门禁模块（`externalAgentRuntimeCompat` 服务提供者）                                      | 组合 patch 行 |
| `./service`   | 宿主服务半部（组合根本体：runtime + adapters + Remote + 投影）                               | 组合 patch 行 |
| `./client`    | 浏览器客户端闭包（`lib/client.js`；React 外部共享）                                          | web 客户端图  |
| `./contracts` | **仅类型**（无运行时值）：`lib/types/contracts/*.d.ts`，与 `packages/contracts/src` 一一对应 | 第三方消费者  |

第三方插件**不需要也不应该** import 本包的任何**运行时** export——消费面是 cordis 服务槽（§2）与 Remote namespace（§4）。`dsh-ear/contracts` 是唯一例外：一个 type-only 子路径（`exports` 中无 `default`），供消费方编译期引用契约类型：

```ts
import type { ExternalAgentRuntimeApi, SessionInstructions } from 'dsh-ear/contracts'
```

`@dsh-ear/*` 内部包不发布到 npm；上述声明文件即其公共类型在发行包内的等价物。

## 2. cordis 服务

### 2.1 `ctx.externalAgentRuntime` — RuntimeService（stable）

组合根提供的运行时门面 = `ExternalAgentRuntimeApi` + `tools` + `dispose()`。定义见 `packages/contracts/src/runtime-api.ts`、`tools.ts`。

**Agent 定义与探测**

| 成员                           | 签名                                                                                                      | 语义                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listAgents()`                 | `() => readonly AgentDefinition[]`                                                                        | `agents[]` 配置的全部定义；未配置时为空数组                                                                                                                                                                                                                                                                                                 |
| `probeAgent(agentId, signal?)` | `(id, signal?) => Promise<AgentProbe>`                                                                    | 不建会话地探测：`reachable`/`auth`/`agentInfo`/`protocolVersion`/`problems`                                                                                                                                                                                                                                                                 |
| `createSession(req)`           | `(CreateSessionRequest) => Promise<RuntimeSessionHandle>`                                                 | `req = {agentId, cwd, sessionId?, host?, instructions?, prepareEvents?, prepareTools?, signal?}`；未协商 `session.systemPromptAppend` 时传入 `instructions` 抛 `UNSUPPORTED`。首次附着前依次调用 [`prepareEvents`](../architecture/session-lifecycle.md#6-事件) 和 [`prepareTools`](../guide/tool-contribution.md)                          |
| `resumeSession(id, opts?)`     | `(RuntimeSessionId, {signal?, attach?: 'eager'\|'lazy', instructions?}) => Promise<RuntimeSessionHandle>` | 重挂持久化 binding；`lazy` 校验 binding 后返回 detached 句柄，首次输入才真正 attach；`closed`/`unrecoverable` binding 抛 `INVALID_STATE`/`RESUME_UNAVAILABLE`，无 binding 抛 `NOT_FOUND`；binding 带 `instructionsVersion` 时必须给出同版本 `instructions`（冷挂缺/错版本或多余 instructions 抛 `CONFLICT`；live 会话以保留副本逐字段比对） |
| `getSession(id)`               | `(RuntimeSessionId) => RuntimeSessionHandle \| undefined`                                                 | 仅内存中持有的 live 句柄；冷会话与尚未提交的 provisional create 返回 `undefined`                                                                                                                                                                                                                                                            |
| `manageCache(req)`             | `({action:'keep-alive'}) => Promise<void>`                                                                | 预留的 harness 缓存管理缝；未观察到 `cacheManagement` 能力前一律抛 `UNSUPPORTED`                                                                                                                                                                                                                                                            |
| `getBinding(id)`               | `(RuntimeSessionId) => Promise<RuntimeBinding \| undefined>`                                              | 持久化 binding（live 或冷）                                                                                                                                                                                                                                                                                                                 |
| `listBindings()`               | `() => Promise<readonly RuntimeBinding[]>`                                                                | 全部 binding                                                                                                                                                                                                                                                                                                                                |
| `tools`                        | `ToolContributionApi`                                                                                     | 见 §2.3                                                                                                                                                                                                                                                                                                                                     |
| `dispose()`                    | `() => Promise<void>`                                                                                     | 组合根统一调用；消费方不调用                                                                                                                                                                                                                                                                                                                |

**`RuntimeSessionHandle`**（`runtime-api.ts`，stable）

| 成员                               | 签名 / 行为                                                                                                                                                                                                                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                               | `RuntimeSessionId`                                                                                                                                                                                                                                                                                                 |
| `snapshot()`                       | `=> RuntimeSessionSnapshot`（binding + `state` + `canRefreshBlankSession` + `capabilities?` + `activeTurnId?` + `execution` + `queued` + `failure?`）；`execution` 初值 `'idle'`                                                                                                                                   |
| `capabilities()`                   | `=> AgentCapabilities \| undefined`（未 attach 时 `undefined`）                                                                                                                                                                                                                                                    |
| `submit(content, opts?)`           | `(readonly InputContent[], {mode?: 'queue'\|'steer', inputId?}) => Promise<SubmitReceipt{inputId, disposition: 'queued'\|'started'\|'steered', turnId?}>`；steer 未协商抛 `UNSUPPORTED`，closing/closed/failed 抛 `INVALID_STATE`                                                                                  |
| `withdraw(inputId)`                | `=> boolean`（仍在队列则移除）                                                                                                                                                                                                                                                                                     |
| `cancel(opts?)`                    | `({clearQueue?}) => Promise<void>`；idle 时 no-op；等待 harness 确认或 cancel grace 到期的强制关闭；Harness 不能 cancel 时抛 `UNSUPPORTED`。**不要在 `subscribe` listener 里自 await `cancel()`**——listener 在事件分发路径内同步调用，await 一个要等分发完成的取消会自等；handler 内发起取消请用 `requestCancel()` |
| `requestCancel(opts?)`             | `({clearQueue?}) => void`；与 `cancel` 相同的同步发起但立即返回，结果经 snapshot `execution` 与 `turn.ended` 观察                                                                                                                                                                                                  |
| `configOptions()`                  | `=> readonly ConfigOption[]`                                                                                                                                                                                                                                                                                       |
| `setConfigOption(id, v)`           | `(optionId, value) => Promise<readonly ConfigOption[]>`；不支持抛 `UNSUPPORTED`，未知 option/值抛 `INVALID_INPUT`                                                                                                                                                                                                  |
| `respondToPermission(id, outcome)` | `(PermissionRequestId, PermissionOutcome) => void`；请求已不 pending 抛 `NOT_FOUND`                                                                                                                                                                                                                                |
| `subscribe(listener)`              | `(RuntimeEventListener) => () => void`（退订函数；listener 不得抛错）                                                                                                                                                                                                                                              |
| `whenIdle()`                       | `=> Promise<void>`（无 turn 在跑且队列空）                                                                                                                                                                                                                                                                         |
| `attach()`                         | `=> Promise<void>`，在当前句柄上恢复连接，已连接时无须重连。可在提交前配置模型，不会自行提交输入。                                                                                                                                                                                                                 |
| `refreshBlankSession(opts?)`       | `({allowEmpty?: boolean}) => Promise<void>`，仅当 `snapshot().canRefreshBlankSession` 为真时可替换未使用、空闲且没有子会话的原生会话。运行时会再次检查条件。`allowEmpty` 允许移除最后一组工具后建立无端点的连接。                                                                                                  |
| `detach()`                         | `=> Promise<void>`（释放连接，binding 保持 `active`，native 会话不动）                                                                                                                                                                                                                                             |
| `close()`                          | `=> Promise<void>`（关 native 会话 + binding → `closed`，终态）                                                                                                                                                                                                                                                    |

`handle.cancelChildSession(childId: ExternalSessionId): Promise<void>` 使用 Harness 子会话 ID。未知 ID 返回 `NOT_FOUND`，未通告取消返回 `UNSUPPORTED`。`child-session.updated` 提供 `ChildSessionSnapshot`，省略 `parentId` 表示直属根会话。`child-session.event` 按 `childId` 包装独立事件；`PermissionRequest.childSessionId` 标识审批来源。`session.message` 和工具内容 `type: 'session'` 不证明所有权。

### 2.2 `ctx.externalAgentDsh` — DshIntegrationService（stable）

DSH 宿主侧门面（`packages/adapter-dsh/src/service.ts`），在 `externalAgentRuntime` 之上多一层宿主生命周期。服务未启动（`ctx.effect` 的 `start()` 完成前）调用会抛错。

| 成员                                        | 签名 / 语义                                                                                                                                        |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime`                                   | `=> ExternalAgentRuntimeApi`（与 §2.1 同一对象）                                                                                                   |
| `liveAgents()`                              | `=> ReadonlyMap<SessionId, LiveExternalAgent>`（仅当前内存中的 live agent）                                                                        |
| `createSession({agentId, cwd, sessionId?})` | `=> Promise<LiveExternalAgent>`；完成 runtime 会话 + DSH session 发布 + agent 注册 + workspace attach 全事务                                       |
| `resumeSession(sessionId)`                  | `=> Promise<LiveExternalAgent>`；冷 binding 走 `attach:'lazy'` 重注册（不启动 Harness）                                                            |
| `getBinding(sessionId)` / `listBindings()`  | 同 runtime 侧，参数为 DSH `SessionId`                                                                                                              |
| `closeSession(sessionId)`                   | 显式关闭：live agent 直接关；冷 binding 走 lazy resume→close（**不 spawn Harness**）；无 binding 抛 `NOT_FOUND`；binding 无法恢复时直接落 `closed` |

`LiveExternalAgent = { agent: ExternalAgent, session: Session, runtime: RuntimeSessionHandle, binding: RuntimeBinding, dispose(): Promise<void> }`（dispose 顺序：agent → registries → persistence → scope）。

`setNativeSubagents(sessionId, enabled)` 与 `cancelChildSession(sessionId)` 使用 DSH ID，分别指外部父会话与 Harness 子会话投影。`agents[].nativeSubagents` 和注册表同名布尔值只决定新会话的初始授权，缺省为 `false`。开关与运行条件见[使用指南](../guide/using-external-agents.md#7-子智能体)。

内置贡献者 `dsh-ear.native-subagents` 的工具（MCP 实际名称以 `tools/list` 为准）：

- `dsh_subagent_start({description, prompt, name?, request_id?})` 返回 `id`、`name`、`state`。同一会话重复键复用任务，参数不同返回 `CONFLICT`。
- `dsh_subagent_status({id?, wait_seconds?})` 查询单项或全部，最多等待 45 秒，返回状态、可用结果和未读消息；文本结果最多 32,000 字符。消息已读标记不跨重启。
- `dsh_subagent_cancel({id})` 仅处理该会话的委派，已结束任务保持原结果。其他会话的任务返回 `NOT_FOUND`。

### 2.3 `runtime.tools` — ToolContributionApi（stable）

`tools.contributor(id)` → `ToolContributor` facade（只能操作自己的工具）：

| 成员                              | 签名 / 语义                                                                                                                                                                           |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `register(def, handler)`          | `(ContributedToolDefinition, ToolHandler) => ToolRegistration`；name 限 `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`；重名 `CONFLICT`，schema/名字非法 `INVALID_INPUT`，dispose 后 `INVALID_STATE` |
| `attach(sessionId, toolId)`       | `=> Promise<ToolExposure>`（`exposed`/`pending`/`refresh-unverified`/`unavailable{reason}`；只注入不授权）                                                                            |
| `detach(sessionId, toolId)`       | `=> Promise<void>`                                                                                                                                                                    |
| `grant(sessionId, toolId, opts?)` | `(…, {expiresAt?, maxCalls?}) => ToolGrant`（授权执行，可吊销）                                                                                                                       |
| `revoke(grantId)`                 | `=> void`（幂等；之后调用被拒）                                                                                                                                                       |
| `list(sessionId)`                 | `=> readonly SessionToolView[]`（definition + exposure + `authorized`）                                                                                                               |
| `dispose()`                       | `=> Promise<void>`（幂等；吊销该 contributor 全部 grant/attach/registration——插件卸载语义）                                                                                           |

`ToolHandler = (args: JsonObject, ctx: {executionId, sessionId, toolId, grantId, signal}) => Promise<{content: OutputContent[], structuredContent?, isError?}>`；`signal` 在超时/取消/revoke/会话关闭/contributor dispose 时 abort。执行时逐项重检，拒绝原因记入 `ToolAuditRecord.denied.reason`（`ToolDenialReason` 枚举：`unknown-tool`/`tool-disposed`/`stale-tool-generation`/`not-attached`/`no-grant`/`grant-revoked`/`grant-expired`/`grant-exhausted`/`session-not-active`/`session-cancelling`/`contributor-disposed`/`invalid-arguments`）。

## 3. 关键契约类型（contracts，stable）

- **`AgentDefinition`**：`{id, displayName, runtimeId, launch:{command,args,env?,envPolicy?,passEnv?}, flavor?, hostCapabilities?{fileSystem?,terminal?}, runtimeOptions?}`——只描述启动事实；`env` 可能含敏感值；`envPolicy` 默认 `minimal`（[ADR-0010](../decisions/ADR-0010-harness-environment-inheritance.md)），`passEnv` 只含变量名。
- **`AgentProbe`**：`{definitionId, reachable, auth:'authenticated'|'required'|'unknown', agentInfo?, protocolVersion?, problems[]}`。
- **`RuntimeBinding`**：`{sessionId, runtimeId, agentDefinitionId, externalSessionId?, cwd, resumeStrategy:'resume'|'load'|'none', instructionsVersion?, host?{kind,ref}, status:'active'|'closed'|'unrecoverable', createdAt, updatedAt, revision}`——只持久化 instructions 的 `version`，`text` 由 live 会话私有保留用于重挂。
- **`SessionInstructions`**：`{version, text}`，均非空；协商式会话指令，仅以 append 语义下发（ACP `systemPrompt` append），无 override/兜底。
- **`ExecutionBoundary`**：`'idle'|'running'|'cancel-requested'|'confirmed'|'unknown'`——snapshot `execution` 与 `turn.ended.execution` 共用；`confirmed` 仅当 native prompt 真实完成/确认（含 harness 自认的 `cancelled` stop reason），强制关闭/detach/传输丢失/失败 prompt 一律 `unknown`。
- **`SessionState`**：`'starting'|'idle'|'running'|'detached'|'closing'|'closed'|'failed'`。
- **`TurnOutcome`**：`completed`/`cancelled`/`refused{reason?}`/`max-tokens`/`max-turn-requests`/`failed{failure}`。
- **`AgentCapabilities`**：`{session:{resume,load,fork,list,close,steering,cancel,systemPromptAppend?,childSessions?}, input:{text:true,image,audio,embeddedResource,resourceLink}, tools:{injection:'none'|'session-start'|…, transports:['stdio'|'http'|'sse']}, permissionRequests, plans, configuration, usageReporting?, cacheManagement?}`——每项是 `Capability = {supported:true} | {supported:false, reason}`；`noCapabilities()` 全不支持。
- **`RuntimeEvent`**（subscribe 收到的 `event` 字段，`RuntimeEventEnvelope{sessionId, seq, at, replay?, event}`）：`session.state`/`turn.started`/`turn.ended`/`message.delta`/`reasoning.delta`/`tool.observed`/`plan.updated`/`permission.requested`/`permission.resolved`/`config.updated`/`commands.updated`/`session.info`/`usage.reported`/`child-session.updated`/`child-session.event`/`session.message`/`extension{namespace,name,payload}`；`turn.ended` 另带 `execution?: ExecutionBoundary`（旧回放 envelope 可能缺省）。
  - **事件去重约定**：去重键是 `(sessionId, seq)` 且只在**同一个 live handle** 内单调；服务重建（宿主重启/插件重载）后 `seq` 重新从 0 计数，跨生命周期的 envelope 不得按 seq 去重。冷恢复/重挂后的历史回放 envelope 带 `replay?: true` 标记——需要区分实时与重放的消费方以该字段为准，不要靠 `at` 时间戳猜。
  - **Compaction / 折叠**：harness 何时折叠或压缩事件流（compaction）完全由厂商实现决定，runtime 不做任何时机承诺；消费方不得假设 `message.delta`/`reasoning.delta` 序列连续或按固定粒度到达，也不要把"某个 delta 之后应出现某事件"写进断言。
- **`ConfigOption`**：`{id, label?, category?: 'model'|'mode'|'effort'|…, value, options?: [{value,label?}], …}`（字段以 `events.ts` 为准）；`PermissionOutcome` 为 harness 提供选项 optionId 的选中结果。

## 4. `externalAgentRuntime` Remote namespace（stable）

wire 通道 `/api` → namespace `externalAgentRuntime`（`packages/adapter-dsh/src/remote.ts`）。每个方法签名为 `(request, signal)`，线上参数名即 wire 字段名；`signal` 贯穿取消。宿主侧 service 名 `externalAgentRuntimeRemote`。

| 方法                    | request                                                 | result                 | 说明                                                                                                     |
| ----------------------- | ------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------- |
| `listAgents`            | `EmptyRequest`                                          | 公开摘要数组           | 只返回 `id`、`displayName`、`runtimeId` 和可选的 `flavor`，完整定义仅限宿主 API                          |
| `probeAgent`            | `{agentId}`                                             | `AgentProbe`           | 失败映射见下                                                                                             |
| `createExternalSession` | `{agentId, cwd}`                                        | `{sessionId}`          | 完整创建事务（runtime + DSH session + agent + workspace attach）；兼容入口，GUI 主路径是原生提升         |
| `getBinding`            | `{sessionId}`                                           | `RuntimeBinding`       | 无 binding → `external-agent/not-found{kind:'binding'}`                                                  |
| `listBindings`          | `EmptyRequest`                                          | `RuntimeBinding[]`     |                                                                                                          |
| `configOptions`         | `{sessionId}`                                           | `ConfigOption[]`       | 仅 live runtime 会话；冷会话 → `external-agent/not-found{kind:'runtime-session'}`（先经原生面 resume）   |
| `setConfigOption`       | `{sessionId, optionId, value}`                          | `ConfigOption[]`       | 同上 live 限制                                                                                           |
| `respondToPermission`   | `{sessionId, requestId, outcome}`                       | `void`                 | 同上 live 限制                                                                                           |
| `closeSession`          | `{sessionId}`                                           | `void`                 | live 直接关；冷 binding lazy-close 不 spawn Harness；无 binding → `NOT_FOUND`→`external-agent/not-found` |
| `listRuntimes`          | `EmptyRequest`                                          | `RuntimeConfigView[]`  | cordis 配置 + GUI 注册表合并视图；只暴露环境变量键名                                                     |
| `detectKnownHarnesses`  | `EmptyRequest`                                          | `DetectedHarness[]`    | 只检查 Host `PATH` 上是否存在已知 Harness 可执行文件，不执行 Harness                                     |
| `createRuntime`         | `RuntimeConfigInput`                                    | `RuntimeConfigView`    | 注册 GUI 管理的 Runtime；环境变量值只保存在 Host                                                         |
| `updateRuntime`         | `RuntimeConfigPatch & {expectedRevision}`               | `RuntimeConfigView`    | 乐观 revision 更新；省略 `env` 字段保留全部，提供时按 key 合并                                           |
| `deleteRuntime`         | `{id, expectedRevision?}`                               | `void`                 | 删除启动定义与虚拟 provider 路由；已有绑定和历史保留                                                     |
| `setRuntimeEnabled`     | `{id, enabled}`                                         | `RuntimeConfigView`    | 停用后不再出现在原生模型选择器                                                                           |
| `probeRuntime`          | `{id}`                                                  | `AgentProbe`           | 连接检测，不创建会话                                                                                     |
| `discoverRuntimeModels` | `{id}`                                                  | `ModelDiscoveryResult` | 经短期 ACP 探针读取 `model`/`thought_level`；只返回结果，不落库                                          |
| `discoverDraftModels`   | `{command, args?, env?, envPolicy?, passEnv?, flavor?}` | `ModelDiscoveryResult` | 对未保存草稿做同上发现                                                                                   |
| `promoteSession`        | `{sessionId}`                                           | `{sessionId}`          | 显式提升 blank 原生会话；正常 GUI 路径由原生模型选择自动触发                                             |
| `acknowledgePromotion`  | `{sessionId, target}`                                   | void                   | 浏览器离开已提升的源会话后确认；`target` 必须等于持久化标记，随后写回真实模型并解除发送保护。幂等        |
| `setNativeSubagents`    | `{sessionId, enabled}`                                  | `{enabled, exposure}`  | 启用或撤销单个会话的 DSH 原生子 Agent 委派（ADR-0015）                                                   |
| `cancelChildSession`    | `{sessionId}`                                           | void                   | 停止一个 Harness 子会话；`sessionId` 是 DSH 投影会话 id，未通告取消时拒绝（ADR-0016）                    |

**错误映射**（`toRemoteError`）：runtime `NOT_FOUND`/`UNSUPPORTED`/`INVALID_INPUT` → `external-agent/not-found` / `external-agent/unsupported` / `gateway/bad-request`；其余一切（含 `UNAUTHORIZED`、`RUNTIME_*`、非 RuntimeError）→ `gateway/internal`。`getBinding`/`runtimeHandle` 的冷会话查找直接抛 `external-agent/not-found`（details `{sessionId, kind}`）。

客户端调用（无 zod 依赖的裸 RPC）：`ctx.connection.rpc.call('/api', 'externalAgentRuntime/<method>', {args: {request: {...}}})`——插件自带 client bundle 内的 `rpc.ts` 即此封装。

## 5. `RuntimeErrorCode` 全表（errors.ts，stable）

`UNSUPPORTED` `NOT_FOUND` `INVALID_STATE` `INVALID_INPUT` `CONFLICT` `AUTH_REQUIRED` `PROTOCOL_ERROR` `RUNTIME_EXITED` `RUNTIME_START_FAILED` `RUNTIME_FAILED` `RESUME_UNAVAILABLE` `CANCELLED` `TIMEOUT` `UNAUTHORIZED` `INTERNAL`——语义见 `errors.ts` 各行注释；`RuntimeError{code,message,details?}` + `toFailure()`/`isRuntimeError()`/`unsupported()`/`toRuntimeFailure()` 帮助函数同文件导出。

## 6. 服务注入与生命周期（stable 约定）

- 消费方 patch 行声明 `inject: ['externalAgentRuntime']`（或 `externalAgentDsh`）；服务缺席则该行不启动（cordis 语义）。
- 服务在 compat 门禁通过后才存在；门禁拒绝 = 插件整体"未安装"。
- 卸载顺序由 cordis 保证；贡献工具必须 `contributor.dispose()`（`ctx.effect` 清理）。
- Remote namespace 的 service 由 `externalAgentDsh` 提供；`externalAgentDsh` 的冷重注册在启动时 eager 执行（每个 active dsh binding 一次 persistence handle + log 读，runtime attach 仍 lazy）——规模化注意事项见 [dsh-integration §8](../architecture/dsh-integration.md)。
- **External Session header 契约**：每个 external session 的持久 header 携带 `agentPreset: 'dsh-ear'`（`EXTERNAL_SESSION_AGENT_PRESET`，adapter-dsh 导出）——一个**刻意未注册**的 preset id，使插件缺席时原生冷恢复经 `agentPresets.resolve` 以 `agent-preset/not-found` 失败关闭（第二道防线，第一道是 `agent/created` veto）。消费方/排障时把该字符串视为"此会话属 external runtime"的持久标记；它不是可选 preset，不要尝试注册或选择它。哨兵之前创建的旧会话没有该字段，仅有 veto 一层保护。
