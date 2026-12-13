# Native Session 体验修复：blank 外部会话与 New Session 冲突、模式标签命名

## 背景

Phase B 的原生入口上线后暴露两个用户体验问题：

1. 切换到本插件管理的外部 Harness 会话后，点「New Session」会报 `dsh-scope: scope key is already bound to a parent`（只有在外部会话尚未发第一条消息时可复现）；
2. 会话头的原生模式标签原样显示 `agentPreset` 哨兵 `dsh-ear/external`，看起来像子包路径；希望在会话启动后显示外部 Harness 的显示名称。

## 目标与验收

| 项          | 验收标准                                                                                                                                                                       | 结果                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| P0 新建会话 | blank 外部会话存在时点「New Session」得到新的原生 blank 会话；无 `scope key is already bound` / `failed to create session` 提示；外部会话本身不被接管、仍可继续输入首条 prompt | PASS（E2E + 单测）     |
| P1 模式标签 | 原生模式标签显示裸名 `dsh-ear` 而不是 `dsh-ear/external`；会话启动后 header 徽标显示 Harness 显示名（如 `Devin`），解析失败回退 agent id                                       | PASS（E2E + DOM 测试） |
| 兼容性      | 插件缺席时哨兵仍为未注册 id，冷恢复继续 fail closed；既有 external session 可恢复                                                                                              | PASS（host lane）      |

## 实现

- **P0**：新增 `packages/adapter-dsh/src/lifecycle/preset-guard.ts`。`DshIntegrationService.start()` 安装 `installPresetSelectGuard(ctx, agent => agent instanceof ExternalAgent)`：external agent 的 `agentPresets.select` 直接抛 `RemoteError('agent-preset/locked')`，其余 agent 委托原方法，dispose 恢复。`api-session-controller` 的 `reuseLive` 本就只把 `agent-preset/locked` 视为「该 blank 不可复用」，因此改为新建原生会话；不再暴露 `bindScopeParent` 的裸 scope 错误。
- **P1**：`EXTERNAL_SESSION_AGENT_PRESET` 由 `dsh-ear/external` 改为 `dsh-ear`（仍是刻意未注册的哨兵，fail-closed 语义不变；原生 label 对未知 id 原样展示，因此显示裸名）。`ExternalSessionBadge` 通过 `client.listRuntimes()` 把 `agentDefinitionId` 解析为 `displayName` 展示（纯展示、失败回退 id）。
- 文档：更新架构 §5 / ADR-0004 / client UI seams / 用户指南，新增 [troubleshooting](../../troubleshooting/new-session-fails-scope-key-already-bound.md)。

## 验证证据

- 单测：`packages/adapter-dsh/test/unit/preset-guard.spec.ts`（locked 语义、委托、dispose、no-op）；`client-surfaces.dom.spec.tsx` 徽标显示名与回退。
- E2E：`tests/e2e/external-session.spec.ts` 新增「a blank external session is declined by the native New Session probe」，并在 rich-turn 用例断言 header 显示 `dsh-ear`（不含 `dsh-ear/external`）且徽标显示 fixture 的显示名 `E2E Harness`（id 为 `e2e-main`，证明不是 id 回退）；截图 `artifacts/e2e/2026-12-13/e2e-02-rich-turn.png`、`e2e-16-blank-external-new-session.png`；8/8 通过。
- 真实 Host lane 与 `pnpm verify:all` / `pnpm test:e2e` 全绿（见本轮最终报告）。

## 残余

- 插件缺席窗口内 blank external session 仍是 workspace blank-reuse 候选（上游无持久所有权标记，见 [upstream-proposals](../../reference/upstream-proposals.md) 提案 1）。
- 原生模式标签是只读静态 label，无法在不接管上游 slot 的前提下按 session 动态改写；P1 采用「裸名哨兵 + 自有徽标显示 Harness 名」的组合。
