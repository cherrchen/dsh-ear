# EAR 原生会话接入实施计划（Phase A 稳定化 → Phase B 原生接入）

**状态（2026-12-13）**：Phase A 与 Phase B 实现、文档与验证完成，`pnpm verify:all`、`pnpm compat:check`、`pnpm test:host`（12 文件 / 49 通过 / 1 跳过，含真实 Devin/agy/opencode）、`pnpm test:e2e`（9 通过，含 packed 安装）全绿；未 commit / push / tag / 发版，待维护者验收。

## 目标与约束

以 `main`（`25a53a8`）为基线、锁定 DSH `0.2.2-rc.5`，在 MVP 上完成原生会话接入：用户经 DSH 原生「新建聊天」与原生模型选择器选择 `<agent-runtime>/<model>` 虚拟模型（如 `devin/swe-2`），由 DSH 管理会话、EAR 调度完整外部 Harness。

硬约束：不重写 Runtime Core、不升级上游、不修改上游、不引入 Fusion Mode、不 Fork Composer / Native Agent Loop、不自绘模型选择弹窗；虚拟模型只作路由标识，绝不把 ACP 伪装成 LLM 推理接口；未经维护者授权不 commit / push / tag / 发版。

涉及安全承诺、上游限制或产品语义的决策写成 RDR（`docs/decisions/RDR-NNNN-*.md`，状态「待维护者对齐」）；明确的工程缺陷直接修复。

## Phase A — 接入前稳定化

| 编号 | 事项                                       | 已知事实（2026-12-13 调查）                                                                                                                                                                                                                                                                                    | 处置                                                                                                                                                                   |
| ---- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1   | v0.0.1 发布完整性与可恢复发布              | npm `dsh-ear@0.0.1` 已存在（sha512 `c6cd3b0e…41c1e6`，由取消的 `workflow_dispatch` 运行于 `cfd2006` 发布）；GitHub Release 不存在；标签 `v0.0.1`→`099db86` 已非 `main` 顶端，`verify` 的「标签=main 顶端」门禁使恢复无法重跑；恢复逻辑硬编码 `v0.0.1`                                                          | 通用恢复：手动触发的恢复模式只补全缺失制品、绝不重复发布；npm 已有版本时下载注册表归档并按注册表 `dist.integrity` 校验后复用；Release 已存在则跳过。逻辑抽成可单测脚本 |
| A2   | Linux Host Restart CI 不稳定               | `host-e2e (ubuntu-latest)` 两次在 `restart: lazy re-registration…` 失败：`process.exit unexpectedly called with "0"`（profile-boot 定时器）后 `Cannot read properties of undefined (reading 'get')`                                                                                                            | 复现并定位根因，修复测试宿主生命周期；补 Create/Resume/Close/Dispose 并发与资源释放测试                                                                                |
| A3   | 持久所有权、插件缺席接管、环境变量继承     | 见 [dsh-integration §5/§9](../../architecture/dsh-integration.md)；Harness 进程环境策略：[ADR-0010](../../decisions/ADR-0010-harness-environment-inheritance.md)（维护者批准方案 C：默认 `minimal`，旧配置同样 `minimal`，`inherit` 显式）；blank external session 被原生 `session.create` 复用已由 B0-P2 证否 | 已完成：`buildLaunchEnv` 按策略构造环境，配置面/GUI/Remote/单测同步（Host 秘密不可见、`passEnv` 透传、`inherit` 显式、`env` 最后覆盖）                                 |
| A4   | 全仓工程缺陷、覆盖率、架构门禁、文档与证据 | —                                                                                                                                                                                                                                                                                                              | 跑全量门禁，核对文档与证据一致性，修复明确缺陷                                                                                                                         |

**Phase A Gate**：A1–A4 完成，`pnpm compat:check && pnpm verify:all`、`pnpm test:host`、`pnpm test:e2e` 全绿，RDR 已登记。无阻塞问题则直接进入 Phase B。

## Phase B — 原生会话接入

