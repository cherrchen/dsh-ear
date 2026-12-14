# ADR-0012: 删除 Harness 不因历史会话受阻

## Status

Accepted（2026-12-14 维护者要求：已经生成的 Session 不应阻止删除外部 Harness Provider）

## Date

2026-12-14

## Context

GUI 注册表最初把“删除 Runtime”当成运行时资源的回收：`deleteRuntime` 在发现该定义仍被活动外部会话引用时返回 `CONFLICT`，提示用户改用“停用”。实际使用中这不可接受：

- 外部会话是**历史**，不是配置。用户在若干会话里试过某个 Harness 之后，想从模型选择器里移除它，却被这些会话永久挡住；唯一出路是逐个关闭会话，或把 Harness 停用（停用只是不出现在 picker 里，注册表条目仍在）。
- 停用与删除在用户心智里是两件事：停用 = 暂时不用；删除 = 从配置里移除。把删除做成“必须先清空历史”让配置管理变成了会话管理。
- 删除的只是 Harness 的启动定义（命令、参数、环境、模型/推理目录）与虚拟 provider 路由；它不删除任何 DSH 会话、日志或投影记录。

## Decision

1. `deleteRuntime` 只删除注册表条目并刷新虚拟 provider 路由，**不再检查活动绑定**；`assertNoActiveBindings` 守卫移除。
2. 已存在的外部会话不被删除或改写：Host 运行期间它们继续由内存中的 live runtime 句柄服务（历史、配置弹窗、停止等仍可用）；durable binding 原样保留。
3. 删除的定义在下次 Host 启动时不再参与 eager 恢复，因此这些会话**重启后不可继续**（恢复因缺少启动定义而失败，历史仍可查看）。这是删除 Harness 的既定代价，用户指南与故障排查给出说明；想保留可恢复性应改用“停用”。
4. cordis 配置声明的 Harness 仍然只读（`assertRegistryEditable`），删除语义只适用于 GUI 注册表条目。

## Alternatives Considered

- **保留 CONFLICT，引导用户先关闭会话**：拒绝即失败；会话数量随使用增长，用户无法在不破坏历史的前提下清理 Harness。
- **删除时级联关闭该 Harness 的所有会话**：破坏性副作用，删除配置不应静默结束正在进行的会话或把历史标成 closed；用户没有确认过这件事。
- **删除时级联删除会话**：不可接受，DSH 会话日志是不可变历史。
- **删除 = 自动停用并隐藏条目**：注册表仍保留定义，与用户“删除”的意图不符，也无法阻止重启后 eager resume。

## Consequences

- `ExternalAgentNativeService.deleteRuntime` 不再需要外部绑定快照；单测改为断言“活动绑定存在时也能删除，且 provider 路由消失、绑定保留”。
- 删除后重启的会话恢复失败是一条隔离的单绑定失败（既有 per-binding 隔离路径），不会阻塞其他会话或 Host 启动；错误信息指向缺失的 Runtime。
- 用户指南/架构/API 参考同步说明“删除不受历史会话阻塞、重启后不可恢复”。

## Related

- [ADR-0009](./ADR-0009-native-session-integration.md)（GUI Runtime 注册表）
- [ADR-0011](./ADR-0011-cross-boundary-model-handoff.md)（虚拟 provider 路由与跨边界承接）
