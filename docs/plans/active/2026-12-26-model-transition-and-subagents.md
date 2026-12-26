# 模型切换与子 Agent 集成

## Goal

消除成功切换时的模型回跳；让外部主 Agent 委派 DSH 原生子 Agent；把 Harness 自己的子会话投影到原生子 Agent 页面。

## Current State

基线 `0598801`（v0.0.4），DSH 开发 pin `0.3.0-rc.5`。rc.1–rc.5 的 `dsh-subagent`、`dsh-client-ui-subagent`、`dsh-client-ui-model-selection`、`dsh-agent-default-model` 源码逐文件一致。

## Scope

| 阶段    | 设计真源                                                             | 完成判定                                                                                  |
| ------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Stage 1 | [ADR-0014](../../decisions/ADR-0014-model-selection-settlement.md)   | 逐帧标签在成功路径上只变化一次；失败与取消只回滚一次                                      |
| Stage 2 | [ADR-0015](../../decisions/ADR-0015-native-subagent-delegation.md)   | 原生子 Agent 真实执行、在原生页面可见、结果返回；拒绝、取消、重复、失败、恢复均有证据     |
| Stage 3 | [ADR-0016](../../decisions/ADR-0016-harness-owned-child-sessions.md) | fixture 覆盖创建、更新、独立输出、完成、取消、嵌套、重放、断连；真实 Harness 状态单独标注 |

## Non-goals

- 修改上游 DSH；Fusion Mode 编排；向外部 Harness 暴露其他 DSH 工具；发布、打 tag 或合并。
- 未经授权的付费模型调用。

## Validation

- 单元、合同、协议回放、真实 Host、浏览器、packed 制品，以及 rc.1–rc.5 兼容车道。
- 原生子 Agent 由脚本化 LLM 驱动真实 agent loop，不联网。
- 证据：`artifacts/model-transition/`、`artifacts/native-subagents/`、`artifacts/harness-subagents/`（gitignored）。

## Risks

- 真实 Harness 只有在模型决定委派时才宣告子会话，需要付费回合；未授权前标记 `NOT_RUN`。
- `subagent/catalog` 与 `subagent/descriptor` 是上游事件，升级时必须核对版本。
