# ADR-0017：子智能体委派与虚拟模型路由

## Status

Proposed。局部修订 [ADR-0009](./ADR-0009-native-session-integration.md) 的虚拟模型限制和 [ADR-0015](./ADR-0015-native-subagent-delegation.md) 的默认路由规则。

## Date

2026-12-30

## Context

DSH 的 spawn 会在创建子会话时登记父子关系。按主会话的模型切换流程另开工作区会话，会让子任务脱离原生目录。外部 Harness 又可能同时提供自己的委派工具。

## Decision

委派方式与执行模型分别选择。外部父会话选择 DSH 后，委派工具和追加指令一起生效。DSH 父会话沿用宿主工具。两者均由 DSH 创建、登记、停止子会话。显式指定的子模型可以是已注册的虚拟模型，隐式回退仍只接受真实部署默认模型。

虚拟模型的普通推理请求继续拒绝。唯一例外是带会话 ID、无辅助用途、来自活跃且有父会话和 descriptor 的非 seeded DSH 子会话的请求。子会话保留 DSH 身份，使用独立的 Runtime 句柄执行文本任务，避免把外部绑定写到宿主拥有的会话上。子任务要求交互授权时拒绝，取消信号转交 Runtime。

## Alternatives Considered

- 替换宿主创建工厂会影响全部会话的发布、恢复和回滚。
- 关闭 ACP 的子会话展示声明只能隐藏报告，无法阻止 Harness 内部委派。

## Consequences

DSH 保留目录和消息。外部句柄随活跃子会话释放，冷恢复后不会自动恢复 Harness 私有上下文。插件控制自己提供的工具，外部内置工具仍受 Harness 控制。追加方式与连接生命周期见[工具授权](../architecture/tool-authority.md)。

## Related Documents

- [DSH 集成](../architecture/dsh-integration.md)
- [使用指南](../guide/using-external-agents.md)
