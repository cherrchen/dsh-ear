# 事件投影合同

Runtime 事件词表的真源是 `packages/contracts/src/events.ts`。DSH 侧的持久化方式见 [ADR-0007](../decisions/ADR-0007-event-projection-and-durable-records.md)（已 Accepted，方案 A：`appendPluginRecord`）。M5 的实际落地见第 4 节。

## 1. 原则

1. **观察不等于执行**：`tool.observed` 只描述 Harness 报告的工具调用；任何层都不得因此执行工具。
2. **不虚构**：不合成模型请求、Token Usage、System Prompt、不可观察的推理步骤或工具执行记录。`usage.reported` 只转发 Harness 自己报告的数值；`reasoning.delta` 只在 Harness 实际发出思考内容时出现。
3. **不可等价映射的事件**用 `extension`（`namespace` + `name`）表达，消费方不认识时忽略。
4. **回放**：Harness 在 `load` 恢复时回放的历史带 `replay` 标记；宿主已持有该历史时不得重复记录。

## 2. RuntimeEvent → DSH 投影

| RuntimeEvent                          | DSH 投影                                                        | UI                                                                              |
| ------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `turn.started`                        | `turn/start`                                                    | 原生轮次结构                                                                    |
| （被接纳的输入）                      | `user/message`                                                  | 原生用户消息                                                                    |
| `turn.ended`                          | `turn/end`（`completed` / `aborted` / `error` …） + `turn` 记录 | 原生状态 + 非 completed 结局的 `external-notice` 节点                           |
| `message.delta`（assistant）          | `output` 记录（delta 合并，带 `stream` id）                     | `external-message` 节点（复用原生 `MarkdownText`）                              |
| `reasoning.delta`                     | `output` 记录                                                   | `external-reasoning` 节点（折叠，标注「Harness 报告」）                         |
| `tool.observed`                       | `output` 记录（按 `ObservedToolCallId` 合并快照）               | `external-tool` 卡片，标注「Executed by \<harness\>」，含 diff 与 terminal 引用 |
| `plan.updated`                        | `output` 记录（全量快照）                                       | `external-plan` 卡片                                                            |
| `permission.requested` / `resolved`   | `permission` 记录 + `ctx.approval` 原生审批桥                   | 原生 ApprovalPanel（见 [dsh-integration.md](./dsh-integration.md)）             |
| `config.updated` / `commands.updated` | `session` 记录 + `externalAgentRuntime` 投影                    | 插件配置弹窗（模型 / 模式 / 推理强度，权威归 Runtime）                          |
| `usage.reported`                      | `session` 记录 + 投影 `usage` 字段                              | 投影字段（标明来源为 Harness 报告）                                             |
| `session.state`                       | `status` 记录 + 投影 `runtimeState`/`runtimeFailure`            | 徽标运行状态；`failed`/failure 时 `external-notice` 节点                        |
| `extension`                           | `session` 记录（未知 namespace 仅保留）                         | 通用扩展渲染（当前无专用节点）                                                  |

明确不使用：`step/start` / `step/end`、`request/header`、`request/context`、`system/message`、`assistant/message`、`assistant/attempt`、`tool/call` / `tool/result`、`model/selection`。

## 3. 流式与持久化粒度

- live 期间按 envelope 推送给客户端；
- 持久化时按消息/工具调用聚合为检查点记录（每个工具调用以完整快照覆盖，每条消息在结束或 Turn 结束时落一条完整记录），使历史分页时无需回放所有增量；
- `message.delta` / `reasoning.delta` 的持久化粒度是「合并窗口」：连续同 merge-key 的文本 delta 在 250ms（`DELTA_FLUSH_MS`）窗口内合并为一条 `output` 记录，记录带 `stream` id 供客户端把一串记录折叠回一条消息。实际实现见 `packages/adapter-dsh/src/persistence/plugin-records.ts`。

## 4. 记录种类 → 投影 → 节点（M5 实现）

`plugin-records.ts` 是唯一 `appendPluginRecord` 调用方，写八种 `plugin:dsh-ear/<kind>` ignorable 记录（`promotion` 写在被提升的原生会话，`handoff` 写在发起承接的外部会话）；`replay: true` 的回放 envelope 不落记录。

| 记录 kind      | 承载的 RuntimeEvent                                                                 | `externalAgentRuntime` 投影字段                            | 会话日志节点（ConversationNodeDefinition）                         | Chat 视图 kind                                                             |
| -------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `binding`      | —（生命周期事务写入一次的所有权标记）                                               | `isExternal`、`agentDefinitionId`、`bindingStatus`         | 无（所有外部 UI 的门控依据）                                       | —                                                                          |
| `capabilities` | —（attach 协商结果，变化时写入）                                                    | `capabilities`                                             | 无                                                                 | —                                                                          |
| `status`       | `session.state`                                                                     | `runtimeState`、`runtimeFailure`（健康状态清除旧 failure） | `external-agent/status` → 单一 `runtime-status` 上下文             | `external-notice`（仅 failed/failure 时出行）                              |
| `session`      | `config.updated`、`commands.updated`、`session.info`、`usage.reported`、`extension` | `configOptions`、`commands`、`title`、`usage`              | 无（配置走投影 + Remote）                                          | —                                                                          |
| `turn`         | `turn.ended`                                                                        | `lastTurnOutcome`                                          | `external-agent/turn-notice`（仅非 `completed`）                   | `external-notice`                                                          |
| `permission`   | `permission.requested` / `permission.resolved`                                      | `pendingPermissions`                                       | 无（审批走原生 `approval/asked`/`decided` 审计对 → ApprovalPanel） | —                                                                          |
| `output`       | `message.delta`、`reasoning.delta`、`tool.observed`、`plan.updated`                 | 无（`apply` 原样返回，token 流零投影成本）                 | `external-agent/message`、`/reasoning`、`/tool`、`/plan`           | `external-message`、`external-reasoning`、`external-tool`、`external-plan` |
| `promotion`    | —（空白原生会话选择虚拟模型后写入的导航标记）                                       | `promotedSessionId`                                        | 无                                                                 | —                                                                          |
| `handoff`      | —（外部会话跨边界选择后写入的导航标记；失败时带 `error`）                           | `handoffSessionId`、`handoffError`                         | 无                                                                 | —                                                                          |

补充事实：

- 原生 `approval/asked` / `approval/decided`（非 ignorable）也进入投影 fold，维护 `pendingApprovals`；`permission` 记录维护 `pendingPermissions`——两者分别描述「宿主审批面」与「Harness 自报的权限请求」。
- 投影定义：`packages/adapter-dsh/src/projection/external-runtime.ts`（`key: 'externalAgentRuntime'`，`wire.view`，`stateVersion: 1`），在 `service.ts` 与 inbox 投影一并注册；客户端镜像合并在 `packages/plugin/src/client/projection.ts`。
- 记录 → 节点的纯折叠在 `packages/plugin/src/client/records.ts`（无 React/cordis 依赖，可脱离浏览器单测）；节点定义在 `nodes.ts`，渲染在 `views.tsx`，均经 `ctx.uiConversation.events.register` + `ChatNodeDataMap` 合并 + `conversation.chat.node` keyed slot 注册（先例：`dsh-client-ui-goal`）。
- 历史回放与 live 走同一条 fold 路径（每条匹配记录都是 `role: 'start'`，引擎把后续 start 视作 update），重连复用原生事件窗口，无客户端自建缓存。
