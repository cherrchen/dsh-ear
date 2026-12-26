<div align="center">

# 开发计划（Plans）

中文 | [English](./README.en.md)

</div>

## 这里存放什么

仅存放**单次具体任务**（大型开发任务、重构或迁移）的实施设计与执行计划，例如：

- 单次 feature 开发；
- 模块 refactor；
- 版本或架构 migration；
- 单项 architectural change。

## 目录结构

```text
active/     正在执行或尚未开始的单次任务计划
completed/  已完成并归档的单次任务计划
```

任务完成并验证合入后，将计划从 `active/` 迁移到 `completed/`：

```text
active/
→
completed/
```

有长期参考价值的计划不应删除。

## 不应该存放什么

- **跨版本路线图、里程碑排期或进度总账**（唯一真源在 [`../roadmap/README.md`](../roadmap/README.md)，严禁在 `docs/plans/` 内维护）；
- 小型任务的临时 TODO；
- 已被放弃且无参考价值的草稿（可直接删除）；
- 正式设计文档（放入 `../architecture/` 或使用 `../../.agent/templates/design.md`）。

## 当前状态

active：无。

completed：

- [2026-12-26-model-transition-and-subagents.md](./completed/2026-12-26-model-transition-and-subagents.md) — 模型切换回跳修复与两类子 Agent 集成
- [2026-12-24-runtime-bridge.md](./completed/2026-12-24-runtime-bridge.md) — Runtime Bridge、原生会话切换与 DSH rc.5 适配

- [2026-12-20-dsh-0-3-0-adaptation.md](./completed/2026-12-20-dsh-0-3-0-adaptation.md) — DSH 基线迁移 `0.2.2-rc.5` → `0.3.0` rc.1–rc.4：Session Data/Store 生命周期事务重写、inbox claim 结算、cordis `~4.2`（ADR-0013）
- [2026-12-13-external-harness-settings-and-model-selection.md](./completed/2026-12-13-external-harness-settings-and-model-selection.md) — 外部 Harness 设置页重做、模型/推理等级发现与跨边界切换交接
- [2026-12-13-native-session-polish.md](./completed/2026-12-13-native-session-polish.md) — Native Session 体验修复：blank 外部会话与 New Session 冲突、模式标签命名
- [2026-12-13-native-session-integration.md](./completed/2026-12-13-native-session-integration.md) — EAR 原生会话接入（Phase A 稳定化 → Phase B 原生接入）
- [2026-12-12-release-review.md](./completed/2026-12-12-release-review.md) — MVP 代码审查与发布演练
- [2026-12-11-external-agent-runtime-initial.md](./completed/2026-12-11-external-agent-runtime-initial.md) — 运行时初始实现
- [2026-10-20-dsh-plugin-scaffold.md](./completed/2026-10-20-dsh-plugin-scaffold.md) — DSH 插件脚手架初始化实施计划（版本进度、编号口径与发布状态见[路线图](../roadmap/README.md)）。

## 推荐命名

使用小写中划线命名，例如：

```text
YYYY-MM-DD-<short-title>.md
```

可参考 `.agent/templates/plan.md` 模板。