### B0 接缝调查结论（已用真实 Host 探针验证）

探针 `tests/integration/dsh-host-native-seams.probe.spec.ts`（P1–P5）+ 证据日志 `artifacts/native-seams/2026-12-13/probe-run.log`，结论写入 [ADR-0009](../../decisions/ADR-0009-native-session-integration.md)：

1. 插件注册的虚拟 `LlmAdapter` 进入原生 catalog，blank 原生会话可 `selectModel`；虚拟 provider 的 `stream()` 失败使原生回合以 error 结束；`agent/pre-step` 收到虚拟选择。**成立**。
2. live external session 不能被原生 `session.create` 接管（scope 预绑定使 adopt 失败）；external session 正常出现在列表。**成立（fail closed）**。
3. 原生 `selectModel` 对 external session 返回 `session/model-unavailable`；`model/selection` 投影可见。**成立**。
4. 根上下文 `agent/pre-step` 可 reject 原生回合。**成立**。
5. 控制器后台保存默认模型后，`saveSelection(prev)` 可恢复并跨重启保持。**成立**。

## Phase B 实施结果（2026-12-13）

| 项                | 实现                                                                                                                                                                                    | 证据                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| B1 Runtime 注册表 | `adapter-dsh/src/native/runtime-config.ts`（独立 domain `dsh_ear_native`、乐观 revision、env 值 Host-only）                                                                             | `native-runtime-config.spec.ts` 18 例；`native-service.spec.ts` 注册表用例                             |
| B2 虚拟模型路由   | `native/virtual-models.ts`：每个启用 Runtime 一个 provider；`stream()` 恒失败关闭；原生 catalog 可见                                                                                    | 探针 P1；`host-native-model` catalog 用例；`native-virtual-models.spec.ts`                             |
| B3 会话提升       | `native/service.ts`：`session/event` 监听 + 同 cwd ExternalAgent 创建 + `plugin:dsh-ear/promotion` 记录 + 投影 `promotedSessionId`；客户端 dock 导航并归档 blank 壳；默认模型多延迟恢复 | 探针 P2/P5；`host-native-model` 提升/默认恢复用例；投影/服务单测                                       |
| B4 模型面         | 创建事务写 `model/selection`、恢复读最后一条；`model.select()` 仅同 Runtime + harness model 选项，异步失败回退；跨 Runtime/原生切换 `UNSUPPORTED`                                       | `transactions.spec.ts`、`external-agent.spec.ts`、`model.spec.ts`；`host-native-model` 同 Runtime 切换 |
| B5 入口收敛       | 移除 hero/sidebar「New external session」；`createExternalSession` Remote 保留兼容                                                                                                      | 客户端注册测试；`host-native-model` 旧路径用例                                                         |
| B6 GUI 配置页     | `settings.section`「外部运行时」：注册/编辑/删除/启停/连接检测/模型发现；Remote 方法 + 客户端 RPC                                                                                       | `client-runtime-settings.dom.spec.tsx` 5 例；`remote.spec.ts`、`client-rpc.spec.ts`                    |
| B7 旧会话兼容     | 无 `model/selection` 的旧会话 `model.current()` 为 `undefined`、跨边界 `select` 仍拒绝；历史/绑定/续聊不变                                                                              | `host-native-model` 兼容用例；`transactions.spec.ts`                                                   |
| B8 验证           | 真实 Host lane（含重启）、浏览器 E2E、打包安装                                                                                                                                          | 见证据索引                                                                                             |

## 验收

按任务要求逐项提交证据：GUI 配置/持久化/注册、原生新建与路由、流式/取消/历史/重启恢复、旧会话兼容、原生无回归、权限隔离、资源清理、fail-closed、真实 Host + Browser E2E + 打包安装。证据索引维护在本计划末尾，完成后归档至 `completed/`。

## 证据索引

