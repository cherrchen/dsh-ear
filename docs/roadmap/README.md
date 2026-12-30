<div align="center">

# 路线图与进度总账

中文 | [English](./README.en.md)

</div>

本目录是本仓库跨版本路线图、里程碑状态、版本编号口径与发布状态的**唯一真源（Single Source of Truth）**。

- 单次具体任务的实施设计（`active/` 进行中 → 完成后迁入 `completed/`）存放于 [`docs/plans/`](../plans/README.md)，严禁在该目录维护跨版本路线图或进度总账。
- 每个已发布版本对使用者可见的变更内容存放于 [`CHANGELOG.md`](../../CHANGELOG.md)（英文版 [`CHANGELOG.en.md`](../../CHANGELOG.en.md)）。
- 需求见[产品定义](../requirements/product-definition.md)，机制见[DSH 插件 bundle 参考](../reference/dsh-plugin-bundle.md)，兼容性契约见 [ADR-0001](../decisions/ADR-0001-dsh-compat-contract.md)。

## 进度总账

| 阶段                  | 内容                                                                                                                                                                                                                                                                              | 状态               | 发布             | 实施计划                                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ---------------- | --------------------------------------------------------------------------------------------------------------- |
| 初始化                | bundle 骨架（compat/service/client-anchor 三行）、兼容性契约、host/client 构建、tests、组合冒烟、打包门禁、lefthook、CI/release/upgrade/diag 工作流、docs 体系、双语 README/CHANGELOG、派生项目重命名清单                                                                         | 完成（2026-10-20） | 随 `v0.0.1` 发版 | [2026-10-20-dsh-plugin-scaffold.md](../plans/completed/2026-10-20-dsh-plugin-scaffold.md)                       |
| 派生                  | 由使用者在派生项目中替换占位行为（`src/service.ts`、`src/client/index.ts`）并按 README 重命名                                                                                                                                                                                     | 不属于本仓库里程碑 | —                | —                                                                                                               |
| Runtime               | DSH External Agent Runtime（`dsh-ear`）：Monorepo 重构、公共合同与 Port、Runtime Core（会话生命周期/输入调度/工具授权）、Test Adapter、Generic ACP Adapter、DSH Integration Adapter、合同与安全测试；里程碑 M0–M6                                                                 | MVP 完成           | 随 `v0.0.1` 发版 | [2026-12-11-external-agent-runtime-initial.md](../plans/completed/2026-12-11-external-agent-runtime-initial.md) |
| 原生接入              | Phase A 稳定化（发布恢复、Host 重启抖动、并发/资源测试、环境变量策略 ADR-0010 Accepted：默认 minimal）+ Phase B 原生会话接入：虚拟模型路由、blank 原生会话提升、模型/推理等级发现、跨边界模型承接、GUI Harness 注册表（原生设置界面、自动识别已知 Harness）、入口收敛、旧会话兼容 | 完成（2026-12-19） | 随 `v0.0.2` 发版 | [2026-12-13-native-session-integration.md](../plans/completed/2026-12-13-native-session-integration.md)         |
| 0.3.0 适配            | DSH 基线迁移 `0.2.2-rc.5` → `0.3.0` rc.1–rc.4：Session Data/Store 生命周期事务重写、inbox claim 结算与崩溃恢复、Remote shadow context、cordis `~4.2`、Node `^24.22.3 \|\| >=26.13.1`；`0.2.2-rc.5` 经审查移出矩阵（ADR-0013）                                                     | 完成（2026-12-20） | 随 `v0.0.3` 发版 | [2026-12-20-dsh-0-3-0-adaptation.md](../plans/completed/2026-12-20-dsh-0-3-0-adaptation.md)                     |
| Runtime 兼容与 Bridge | 支持矩阵升至 `0.3.0` rc.1–rc.5（rc.5 经对照审查后提升）；统一会话重定向与草稿承接、本地发行入口（可选包解析 + 稳定 launch）、Runtime Bridge（协商式 instructions、执行边界、取消协议）与独立消费者闭环                                                                            | 完成（2026-12-25） | 随 `v0.0.4` 发版 | [2026-12-24-runtime-bridge.md](../plans/completed/2026-12-24-runtime-bridge.md)                                 |
| 模型切换与子智能体    | 选择结算、受控 DSH 委派和 Harness 子会话只读投影                                                                                                                                                                                                                                  | 待审查             | 未发布           | [2026-12-26-model-transition-and-subagents.md](../plans/completed/2026-12-26-model-transition-and-subagents.md) |

详见[审查报告与发布计划](../plans/completed/2026-12-12-release-review.md)。

## 版本编号口径与里程碑纪律

- **脚手架仓库状态**：本仓库已从脚手架转为 DSH External Agent Runtime Framework 的产品仓库，里程碑 M0–M6 见[实施计划](../plans/completed/2026-12-11-external-agent-runtime-initial.md)；进度状态以本表为准。
- **派生项目重置**：从本脚手架派生真实插件时，应重置本总账与编号口径，并按实际产品路线规划里程碑；单次任务的实施计划建立在 `docs/plans/active/YYYY-MM-DD-*.md`，完成后迁入 `docs/plans/completed/`。
- **发版同步**：发版由 tag 触发（`pnpm release <kind> --tag`）；打 tag 前必须先把本表中的发布状态从“未发版”同步为“随 `vX.Y.Z` 发版”，并同步更新 `CHANGELOG.md` / `CHANGELOG.en.md`（见[发版流程](../development/release-workflow.md)）。
