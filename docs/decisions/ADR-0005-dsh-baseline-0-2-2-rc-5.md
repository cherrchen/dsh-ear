# ADR-0005: DSH 开发基线 `0.2.2-rc.5`

## Status

Superseded by [ADR-0013](./ADR-0013-dsh-baseline-0-3-0.md)（2026-12-20，基线迁移至 `0.3.0` rc.1–rc.4，`0.2.2-rc.5` 移出支持矩阵）。本文保留为当时决策的历史记录。

## Date

2026-12-11

## Context

脚手架沿用的开发 pin 是 `0.2.1-rc.2`。任务要求重新调查 DSH 当前版本并选择开发 pin 与兼容基线，不得直接沿用旧项目的 `0.2.2-rc.5`，也不得未经验证宣称支持所有版本。

2026-12-11 的调查结果（详见 [DSH 上游接缝调查](../reference/dsh-upstream-seams.md#1-版本现状2026-12-11-调查)）：

- DSH 不存在非预发行版本；
- 用户安装入口 `@deepseek-ai/dsh` 的 npm `latest` 与 `next` dist-tag 都指向 `0.2.2-rc.5`（2026-11-18），本机安装的 DSH 也是该版本（部分子包如 `dsh-agent`、`dsh-session` 的 `latest` 仍停留在早期 `0.0.x` / `0.1.0` 版本，不代表当前发行；以 `next` 与 `@deepseek-ai/dsh` 为准）；
- `0.2.3-alpha.4`（`alpha` dist-tag，2026-12-05）是更新的 alpha 版本，相对 rc.5 在 `dsh-agent`、`dsh-session`、`session-controller` 有大量改动（`git diff --stat` 约 1.6k+/2.7k- 行），并把 `appendPluginRecord` 移到了新包 `@deepseek-ai/dsh-session-store`。

## Decision

1. 开发 pin 与唯一支持版本为 `0.2.2-rc.5`：它是上游当前 `latest` 渠道的候选发行版，接缝调查也在该 tag 上完成。
2. `0.2.3-alpha.4` 只作为升级车道的候选版本，不进入 `SUPPORTED_DSH_RELEASES`，直到完整矩阵在其上通过并由维护者人工提升（AGENTS.md 不变量 4）。
3. cordis 跟随 rc.5 的 `~4.1.0`；Node 下限跟随 rc.5 的 `>=24.9.0`。

## Alternatives Considered

- **`0.2.3-alpha.4`**：最新，但属于 alpha 渠道，接缝变化大，作为首个基线风险高。
- **继续 `0.2.1-rc.2`**：落后两个候选版本，不代表当前用户安装。

## Consequences

- 所有 DSH 耦合（Agent 合同、Session 持久化、Conversation 扩展）都以 rc.5 的形状实现；跨版本差异只能放入 `packages/plugin/src/compat/`（或 `adapter-dsh` 的 compat 层），按结构探测。
- 0.2.3 系列的适配作为后续升级车道工作。

## Related Documents

- [ADR-0001 DSH 兼容性代码契约](./ADR-0001-dsh-compat-contract.md)
- [路线图](../roadmap/README.md)
