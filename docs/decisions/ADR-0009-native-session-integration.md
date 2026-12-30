# ADR-0009: 原生会话接入——虚拟模型路由与会话提升（Phase B）

## Status

子会话的虚拟模型路由例外见 [ADR-0017](./ADR-0017-subagent-routing.md)。

Accepted（2026-12-13；依据 B0 真实 Host 探针证据与 Phase B 实施结果。修订 [ADR-0004](./ADR-0004-dsh-integration-plugin-owned-external-agent.md) 决策 3 与决策 5，详见「对既有决策的修订」）

> 默认模型恢复与源会话回退的时机由 [ADR-0014](./ADR-0014-model-selection-settlement.md) 修订。

## Date

2026-12-13

## Context

Phase B 的目标是让用户完全走 DSH 原生入口创建外部会话：原生「新建聊天」→ 原生模型选择器选择 `<runtime>/<model>`（如 `devin/swe-2`）→ DSH 管理会话、EAR 调度完整外部 Harness。硬约束：

- 不修改上游、不 Fork Composer/原生 Agent Loop、不自绘模型选择弹窗；
- 单 Factory Slot 被原生 Loop 占用，原生 blank Session 一旦创建就持有原生 Agent，无法原地替换；
- 虚拟模型只作路由标识，不得把 ACP 伪装成 LLM 推理接口；
- 既有 EAR 会话的身份、历史、绑定与续聊不变。

关键的可行性未知项在 B0 用真实 Host 探针（`tests/integration/dsh-host-native-seams.probe.spec.ts`）逐条验证，证据保存在 `artifacts/native-seams/2026-12-13/probe-run.log`：

| 编号 | 假设                                                                                                    | 真实 Host 结论                                                                                                                                                                                                                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1   | 插件注册的 `LlmAdapter` 进入原生 catalog；blank 原生会话可 `selectModel`；`stream()` 失败使回合成 error | **成立**。catalog 出现 provider 组与模型；`selectModel` 返回 `{selected}`；`agent.model.current()` 更新；prompt 后 `turn/end reason=error`（虚拟 provider 的 stream 抛出）；`agent/pre-step` 收到 `{provider, model}`。同时证实控制器会在后台把虚拟选择写入部署默认模型（`agentDefaultModel` 由 `deepseek-official` 变为 `probe-ext/m1`）——必须在插件侧恢复。 |
| P2   | 原生 `session.create({workspaceId, sessionId})` 复用 live external session                              | **被拒绝**（`gateway/internal`："scope key is already bound"）。ExternalAgent 预绑定的 scope parent 使 adopt 在 `agentPresets.select` 阶段失败，不会静默接管。列表同时显示 external session（`blank=true`、`externalAgentRuntime.isExternal=true`）。                                                                                                         |
| P3   | 外部会话写 `model/selection` 后投影可见；原生 `selectModel` 被拒                                        | **成立**。投影 `modelSelection.next` 出现虚拟选择；`selectModel` 返回 `session/model-unavailable`（`model.select is not supported`）。                                                                                                                                                                                                                        |
| P4   | 根上下文 `agent/pre-step` 可拦截原生 Agent 的虚拟模型步骤                                               | **成立**。监听器返回 `{kind:'reject'}` 时原生回合以 `blocked` 结束、未调用虚拟 stream；`next()` 时调用。                                                                                                                                                                                                                                                      |
| P5   | 控制器后台保存默认模型之后，`saveSelection(prev)` 可恢复默认                                            | **成立**。还原写入生效，且重启后仍为真实的默认模型（持久化确认）。                                                                                                                                                                                                                                                                                            |

由此确定：**不能把虚拟模型当作推理后端，也不能替换已创建的原生 Agent**；可行的最小侵入路线是「虚拟模型仅作为路由标签 + blank 原生会话在选中虚拟模型时提升（promotion）为 ExternalAgent 会话」。

## Decision

### 1. 虚拟模型注册与选择

- 每个**启用的外部 Runtime**（GUI 注册表条目或 `agents[]` 配置项，且声明了至少一个模型）注册为一个 `LlmAdapter` provider（provider id = runtime/agent definition id；模型 id 为声明或发现的 harness 模型值）。原生 catalog 与模型选择器因此把它们当作普通 provider 组展示。
- 虚拟 provider 的 `stream()` **恒失败关闭**（`UNSUPPORTED` / `NO_ADAPTER`），绝不代理 ACP、绝不把 harness 输出变成 assistant token。虚拟模型只是路由标识。
- `resolveModel`/元数据只来自 runtime 声明或发现结果；选择器不需要新 UI。

### 2. 会话提升（promotion）

原生「新建聊天」创建的 blank 原生 Session 保留原生 Agent，不能被替换。用户在该会话选择虚拟模型时：

1. Host 监听 `session/event` 中的 `model/selection`；provider 是当前虚拟路由且目标会话是 **blank 原生会话**时触发提升；
2. EAR 在**同一 cwd/workspace** 通过既有创建事务（ADR-0004 决策 2）创建 ExternalAgent 会话；
3. 新会话写入同一条虚拟 `model/selection`（原生事件），使原生模型选择器显示用户所选的 `<runtime>/<model>`；
4. 在原生会话写入 `plugin:dsh-ear/promotion` 记录（`sessionId` = 新外部会话），投影 `promotedSessionId` 驱动浏览器导航到新会话并归档 blank 原生壳；
5. 控制器会把虚拟选择后台保存为部署默认模型；插件在事件监听器内同步捕获上一个真实默认模型，并在后台保存落定后恢复（多延迟兜底）；原生会话本身的选择也回退到真实模型。

