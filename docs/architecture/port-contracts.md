# Port 与 Adapter 合同

本文是各 Port 职责与约束的说明；TypeScript 签名的唯一真源是源码：

- 公共合同：`packages/contracts/src/`（`ids`、`errors`、`capabilities`、`agent-definition`、`content`、`session`、`events`、`tools`、`runtime-api`）；
- Driven Port：`packages/core/src/ports/`。

## 1. Port 一览

| 逻辑 Port（任务书）                                | 方向 | 源码                                                                          | 实现方                                     |
| -------------------------------------------------- | ---- | ----------------------------------------------------------------------------- | ------------------------------------------ |
| Agent Application Port                             | 入站 | `contracts/runtime-api.ts`：`ExternalAgentRuntimeApi`、`RuntimeSessionHandle` | core（M1）                                 |
| Agent Runtime Port                                 | 出站 | `core/ports/agent-runtime.ts`：`AgentRuntimePort`、`RuntimeConnection`        | adapter-acp（M2）、testing 的 Test Adapter |
| Agent Session Port                                 | 出站 | `core/ports/agent-runtime.ts`：`AgentSessionPort`、`SessionEventSink`         | 同上                                       |
| Host Capability Port                               | 出站 | `core/ports/host-capability.ts`：`HostServices`                               | plugin（DSH 提供的日志、时钟等）           |
| Tool Contribution Port                             | 入站 | `contracts/tools.ts`：`ToolContributionApi`、`ToolContributor`                | core（M4）                                 |
| Tool Exposure Port（Tool Contribution 的出站半边） | 出站 | `core/ports/tool-exposure.ts`                                                 | tool-bridge-mcp（M4）                      |
| Persistence Port                                   | 出站 | `core/ports/persistence.ts`：`BindingStore`、`AgentDefinitionSource`          | plugin（插件数据目录）、testing 的内存实现 |
| Schema Validator Port                              | 出站 | `core/ports/schema-validator.ts`                                              | plugin（ajv）、testing                     |

## 2. 通用约束

1. **错误模型**：跨 Port 的失败一律抛 `RuntimeError`（稳定 `code`）；调用方按 `code` 分支。不支持的操作统一用 `unsupported()` 构造 `UNSUPPORTED`（AD-08）。
2. **能力驱动**：Adapter 只声明真实协商得到的能力（`AgentCapabilities`），从 `noCapabilities()` 起逐项启用。core 依据能力拒绝不支持的操作，不做语义不同的降级（例如不支持 steering 时不把 `steer` 悄悄变成排队）。
3. **观察不等于执行**（AD-09）：`RuntimeEvent` 只是观察。Adapter 不得合成 Harness 没有报告的事实（模型请求、Token、System Prompt、推理步骤）。
4. **Adapter 只翻译不编排**：排队、Turn 身份、生命周期状态、持久化、授权都在 core；Adapter 不持有业务状态机。
5. **身份**：跨边界 id 使用 `contracts/ids.ts` 的 branded 类型。
6. **资源归属**：`RuntimeConnection.close()`、`AgentSessionPort.close()`、`ToolExposureHandle.close()` 幂等。`AgentSessionPort.close()` 只在显式会话关闭或丢弃刚创建的原生会话时调用；分离、连接丢失、取消收敛超时、附着失败与服务释放都只关闭连接（连接 close 负责释放其持有的全部本地资源，但不关闭原生会话）。

## 3. Agent Runtime / Session Port 要点

- `connect()` 启动并协商一个连接（通常是一个子进程）；core 当前策略为**每个 Runtime Session 一个连接**，以获得清晰的隔离与资源回收（池化留作后续优化，接口已允许）。
- `createSession()` 的 `toolEndpoints` 默认为空数组（零注入，AD-05）。
- `resumeSession()` 必须使用 binding 记录的策略（`resume` / `load`），不得替换为另一策略；做不到时抛 `RESUME_UNAVAILABLE`。`load` 期间 Harness 回放的历史以 `replay` 标记送入 sink。
- `prompt()` 在 Turn 开始后不抛错：协议/传输失败以 `{ kind: 'failed' }` 结局返回。取消通过 `NativeTurn.signal` 传达。
- `steer?` 与 `updateToolEndpoints?` 只在能力支持时存在。
- `SessionEventSink.requestPermission()` 由 core 分配请求 id、广播 `permission.requested` 并等待宿主答复；父回合结束仅结算该回合请求。`childSessionId` 标识独立请求，取消相应子会话或连接释放时以 `cancelled` 结算。
- `AgentSessionPort.cancelChildSession?` 只接受该连接已声明且允许取消的子会话。客户端通过父 `RuntimeSessionHandle` 调用，不为子会话创建可提交输入的 handle。

## 4. Agent Application Port 要点

见 [会话生命周期与 Runtime Binding](./session-lifecycle.md)。

## 5. Tool Contribution / Exposure 要点

见 [工具贡献与授权模型](./tool-authority.md)。

## 6. 合同测试

- `packages/testing` 提供可复用的 Agent Runtime Port 合同测试套件，任何 Runtime Adapter（Test Adapter、ACP Adapter + 脚本化 ACP Agent）都必须通过；
- core 的 Agent Application Port 合同测试只使用 Test Adapter 与内存 Persistence，不依赖 DSH 与 ACP（G1）。

## 7. ACP Adapter 映射

`@dsh-ear/adapter-acp`（M2）的 ACP 方法映射、能力协商、事件投影与进程生命周期见 [ACP Adapter](./acp-adapter.md)。
