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

## 验收记录

环境为 macOS arm64、DSH web profile 与 Chromium。`devin/swe-2-high` 是 fixture 使用的路由名，不是付费 Devin 回合。下列帧数来自同一场景的两次独立取样，不用作性能比较；JSON 中 `runs` 按模型与编辑器数量合并连续帧，`events` 标有源、目标会话 ID 和时间戳。

| 原生 → EAR                                        | 逐帧标签（连续帧数）                                       | 空白 / 重复 Composer |
| ------------------------------------------------- | ---------------------------------------------------------- | -------------------- |
| [修复前](./model-transition-evidence/before.json) | plain (11) → swe-2-high (25) → plain (5) → swe-2-high (65) | 0 / 0                |
| [修复后](./model-transition-evidence/after.json)  | plain (11) → swe-2-high (72)                               | 0 / 0                |

**Stage 1 — VERIFIED（单视图）**。源会话在 promotion 后立即回写真实选择，目标尚未打开，导致约 106 ms 回跳。修复后源会话仍会结算，但回写在离开视图之后。默认值由写入守卫保护。`model-transition.spec.ts` 同时覆盖同 Harness 模型和 Effort、跨 Harness、返回原生、失败、取消与快速改选。多标签页同时打开同一源的限制见 ADR-0014。

**Stage 2 — VERIFIED（脚本模型，真实 DSH 执行）**。外部进程经 MCP 调用会话授权的工具，DSH `startActivation` 创建 `continuable` 子会话；`activation.result` 经父账本和状态工具返回。`dsh-host-native-subagents.spec.ts` 验证目录、父子关系、原生执行、返回值、撤权、重复、取消与恢复。`dsh-host-crash.spec.ts` 验证强制终止后返回 `interrupted` 且同一请求不重复派发。

![DSH 原生子智能体完成任务，可继续输入](./model-transition-evidence/native.png)

**Stage 3 — PARTIALLY VERIFIED**。ACP fixture 通过标准父公告和独立子 ID 提供输出；EAR 投影为 `one-shot` 会话，不创建本地 Agent。`fixture-subagents.jsonl`、`dsh-host-harness-children.spec.ts`、`harness-subagents.spec.ts` 分别覆盖回放、真实 Host 与原生只读页面。子会话工作结果以 Harness 报告为准；断开时页头显示 Disconnected，DSH 对未闭合回合的原生 `interrupted` 提示会显示 Stopped，不代表 Harness 确认取消。标准协议的真实厂商验证仅执行 [initialize](./model-transition-evidence/initialize.json)。补充验证已回放 Devin、Antigravity 的真实工具记录并检查原生页面，见[兼容矩阵](../../reference/agent-compatibility-matrix.md#7-harness-子会话acp-subagents)。

![Harness 子会话运行中，显示只读来源及已通告的取消能力](./model-transition-evidence/harness.png)

## 本地门禁与支持范围

- **VERIFIED — `0.3.0-rc.5`**：正式兼容门禁、lint、格式、类型、架构、构建、原覆盖率基线、组合 smoke、pack、packed smoke、文档检查通过。单测及协议回放 1156 通过、1 跳过；真实 Host 76 通过、4 跳过；浏览器 21/21，含 packed 安装及重载。
- **VERIFIED — `0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4` 的关键路径**：四份独立安装树分别通过 `compat:check` 和构建；每版 Host 32/32（native-model、native-subagents、harness-children），浏览器 9/9（model-transition、native-subagents、harness-subagents）。不是四版完整门禁。开发树仍为 rc.5，未扩大支持范围。
- **NOT_RUN**：本地 Linux、Windows 与真实厂商付费回合。跨平台以本次 PR 对应的 CI 任务为准，不沿用旧版结果。

## PR #3 审查后回归

在 macOS arm64、Node 24.22.3、DSH `0.3.0-rc.5` 上验证。执行时为 `934bb2f` 加未提交修复，提交后核对 `ee0c106` 的源码和测试与验证版本一致。使用仓库 ACP fixture 和脚本模型，未运行真实厂商付费回合。

- **Stage 1**：`dsh-host-native-model.spec.ts` 在同一空白会话中完成首次提升和确认，再于第二次提升过程中改选原生模型。确认被取代的目标已关闭，原生输入能收到脚本模型回复。
- **Stage 2**：`service.spec.ts` 注入首条授权写入失败，验证绑定关闭、重启不恢复。另覆盖最终释放账本和授权、迟到结果、等待者退出，以及消息截断标记的实时查询和冷恢复。
- **Stage 3**：`dsh-host-harness-children.spec.ts` 验证 `session/new` 响应前的公告和输出按序落盘，启用委派触发同进程 `session/load` 后只增加新一轮输出。投影单测另覆盖首次导入、多次重连与清空子会话元数据。

**VERIFIED**：按[开发工作流](../../development/plugin-development-workflow.md#3-命令)运行兼容性、静态检查、构建、单测与协议回放（1,168 通过、1 跳过）、真实 Host（79 通过、4 跳过）、覆盖率及原基线、组合冒烟、打包检查、安装包冒烟和文档检查，另运行 `pnpm test:e2e`（Chromium 21/21）。
