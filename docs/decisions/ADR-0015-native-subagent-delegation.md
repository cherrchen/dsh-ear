# ADR-0015: 外部主 Agent 委派 DSH 原生子 Agent

## Status

子会话的虚拟模型路由例外见 [ADR-0017](./ADR-0017-subagent-routing.md)。

Proposed（2026-12-26，随 `feat/model-transition-and-subagent-integration` 的 PR 审查；合并即视为 Accepted）

## Date

2026-12-26

## Context

外部 Harness 经 EAR 成为 DSH 主 Agent 后，无法使用 DSH 原生子 Agent：没有对应工具，而且 `lifecycle/veto.ts` 拒绝所有父会话存在外部绑定的原生 Agent。

上游 `ctx.subagents`（`dsh-subagent`，rc.1–rc.5 源码一致）已经拥有启动、并发上限、深度、目录、取消和冷恢复。`startActivation` 接受调用方预留的 `childId`，并在子会话接受首条消息后返回。

外部父会话有三处与原生父会话不同：没有 preset 组合、`model.current()` 是不能推理的虚拟标签、不接受 `inject`。

## Decision

1. **执行权威属于 DSH**：EAR 只调用 `ctx.subagents`，不实现子 Agent Runtime。服务经 `ctx.get('subagents')` 按结构探测；缺失时能力报告为不可用。
2. **三个受控工具**，经既有 Tool Contribution API 与 MCP Bridge 暴露：
   - `dsh_subagent_start`：派发任务，子 Agent 接受后立即返回；
   - `dsh_subagent_status`：查询一个或全部任务，可选有上限的等待，结束后返回结果；
   - `dsh_subagent_cancel`：优先释放该次 activation，缺少句柄时以祖先权限请求停止。

   不暴露其他 DSH 工具。

3. **会话级显式启用，默认关闭**：
   - `agents[].nativeSubagents` 或注册表同名字段为 `true` 时，该 Runtime 的新会话在创建时获得授权；
   - Remote `setNativeSubagents` 与会话配置弹窗可对单个空闲会话启用或撤销。

   ACP 只在会话创建或恢复时接收 MCP Server，因此运行中启用需要重新 attach；会话须已成功完成至少一轮，Harness 不支持恢复时明确拒绝。启用状态写入会话记录，恢复时据此重新授权。撤销立即生效。

   后续补充：新会话可提前选择委派，提交首条消息时再替换空白连接，见 [DSH 集成](../architecture/dsh-integration.md)。

4. **模型、preset 与权限遵循 DSH 设置**：
   - 模型取 DSH 子 Agent 默认路由，否则取真实的部署默认模型，绝不使用虚拟标签；
   - preset 取注册表当前默认值；
   - 深度取用户设置；沙箱与“子 Agent 不能请求批准”由上游委派策略决定。

   工具参数不接受模型、preset、cwd 或权限。

5. **veto 保留，只增加一条受信路径**。满足以下全部条件才放行父会话为外部会话的原生 Agent：
   - 父会话是当前存活的 `ExternalAgent`；
   - 委派账本登记了确切的 `(父会话, childId)`，登记发生在调用上游之前，并写入父会话记录；
   - 子会话 `origin` 为 `subagent`、不是 seeded，且自身没有外部会话绑定或外部所有权标记。

   原生接管、fork、未登记的子会话仍被拒绝。账本从父会话记录重建，因此已登记子 Agent 可以冷恢复。

6. **重复请求幂等**：`request_id` 在会话内唯一；相同请求返回原任务，参数不同则报冲突。
7. **不会互相等待**：派发不等待结果；状态等待上限低于工具超时；委派使用 `delivery: 'caller'`。子 Agent 发给主 Agent 的消息和后续完成通知进入任务记录，由主 Agent 查询取得，不会自动启动新的（付费）Harness 回合。
8. **生命周期**：父会话关闭或释放前先 `drainDescendants`；取消外部回合只结束正在等待的状态查询，不停止子 Agent；Host 重启后未结束的任务报告为 `interrupted`，已保存的结果仍可查询。

## Alternatives Considered

- **移除或整体放宽 veto**：原生接管与 fork 会一并放行。
- **按 `origin: 'subagent'` 放行**：任何插件都能构造该 header，没有证明委派来源。
- **注册一个 `SubagentProvider`**：方向相反，那是让 DSH 主 Agent 调用外部执行。
- **同步等待结果的单一工具**：长任务会触发工具超时，也会让主 Agent 被占用。
- **把结果作为新回合推给外部主 Agent**：会产生用户没有发起的付费回合。

## Consequences

- 子 Agent 出现在原生子 Agent 目录与页面，用户可以打开、停止和继续对话。
- 外部主 Agent 必须主动查询结果。
- 子 Agent 在 DSH 沙箱策略下运行，可能与外部 Harness 自身的权限不同。
- 结果文本保存在父会话记录中，超过上限时截断并注明；完整输出在子会话页面。

## Related

- [ADR-0004](./ADR-0004-dsh-integration-plugin-owned-external-agent.md)（修订决策 4 的 (b) 条）
- [ADR-0006](./ADR-0006-zero-injection-session-scoped-tool-authority.md)
- [ADR-0016](./ADR-0016-harness-owned-child-sessions.md)
