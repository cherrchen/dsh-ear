# Generic ACP Adapter（`@dsh-ear/adapter-acp`）

本文描述 M2 交付的 Generic ACP Adapter：把 `AgentRuntimePort` / `AgentSessionPort` 实现到 `@agentclientprotocol/sdk` **2.12.1 稳定 v1 入口**之上。Port 职责见 [Port 与 Adapter 合同](./port-contracts.md)；本文只记录 ACP 特有的翻译与协商事实，类型签名以源码为准（`packages/adapter-acp/src/`）。

## 1. 边界

- Adapter 只做**翻译**：进程生命周期、JSON-RPC 方法映射、`SessionUpdate` → `RuntimeEvent` 投影。排队、Turn 身份、Binding、授权、事件封装全部在 core。
- 只使用稳定 v1 入口（`session/new|load|resume|close|list|set_config_option|set_mode|prompt|cancel`）；fork 等 unstable 入口不使用。
- `flavors/` 预留 `AcpFlavor` 钩子（`adjustLaunch`、`mapError`、`refineCapabilities`），由 `AgentDefinition.flavor` 选择；通用路径不依赖任何 flavor，M2 未内置具体 flavor。

## 2. 传输与进程（`transport/`）

- `connect()` spawn `definition.launch.command/args`；env 由 `launch.envPolicy` 决定（[ADR-0010](../decisions/ADR-0010-harness-environment-inheritance.md)）：默认 `minimal` = 平台系统基础变量 + `launch.passEnv` + `launch.env`；`inherit` = `process.env` + `launch.env`。进程 cwd 默认 `os.homedir()`（可用 `processCwd` 覆盖）；会话 cwd 经 ACP `session/new|load|resume` 的 `cwd` 传递。
- Unix：`detached: true`，关闭时对**进程组** SIGTERM → `shutdownGraceMs`（默认 3000ms）→ SIGKILL，避免 Harness 子进程泄漏。Windows 路径实现为 `taskkill /T /F`，**NOT VERIFIED**（本机验证仅 macOS arm64）。
- stderr 进 64 KiB 环形缓冲，只用于失败 details（截断，不含 env）。
- spawn ENOENT → `RUNTIME_START_FAILED`；进程退出/关闭 → `RuntimeConnection.onClosed(RUNTIME_EXITED)`（details 含 exit code/signal/stderr 尾部），主动 `close()` 除外。
- stdin/stdout 经 `ndJsonStream`；可选 `transcript` tap 记录全部 JSON-RPC 消息（in/out），供录制与调试。

## 3. 初始化与能力协商（`protocol/`、`session/connection.ts`）

- `initialize`：`PROTOCOL_VERSION`、clientInfo、clientCapabilities。`fs`/`terminal` 仅当 `AgentDefinition.hostCapabilities` 显式 opt-in **且** `HostServices` 提供对应 provider 时才声明并注册 handler（AD-05，默认零声明）。
- **永不自动调用 `authenticate`**（可能触发登录流程或写凭据）。`session/new|load|resume` 返回 `auth_required` → `AUTH_REQUIRED`，details 附带 initialize 通告的 authMethods（id/name，不含 secret）。
- 能力从 `noCapabilities()` 起按 initialize 响应逐项启用：

| 能力                                                 | 条件                                                                                                      |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| session.resume / load / close / list / cancel        | `agentCapabilities.sessionCapabilities.*` 对应项                                                          |
| session.fork                                         | 恒不支持（稳定 v1 无 `session/fork` 方法；即使 agent 通告 `sessionCapabilities.fork` 也无 wire 方法可用） |
| session.steering                                     | 恒不支持（ACP v1 无中途输入通道）                                                                         |
| input text/image/audio/embeddedResource/resourceLink | `promptCapabilities`（resourceLink 为基线）                                                               |
| tools.injection                                      | `'session-start'`（`mcpServers` 只在 new/load/resume 传递，v1 无运行中更新）                              |
| tools.transports                                     | `['stdio']` + `http`/`sse` 按 `mcpCapabilities`                                                           |
| permissionRequests / plans                           | 基线支持                                                                                                  |
| configuration                                        | 会话级细化：响应含 `configOptions` 或 `modes` 时 supported                                                |
| resumeStrategy                                       | `resume` → 否则 `load` → 否则 `none`                                                                      |

- 协议版本不匹配 / initialize 失败 → `PROTOCOL_ERROR`。
- `probe()` = spawn + initialize + close；不可达不抛错（`reachable:false` + problems），`auth` 恒 `'unknown'`（不经会话不测凭据）。

## 4. 会话（`session/`）

