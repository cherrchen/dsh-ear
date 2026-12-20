# ADR-0013: DSH 基线迁移至 `0.3.0`（rc.1–rc.4）

## Status

Accepted

## Date

2026-12-20

## Context

上游发布了 `0.3.0` 候选系列（rc.1 2026-12-12 → rc.4 2026-12-17），npm `latest`/`next` dist-tag 均已指向 `0.3.0-rc.4`，用户新装入口已经落在该系列上。在 rc.4 上的升级探测（probe）表明这不是一次 pin 重指，而是一次 Session 生命周期的重新设计：

- **新包拆分了 Session 接缝**：`SessionPreparation`、`appendPluginRecord`、`pluginRecordOf` 从 `@deepseek-ai/dsh-session` 移入新包 `@deepseek-ai/dsh-session-store`（`ctx.sessions` 的提供者）；`dsh-session` 退化为纯类型/常量/校验包。
- **持久化句柄改由 Session Data 拥有**：新增 `@deepseek-ai/dsh-session-data` 提供 `ctx.sessionData`（抽象服务，持久化实现为 `dsh-session-data-persisted`）。`sessions.prepare` 的签名从 `(id, { seed, meta, … })` 变为 `(data, { mode })`；写所有权、读取持久日志、崩溃修复（interrupted turn closers 的追加）全部内收到 `sessionData.open(id, { mode: 'write' })` 内部。原生 agent-loop 的新事务为：`sessionData.create/open` → `sessions.prepare(data, …)` → `data.flush()` → enter/announce。
- **inbox 投影语义变化**：队列 claim 在 `step/start` 才结算；被崩溃修复关闭的未开 step 的 claim 需要显式恢复，否则重启后输入被重复驱动。
- **cordis 升至 `~4.2.x`**（rc.1/rc.2 为 `~4.2.0`，rc.3/rc.4 为 `~4.2.1`），Node 下限升至 `^24.22.3 || >=26.13.1`；Typert Remote 被远程调用时 `this.ctx` 可能是调用方 shadow，服务必须持有构造期 context。
- Session Controller 的模型目录面改为 `modelController.catalog()` 形态。

继续同时支持 `0.2.2-rc.5` 需要维护两套事务形状（旧 `sessionPersistence` 事务与新 `sessionData` 事务）并动态导入 0.2.2 不存在的包，复杂度与验证面成倍增长；而 `latest` 渠道已经越过 0.2.2，继续支持一个没有用户入口的旧 rc 没有实际受益者。

## Decision

1. 支持矩阵精确替换为 `0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`；`0.2.2-rc.5` **移出支持矩阵**（依据升级车道方法论的明确审查，不是悄悄丢弃）。本 ADR 即该审查记录。
2. 开发 pin 为 `0.3.0-rc.4`；cordis peer 为 `~4.2.0`（覆盖 rc.1–rc.4 声明的 `~4.2.0`/`~4.2.1`），开发 pin `4.2.1`；`engines.node` 跟随上游 `^24.22.3 || >=26.13.1`。
3. `@deepseek-ai/dsh-session-store` 与 `@deepseek-ai/dsh-session-data` 进入 `REQUIRED_CORE_PACKAGES` 与 peerDependencies（与其余包同为 optional peer，缺失即 `incomplete`）。
4. 生命周期事务只保留 0.3.0 一套实现（`sessionData` 事务），不做双形状探测——被移除的 0.2.2 不在矩阵内，结构探测无用武之地。
5. `appendPluginRecord` 仍是登记在册的受限依赖（ADR-0002 清单），唯一调用点不变，仅导入来源改为 `dsh-session-store`。
6. rc.1–rc.4 每个精确版本都跑完整矩阵（lint/format/typecheck/arch/build/test/test:host/smoke）后才算验证；四个版本共享同一份代码，版本间不做结构分支。

## Alternatives Considered

- **同时保留 `0.2.2-rc.5`**：需要两套事务实现 + 对 0.2.2 不存在包的动态导入 + cordis `~4.1 || ~4.2` 双范围，验证面五个版本；`latest` 入口已不在 0.2.2，维护成本无对应受益者。
- **只支持 rc.4 一个版本**：上游 rc 系列语义在 rc.1–rc.4 间基本稳定（探测差异集中在 agent-loop 配置弃用处理），收窄到单点会把 rc.1–rc.3 用户推向 `unsupported` 拒绝，而验证成本可以承受。
- **等待 0.3.0 正式版再迁移**：上游从无正式版（全部 0.x 均为 alpha/rc），等待没有终点；`latest` 已经切换，不迁移等于插件对新装用户不可用。

## Consequences

- 这是**使用者可见的不兼容变更**：安装在 `0.2.2-rc.5` 上的宿主升级插件后会被门禁判为 `unsupported`，表现为"插件未安装"；这些用户需要升级 DSH 或留在旧版插件。下次发版的 CHANGELOG 不兼容变更段必须写明。
- `sessionPersistence` 仍是可选后端：`create` 不要求持久化，`resume` 在无持久化后端时失败关闭（与原生 loop 一致）；事务不再直接持有 `SessionHandle`。门禁分类同步修正：`dsh-session-persistence` 从 `REQUIRED_CORE_PACKAGES` 移入 optional/host-service 清单——服务 inject 的是 `sessionData` 而非后端，无后端的最小组合是合法的 memory-only 模式，不应判 `incomplete`（0.2.2 时代服务直接 inject `sessionPersistence`，当时的必需分类随之失效）。
- 崩溃修复责任上移：`interruptedTurnClosers` 的调用从插件事务中删除，由 `sessionData.open` 内部完成；插件新增 `restoreInterruptedClaims` 恢复 inbox claim。
- 升级车道方法论不变：后续版本（如 0.3.x 正式 rc 或 0.4.x）仍按"探测 → 矩阵 → 人工提升"推进。
- `docs/reference/dsh-upstream-seams.md` 的接缝调查以 0.3.0-rc.4 重新核实；rc.5 时代的事实保留为历史记录并明确标注。

## Related Documents

- [ADR-0001 DSH 兼容性代码契约](./ADR-0001-dsh-compat-contract.md)
- [ADR-0002 上游耦合策略](./ADR-0002-upstream-coupling-policy.md)
- [ADR-0005 DSH 开发基线 `0.2.2-rc.5`](./ADR-0005-dsh-baseline-0-2-2-rc-5.md)（被本决策取代）
- [实施计划](../plans/completed/2026-12-20-dsh-0-3-0-adaptation.md)
- [上游接缝调查](../reference/dsh-upstream-seams.md)
