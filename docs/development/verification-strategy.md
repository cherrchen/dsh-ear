# 验证策略

本文定义测试分层、覆盖率门禁与验收证据格式。门禁命令清单的真源是根 `package.json` 的 scripts 与 [插件开发工作流](./plugin-development-workflow.md)。

## 1. 测试分层

| 层                    | 位置                                                                                   | 依赖                                       | 说明                                                                              |
| --------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------- |
| Unit                  | `packages/*/test/**/*.spec.ts`                                                         | 无外部进程                                 | 包内单元                                                                          |
| Port Contract         | `packages/testing` 提供套件；`tests/contracts/` 执行                                   | Test Adapter / 脚本化 Agent                | 所有 Runtime Adapter 必须通过同一套件                                             |
| Architecture Boundary | `tests/architecture/` + `pnpm arch:check`                                              | TypeScript Compiler API                    | 正向（真实仓库）与反向（违规 fixture）                                            |
| Integration           | `tests/integration/`                                                                   | 真实子进程（脚本化 ACP Agent、MCP Client） | 跨包组装                                                                          |
| Protocol Replay       | `tests/protocol-replay/`                                                               | 脱敏 Transcript                            | 真实 Agent 录制（`scripts/capture-acp-transcript.mjs`），确定性回放、事件序列快照 |
| Security / Authority  | `tests/security/`                                                                      | Test Adapter + MCP Client                  | 授权正反向用例                                                                    |
| Real Agent            | `scripts/validate-real-agents.mjs`（opt-in，`EAR_REAL_AGENTS` 门禁，不进 `pnpm test`） | 真实 Harness 与本机认证                    | 记录为证据（`artifacts/real-agents/<date>/`，gitignored），不进 CI                |
| Real DSH Host         | `tests/integration/`（`vitest.host.config.ts`，`pnpm test:host`）                      | 真实 `dsh` 与临时 `$DSH_HOME`              | M3 起；CI `host-e2e` 车道在 ubuntu+macos 上运行（钉住 DSH）                       |
| Browser E2E           | `tests/e2e/`（`playwright.config.ts`，`pnpm test:e2e`）                                | 真实 Host + Playwright chromium            | M5 起；同一 CI `host-e2e` 车道，trace/截图随失败上传                              |
| Packed Artifact Smoke | `pnpm pack:check`、`pnpm smoke:packed`                                                 | 打包产物                                   | 发布形态                                                                          |

**Mock 结果不得代替 Real Agent、Real Host 或 Browser E2E 证据。** Test Adapter 只用于工程测试，不属于生产后端。

**本地测试包**：将 `DSH_SMOKE_PLUGIN_SOURCE` 设为待验收 `.tgz` 的绝对路径，运行 `pnpm exec playwright test tests/e2e/native-switch.spec.ts`，可用临时 Web Profile 验证实际安装包在慢启动时的发送保护和草稿承接。未设置时使用本地构建目录。

**操作系统证据**：开发机是 macOS（Darwin arm64）。Linux 上的 host/e2e 证据**只**来自 CI `host-e2e` 车道（`ubuntu-latest` + `macos-latest`，钉住 DSH 版本，真实 `dsh` 子进程 + Playwright chromium）；不得由 macOS 结果推断 Linux 行为，反之亦然。`pnpm test:host` 默认跳过真实 Agent 用例。仅在允许使用本机认证并接受可能的费用时，才通过 `EAR_REAL_AGENTS` 指定逗号分隔的名单（可选 `devin`、`opencode`、`agy`）。仅探测名单内的命令，命令不可用则跳过。CI 不设置该变量。

## 2. 覆盖率

- `pnpm test:coverage` 生成按包的 json-summary；`scripts/check-coverage.mjs` 对照 `coverage-baseline.json` 的按包与按模块（`modules`）下限执行 Non-regression Gate：任何被列入基线的模块低于下限或缺失即失败。
- 不使用仓库平均覆盖率掩盖关键模块缺测；每个里程碑结束时提高相应核心模块的下限。

## 3. 验收状态词汇

单项：`VERIFIED`、`PARTIALLY VERIFIED`、`FAILED`、`BLOCKED`、`NOT VERIFIED`、`NOT APPLICABLE`。

阶段：`PASS`、`PASS WITH LIMITATIONS`、`BLOCKED`、`FAIL`。`PASS WITH LIMITATIONS` 只用于明确的非核心限制，不得掩盖安全、会话恢复或执行语义失败。

## 4. 证据记录

每个里程碑的验收证据写入 `docs/plans/` 中对应 Plan 的「验收证据」章节（Plan 完成后随之归档到 `completed/`），每条至少包含：

- 需求 ID（见 [产品定义](../requirements/product-definition.md)）；
- 代码版本（`git rev-parse HEAD` + 工作树是否有未提交改动）；
- 测试命令；
- 环境（OS、Node、DSH 版本、Agent 名称与版本）；
- 实际结果（状态词汇 + 摘要）；
- 证据位置（测试文件、日志路径；真实 Agent 验证输出存放在已 gitignore 的 `artifacts/real-agents/<date>/`，脱敏后的 Transcript 以 `tests/protocol-replay/fixtures/*.jsonl` 入库）。

## 5. 强制回归与安全门禁

出现以下任一情况，相关阶段不得通过：External Agent 进入 DSH Native Agent Loop 或 PTC；默认注入任何 DSH 工具；未授权工具执行；跨会话越权；撤销后仍可执行；External Session 被恢复为 Native Agent；外部工具被 DSH 重复执行；虚构模型调用/推理步骤/工具执行记录；把不支持的能力伪装为支持；未经授权修改外部 Agent 全局配置；Native Agent 行为非预期回归；未记录的私有协议或实现依赖；进程、会话、MCP Server 或授权资源泄漏。
