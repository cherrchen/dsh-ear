# ADR-0016: Harness 子会话的只读原生投影

## Status

Proposed（2026-12-26，随 `feat/model-transition-and-subagent-integration` 的 PR 审查；合并即视为 Accepted）

## Date

2026-12-26

## Context

ACP v1 [Subagents](https://agentclientprotocol.com/protocol/v1/subagents) 允许 Harness 把自己创建的子 Agent 暴露为子会话。固定的 `@agentclientprotocol/sdk` 2.12.1 已包含全部类型，不需要升级。

EAR 此前没有通告 `clientCapabilities.subagents`；`subagent_update` 被当作普通 extension 事件，子会话的更新被丢弃，子会话的权限请求被直接取消。

DSH 的原生子 Agent 目录有几种条目：`external` 不能打开；`one-shot` 可以打开，composer 由上游替换为只读说明；`continuable` 可以继续输入。`one-shot` 页面不需要子会话有 Agent。

## Decision

1. **执行权威属于 Harness**：投影会话没有 DSH Agent，不能 prompt、resume 或 fork。
2. **Core 只认识协议无关的子会话**：
   - `child-session.updated`：身份、直接父会话、标题、描述、状态、是否可取消、目录；
   - `child-session.event`：包装子会话自己的 Runtime 事件；
   - `session.message`：会话之间的消息，不作为用户消息；
   - 权限请求增加可选的 `childSessionId`；
   - `RuntimeSessionHandle.cancelChildSession`。

   ACP 的字段、补丁规则和回放边界只存在于 ACP Adapter。

3. **注册表规则**：先宣告后使用；一个子会话只有一个父会话；拒绝自引用、改换父会话、环和与已有会话相同的 id。未宣告的更新丢弃并记录，不猜测归属。
4. **回放与重连**：恢复或加载时清空已有的能力和状态；`session/load` 响应之前的状态与能力只是历史，不能确认运行，也不能授权取消。
5. **每个子会话对应一个投影会话**：
   - DSH id 由父会话 id 与 Harness 子会话 id 确定性派生，重放和重连不会重复注册；
   - header 写入 `origin: 'subagent'`、直接父会话和未注册的 preset 哨兵；
   - 写入上游 `subagent/descriptor`（`one-shot`）与父会话的 `subagent/catalog`，进入原生目录；
   - 写入 `plugin:dsh-ear/child` 所有权标记。

   嵌套子会话挂在各自的直接父投影会话下。

6. **来源与能力可见**：页面头部显示来源 Harness、只读说明和 Harness 报告的状态；仅当 `cancel` 已通告时显示停止按钮。DSH 原生子 Agent（ADR-0015）是 `continuable` 且没有该标记，两类不会混淆。
7. **只记录观察到的事实**：
   - 回合边界来自 Harness 报告的工作开始与停止，或首次收到实时活动；
   - 不写 assistant、tool、request、step 或 Token 事件，内容使用既有插件记录；
   - `unknown` 与断连显示为活动未知，不推断成功、失败或取消。
8. **veto 增加一条**：带 `plugin:dsh-ear/child` 标记的会话永远不能发布原生 Agent。
9. **不支持就明确标记**：没有收到 `subagent_update` 的 Harness 不显示子 Agent，不从工具调用文本推断。

## Alternatives Considered

- **目录使用 `external` 条目**：不能打开，看不到独立输出。
- **为子会话创建 `ExternalAgent`**：会暴露协议禁止的 prompt 等操作，并让 DSH 误认为拥有执行。
- **自建子 Agent 页面**：重复原生 UI，也不满足同一界面的要求。
- **把子会话事件并入父会话时间线**：丢失嵌套与独立路由。

## Consequences

- 子会话历史由 DSH 持久化，Harness 离线后仍可阅读。
- 子会话的权限请求在父会话页面询问，并注明子 Agent 名称；原生 approval 需要存活的 Agent 和打开的回合，父回合结束后的请求按 fail-closed 取消。
- 原生目录显示的运行状态是 Harness 报告状态的转述。
- 父会话的 `subagent/catalog` 写入上游定义的事件；上游升级时需要重新核对其版本。

## Related

- [ADR-0004](./ADR-0004-dsh-integration-plugin-owned-external-agent.md)
- [ADR-0007](./ADR-0007-event-projection-and-durable-records.md)
- [ADR-0015](./ADR-0015-native-subagent-delegation.md)