**非 blank 原生会话**上的虚拟选择等价于「原生↔外部切换」：未验证的语义一律 fail closed——不提升、选择回退、默认模型恢复，并记录 warn。**跨 Runtime** 选择同样不支持（虚拟 provider 不匹配时 `UNSUPPORTED`）。

### 3. ExternalAgent 的模型面（修订 ADR-0004 决策 5）

- ExternalAgent 记录自己创建/恢复时使用的虚拟选择（创建事务写 `model/selection`；恢复从持久日志读最后一条），`model.current()` 返回它——用于原生 picker 展示与图片能力判定；
- `model.select()` 接受**同一 Runtime 内**、且 harness 自身 `configOptions` 的 model 选项确实提供的模型：追加 `model/selection` 并把值写入 `session/set_config_option`（异步；失败则回退持久选择）。跨 Runtime / 原生模型 → `UNSUPPORTED`。
- 该写入只用于持久化选择与配置映射，**没有任何推理路径**：外部 Harness 继续运行其完整原生流程。

### 4. GUI Runtime 注册表

- GUI 管理的 Runtime 持久化在插件自有 storage domain（`dsh_ear_native`），与 `agents[]` 配置合并成 `AgentDefinitionSource`；配置项只读，GUI 条目可编辑/删除/启停。
- **敏感信息留在 Host**：Remote 只返回环境变量**键名**；编辑时省略 `env` 表示保留 Host 侧值，浏览器无法回读秘密。
- 删除仍被活动外部会话使用的 Runtime 被拒绝（提示改为停用）；provider id 不得与真实 LLM provider 冲突。
- 连接检测通过 runtime `probe`；模型发现通过一次性 ACP 探针会话读取 harness 的 `model` config option（失败/不支持时回退手动声明）。

### 5. 入口收敛

移除独立的「New external session」GUI 入口（hero/sidebar）；`createExternalSession` Remote 保留用于兼容与自动化。用户唯一入口是原生「新建聊天」+ 原生模型选择器。

## 对既有决策的修订

- **ADR-0004 决策 3**（「Runtime-aware 创建入口」）：独立入口不再是主路径；原生新建 + 虚拟模型提升成为主路径，Remote 创建入口降为兼容面。
- **ADR-0004 决策 5**（「模型选择隔离」）：由「`model.select` 一律拒绝、绝不写 `model/selection`」修订为「虚拟路由标签 + 同 Runtime 配置映射 + 跨边界拒绝」。安全承诺不变：虚拟 provider 永不进行推理，外部 Runtime 仍是模型权威。

## Alternatives Considered

- **替换原生 Factory Slot / vendored Loop（dsh-loop-dock 方式）**：违反 AD-02 与「不 Fork Native Agent Loop」约束，且与其他插件互斥。
- **把 ACP 注册成 LLM Provider 并代理推理（dsh-acp-adapter 方式）**：违反 AD-01，把完整 Harness 降级成 LLM 路由，且 `stream()` 无法表达 Harness 的工具/审批/计划语义。
- **在 `agent/pre-step` 拦截后原地驱动外部 Runtime**：原生 Agent 仍被控制器持有，原生日志/队列/stop 语义会与外部 Runtime 冲突；无法替换 Agent，故否决。
- **延迟到首个 prompt 再提升**：用户会先在原生回合里看到 error/blocked，UX 与语义都不诚实；选择时提升可让用户的选择立即生效。
- **让 ExternalAgent 完全拒绝 `model.select`（保持 ADR-0004 原状）**：外部会话的 picker 无法显示用户实际选择，且同 Runtime 换模型无入口；与 Phase B 需求冲突。

## Consequences

- 原生模型选择器成为外部 Runtime 的入口；虚拟 provider 组出现在 picker 中，跨边界选择会得到诚实的 `session/model-unavailable`。
- 提升会在原会话留一条 `plugin:dsh-ear/promotion` 记录（可忽略、可追溯）；blank 原生壳会被客户端归档（未归档时不破坏功能）。
- 部署默认模型永不被虚拟标签覆盖（多延迟恢复 + 跨重启验证）。
- 冷恢复、取消、历史重放、重启续聊沿用既有 ExternalAgent 事务；旧 EAR 会话无需迁移（创建时没有 `model/selection` 时 `current()` 为 `undefined`，行为与 M5 相同）。
- 新持久化 domain `dsh_ear_native`（version 1），与 binding domain 分离；破坏性变更需版本迁移。
- 已知残余：promotion 需要原生会话是 blank；非 blank 原生会话的虚拟选择被回退而非切换（RDR 候选：跨边界切换语义待产品决策）。模型发现依赖 harness 的 model config option；只有 CLI 参数控制模型的 harness 需手动声明。

## Evidence

- B0 探针：`tests/integration/dsh-host-native-seams.probe.spec.ts`（P1–P5 全绿，日志 `artifacts/native-seams/2026-12-13/probe-run.log`）。
- Phase B 验收：`tests/integration/dsh-host-native-model.spec.ts`（真实 Host：catalog、提升、默认恢复、原生 prompt/stop、同 Runtime 换模型、跨边界拒绝、重启续聊、旧 Remote 创建兼容）。
- 单元测试：`packages/adapter-dsh/test/unit/native-*.spec.ts`、`transactions.spec.ts`、`external-agent.spec.ts`、`packages/plugin/test/client-*.spec.ts(x)`。

## Related Documents

- [ADR-0004 DSH Integration](./ADR-0004-dsh-integration-plugin-owned-external-agent.md)
- [ADR-0007 事件投影与持久化记录](./ADR-0007-event-projection-and-durable-records.md)
- [DSH Integration 架构](../architecture/dsh-integration.md)
- [原生会话接入实施计划](../plans/completed/2026-12-13-native-session-integration.md)