- 每个根 ACP `sessionId` 一个 `AgentSessionPort`（`AcpSession`）。
- `session/resume` 和 `session/load` 省略 `systemPrompt` 或传 `null` 时，Harness 可以保留先前的指令。收到 `clearInstructions` 时，发送 `append` 模式和一个空文本块，保留 Harness 自身的系统指令。ACP 禁止空的内容数组。
- 创建和恢复会话时，`initialize`、`session/new`、`session/resume`、`session/load` 及提交前的配置写入都把取消信号传给 SDK。取消时 SDK 发送 `$/cancel_request` 并停止等待响应。创建或重连失败时释放本次连接和进程。
- `prompt(turn)` → `session/prompt`；`InputContent` → ACP ContentBlock（`protocol/content.ts`）。`turn.signal` abort → `session/cancel` 通知，然后等 agent 的 stopReason。
- stopReason 映射：`end_turn`→completed、`cancelled`→cancelled、`refusal`→refused、`max_tokens`→max-tokens、`max_turn_requests`→max-turn-requests；JSON-RPC error → `{kind:'failed'}`（`PROTOCOL_ERROR`/`RUNTIME_FAILED`，auth → `AUTH_REQUIRED`）。
- `setConfigOption` → `session/set_config_option`；agent 只提供 legacy `modes` 时暴露**一个**合成选项 `{id:'acp.mode', category:'mode'}`，底层走 `session/set_mode`（语义相同，见 `projection/config-options.ts`）。
- `close()` → `session/close`（能力支持时），否则仅本地释放；幂等。
- `session/new`、`session/resume` 和 `session/load` 均将 `toolEndpoints` 作为完整的 `mcpServers` 列表发送。没有端点时显式发送 `[]`，避免 Harness 因字段缺失继续使用旧服务。
- Resume：`resume` 策略 → `session/resume`；`load` 策略 → `session/load`，load 响应 resolve 前收到的全部 update 以 `replay: true` 送入 sink。resume/load 报 session-not-found → `NOT_FOUND`（core 随后 fail-closed）。

### 响应前 update 缓冲

部分 agent（实测 Devin）在 `session/new|resume` **响应返回之前**就发送 `session/update`。此时 sessionId 尚未注册，连接层在 create/attach in-flight 期间把未知 sessionId 的 update 缓存（上限 256 条、按到达顺序路由，宣告前的子会话内容不追认），`registerSession` 时按序冲刷；仍无人认领且无 in-flight 请求时才 drop + warn。`session/load` 路径在请求前先注册会话（`replaying`），因此 load 期间的 update 直接以 `replay: true` 流出，不经缓冲。实现见 `session/connection.ts` 的 `withPendingSessionTracking` / `bufferUpdate` / `flushPendingUpdates`。

## 5. 事件投影（`projection/`）

`SessionUpdate` → `RuntimeEvent` 为纯函数映射（`session-update.ts`），**不合成** Harness 未报告的事实：

| sessionUpdate                    | RuntimeEvent                                                                                                          |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `agent_message_chunk`            | `message.delta`（assistant）                                                                                          |
| `user_message_chunk`             | `message.delta`（user）                                                                                               |
| `agent_thought_chunk`            | `reasoning.delta`                                                                                                     |
| `tool_call` / `tool_call_update` | 按 `toolCallId` 合并的 `tool.observed` 快照（status/content/locations/rawInput/rawOutput；`origin:'harness-native'`） |
| `plan`                           | `plan.updated`                                                                                                        |
| `available_commands_update`      | `commands.updated`                                                                                                    |
| `config_option_update`           | `config.updated`                                                                                                      |
| `current_mode_update`            | modes 在用时 → `config.updated`（`acp.mode`），否则 `extension`                                                       |
| `session_info_update`            | `session.info`                                                                                                        |
| `usage_update`                   | `usage.reported`（仅上报字段）                                                                                        |
| 未知类型                         | `extension` `{namespace:'acp', name:<tag>, payload}`                                                                  |

`session/request_permission` → `sink.requestPermission`（父回合请求随回合结束，子会话请求独立归属，断连统一取消）→ 回执 `{outcome:{outcome:'selected',optionId}}` 或 `{outcome:'cancelled'}`；未宣告的 sessionId 的请求直接 cancelled。

### 子会话（ACP Subagents）

客户端始终通告 `clientCapabilities.subagents: {}`。注册表在 `session/child-sessions.ts`，规则见 [ADR-0016](../decisions/ADR-0016-harness-owned-child-sessions.md)：

| ACP                                         | RuntimeEvent                                |
| ------------------------------------------- | ------------------------------------------- |
| `subagent_update`                           | `child-session.updated`（完整快照）         |
| 子会话的 `session/update`                   | `child-session.event`，包装上表中的对应事件 |
| `session_message` / `session_message_chunk` | `session.message`                           |
| 子会话的 `session/request_permission`       | 带 `childSessionId` 的权限请求              |

`projection/tool-children.ts` 按 ADR-0016 第 9 条将匹配的合并工具快照额外投影为 `child-session.updated` 和 `child-session.event`，不改变协议能力或注册表。

对子会话只会发送 `session/cancel`（仅在已通告时）和对其请求的响应。

## 6. 已知限制

- fork、steering 不支持（上表）；live `mcpServers` 更新在 v1 不存在。
- Windows 进程树终止未在真机验证。
- 会话级 `configOptions` 细化依赖 agent 在 session 响应中返回 `configOptions`/`modes`；响应前经 update 到达的配置变化会更新 projection 状态，但 `configOptions()` 反映的是最近一次协商/设置结果。
