<div align="center">

# 决策记录（Architecture Decision Records）

中文 | [English](./README.en.md)

</div>

## 这里存放什么

Architecture Decision Records（ADR），用于记录重要架构与工程决策：

- Context（背景）；
- Decision（决策）；
- Alternatives（备选方案）；
- Consequences（影响）。

## 不应该存放什么

- 未形成决策的讨论或提案；
- 日常开发计划（放入 `../plans/`）。

## 当前状态

- [ADR-0001-dsh-compat-contract.md](./ADR-0001-dsh-compat-contract.md) — DSH 兼容性代码契约：精确版本 allowlist、`dsh-ear-compat` 启动门禁、混装 fail loud、`packages/plugin/src/compat/` 适配层、升级车道不自动扩大矩阵（Accepted）。
- [ADR-0002-upstream-coupling-policy.md](./ADR-0002-upstream-coupling-policy.md) — 上游耦合策略：只允许包入口导入、精确 pin 版本、升级 smoke、可选 peer 动态导入（Accepted）。
- [ADR-0003-hexagonal-monorepo-topology.md](./ADR-0003-hexagonal-monorepo-topology.md) — 六边形 monorepo 拓扑：contracts/core/testing/plugin 包边界与依赖方向。
- [ADR-0004-dsh-integration-plugin-owned-external-agent.md](./ADR-0004-dsh-integration-plugin-owned-external-agent.md) — 以插件拥有的 ExternalAgent 接入 DSH，不替换原生 Factory。
- [ADR-0005-dsh-baseline-0-2-2-rc-5.md](./ADR-0005-dsh-baseline-0-2-2-rc-5.md) — DSH 开发基线 `0.2.2-rc.5`（Superseded by ADR-0013）。
- [ADR-0006-zero-injection-session-scoped-tool-authority.md](./ADR-0006-zero-injection-session-scoped-tool-authority.md) — 零注入、会话级工具授权。
- [ADR-0007-event-projection-and-durable-records.md](./ADR-0007-event-projection-and-durable-records.md) — 事件投影与持久化记录。
- [ADR-0008-third-party-dependencies.md](./ADR-0008-third-party-dependencies.md) — 第三方依赖与复用评估。
- [ADR-0009-native-session-integration.md](./ADR-0009-native-session-integration.md) — 原生会话接入：虚拟模型路由标签、blank 原生会话提升为 ExternalAgent 会话、同 Runtime 模型映射、GUI Runtime 注册表；含 B0 真实 Host 探针证据与对 ADR-0004 决策 3/5 的修订（Accepted）。
- [ADR-0010-harness-environment-inheritance.md](./ADR-0010-harness-environment-inheritance.md) — Harness 进程环境变量继承策略（Accepted，方案 C：默认 `minimal`，旧配置同样 `minimal`，`inherit` 必须显式声明）。
- [ADR-0011-cross-boundary-model-handoff.md](./ADR-0011-cross-boundary-model-handoff.md) — 跨边界模型选择承接新会话、Harness 推理等级进入原生 picker、模型发现只报告不落库（Accepted；修订 ADR-0004 决策 5 与 ADR-0009 的模型面部分）。
- [ADR-0012-deleting-harness-not-blocked-by-sessions.md](./ADR-0012-deleting-harness-not-blocked-by-sessions.md) — 删除 GUI 注册表中的 Harness 不因历史会话受阻：只移除启动定义与虚拟 provider 路由，不关闭/删除会话，重启后这些会话不可恢复（Accepted）。

- [ADR-0013-dsh-baseline-0-3-0.md](./ADR-0013-dsh-baseline-0-3-0.md) — DSH 基线迁移至 `0.3.0` rc.1–rc.4：Session Data/Store 生命周期重设计、inbox claim 结算、cordis `~4.2`；`0.2.2-rc.5` 经审查移出支持矩阵（Accepted）。
- [ADR-0014-model-selection-settlement.md](./ADR-0014-model-selection-settlement.md) — 模型选择的延迟结算与默认模型写入拦截（Proposed；修订 ADR-0009、ADR-0011）。
- [ADR-0015-native-subagent-delegation.md](./ADR-0015-native-subagent-delegation.md) — 外部主 Agent 委派 DSH 原生子 Agent（Proposed；修订 ADR-0004 决策 4）。
- [ADR-0016-harness-owned-child-sessions.md](./ADR-0016-harness-owned-child-sessions.md) — Harness 子会话的只读原生投影（Proposed）。
- [ADR-0017](./ADR-0017-subagent-routing.md) — 子智能体委派与虚拟模型路由（Proposed）。

不要提前创建空的 ADR 文件；仅在做出真实决策时新增。

## 推荐命名

```text
ADR-0001-short-title.md
ADR-0002-short-title.md
```

编号递增，标题使用小写中划线。