- Phase A：
  - 发布恢复：`scripts/release-plan.mjs` + `tests/release/release-plan.spec.ts`（20 例）、`.github/workflows/release.yml`、[发布流程](../../development/release-workflow.md)；
  - Host Restart 抖动：[troubleshooting 记录](../../troubleshooting/host-restart-flake-fail-loud-handlers.md)，`tests/integration/support/host.ts` 修复；`pnpm test:host` restart 用例；
  - 并发/资源释放：`packages/core/test/runtime-service.spec.ts`（14 例）、`packages/adapter-dsh/test/unit/service.spec.ts` 并发组（6 例）；
  - 环境变量继承：[ADR-0010](../../decisions/ADR-0010-harness-environment-inheritance.md)（Accepted，方案 C）：`buildLaunchEnv` 策略化、`envPolicy`/`passEnv` 贯穿 cordis 配置/持久化注册表/Remote/设置页；单测覆盖 Host 秘密不可见、透传、显式 `inherit`、`env` 覆盖；`pnpm test:host` 真实 Agent（devin/agy/opencode）在 `minimal` 下全绿。
- Phase B：
  - B0 探针：`tests/integration/dsh-host-native-seams.probe.spec.ts`，日志 `artifacts/native-seams/2026-12-13/probe-run.log`；
  - 真实 Host 验收：`tests/integration/dsh-host-native-model.spec.ts`（catalog/提升/默认恢复/原生 prompt/cancel/同 Runtime 换模型/跨边界拒绝/重启续聊/旧 Remote 路径）；
  - 单元/组件：`packages/adapter-dsh/test/unit/native-*.spec.ts`、`transactions.spec.ts`、`external-agent.spec.ts`、`model.spec.ts`、`projection` 单测；`packages/plugin/test/client-runtime-settings.dom.spec.tsx`、`client-surfaces*.spec.ts(x)`、`client-rpc.spec.ts`；
  - 设置页集成：`settings.section` 注册导航 label + 图标（`settings.section.icon`）；页面命名为「外部 Harness」；注册/编辑表单复用 DSH 原生 `SettingsForm` / `SettingsValueField` / `SettingsSecretField` / `SegmentedControl` / `Switch`；Host 通过 `detectKnownHarnesses` 按 PATH 识别已安装的已知 Harness（devin/opencode/agy/gemini/claude-code/codex，仅检查存在、不执行），表单以下拉框预填命令与参数；截图 `artifacts/e2e/2026-12-13/harness-settings.png`、`harness-form.png`、`harness-form-picked.png`；
  - Browser E2E：`tests/e2e/external-session.spec.ts` 7 场景全绿（原生新建 → 原生模型选择器选虚拟模型 → 提升/导航 → 富回合 → 配置 → reload → 审批 → stop → 原生共存 → 重启续聊），截图/trace `artifacts/e2e/2026-12-13/`；`tests/e2e/packed-install.spec.ts` 证明打包 tarball 的客户端 bundle 走通同一原生流程；
  - 门禁：`pnpm compat:check && pnpm verify:all`、`pnpm test:host`、`pnpm test:e2e`。

## 未决/对齐事项

- [ADR-0010](../../decisions/ADR-0010-harness-environment-inheritance.md) 已由维护者批准并落地（默认 `minimal`，`inherit` 显式）。
- 原生↔外部跨边界切换语义、非 blank 会话切换仍按「未定义 + fail closed」处理（[ADR-0009](../../decisions/ADR-0009-native-session-integration.md) Consequences），如需支持应另行形成 RDR。
- 真实 Devin 在受限沙箱 HOME 下 `session/new` 失败属运行环境限制（其状态目录不可写）；验证时以可写 HOME 运行。
- 桌面应用里用 pnpm `link:` 指向 workspace 源码安装插件会在启用时触发 `ENOENT lstat profiles/*/node_modules/.pnpm/...`（workspace 私有虚拟存储路径泄漏进 profile）；诊断与处理见 [troubleshooting](../../troubleshooting/desktop-plugin-enable-enoent-pnpm-path.md)，产品路径应使用 packed tarball 安装（E2E packed 场景已覆盖）。
