# 实施计划：External Agent Runtime Framework 初始实现（M0–M6）

## 状态

已完成初始 MVP 实现并归档。验证范围和已知限制保留在下方各里程碑记录中。

## 目标

从 DSH 插件脚手架出发，建立具有清晰架构边界、稳定公共合同、可验证生命周期与可扩展工具贡献机制的 DSH External Agent Runtime Framework 初始工程交付。需求见 [产品定义](../../requirements/product-definition.md)；架构见 [架构总览](../../architecture/overview.md)。

## 里程碑与门禁

| 里程碑 | 内容                                                                                                                                      | 门禁                                                              |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| M0     | Monorepo 工具链、DSH 接缝调查与版本锁定、公共合同与 Port、ADR、测试基础设施、CI、文档治理、依赖评估                                       | G0：可构建、可测试、依赖边界可自动验证、关键上游限制已明确        |
| M1     | Runtime Core：Registry、Session Manager、生命周期、能力模型、输入调度、事件合同、Binding、错误与取消、并发与释放；Test Adapter 与合同测试 | G1：无 DSH/ACP 依赖完成创建、输入、事件、取消、关闭、受支持的恢复 |
| M2     | Generic ACP Adapter；真实 Harness 验证                                                                                                    | G2：至少两个真实 Harness 基本交互，零注入下保持原生配置           |
| M3     | DSH Integration Adapter                                                                                                                   | G3：真实 Host 验证共存、提交/取消、绑定与恢复语义                 |
| M4     | Tool Contribution API 与 MCP Bridge                                                                                                       | G4：真实 Agent 调用贡献工具；未授权/跨会话/撤销调用被拒           |
| M5     | Native UI 与事件投影                                                                                                                      | G5：真实 Host + Browser E2E                                       |
| M6     | 兼容矩阵、加固、交付                                                                                                                      | G6：可安装、可验证、可供其他插件使用                              |

## 待决的 Architecture Alignment 事项

无（ADR-0007 外部输出持久化已于 2026-12-11 由维护者选定方案 A：`appendPluginRecord`，登记为受限依赖，见 ADR-0002 受限依赖清单）。

## 已知上游阻塞

- **插件缺席窗口（已部分缓解）**：插件未加载（卸载或兼容门禁拒绝）时没有 `agent/created` veto 监听器；preset 哨兵（`EXTERNAL_SESSION_AGENT_PRESET`，M6 后续）已使所有 `resolve()`→`resumeObserved` 冷恢复路径在插件缺席时 fail closed（`agent-preset/not-found`）。残余：`session/create` claim/blank-reuse（请求方 preset 直走 `agents.resume`）、fork/subagent 直调、无 preset registry 的 profile——根治待上游持久所有权标记，提案草案见 [upstream-proposals.md](../../reference/upstream-proposals.md) 提案 1，是否提交由维护者决定。

## 验收证据

### M0

- 代码版本：`8dda5ad` + 未提交工作树（M0 全部改动在工作区）。
- 测试命令：`pnpm compat:check && pnpm lint && pnpm format:check && pnpm typecheck && pnpm arch:check && pnpm build && pnpm test && pnpm test:coverage && pnpm coverage:check && pnpm smoke && pnpm pack:check && pnpm smoke:packed && pnpm docs:check`。
- 环境：macOS（Darwin）、Node v24.22.3、pnpm 11.25.0。
- 实际结果：`VERIFIED` —— 全部门禁通过；仓库由单包脚手架重构为 pnpm workspace（contracts/core/testing/plugin），DSH pin 锁定 `0.2.2-rc.5`。
- 证据位置：根 `package.json` scripts、`pnpm-workspace.yaml`、`architecture.rules.json`、`scripts/check-architecture.mjs`、`scripts/check-coverage.mjs`、`coverage-baseline.json`。

### M1

- 代码版本：`8dda5ad` + 未提交工作树（M0+M1 全部改动在工作区）。
- 测试命令：`pnpm vitest run tests/contracts tests/security packages/core/test`；`pnpm test:coverage && pnpm coverage:check`；全量门禁 `pnpm lint && pnpm format:check && pnpm typecheck && pnpm arch:check && pnpm build && pnpm docs:check`。
- 环境：macOS（Darwin）、Node v24.22.3、pnpm 11.25.0；全部运行于 Test Adapter + 内存 Persistence，无 DSH/ACP 依赖（G1）。
- 实际结果：`VERIFIED` —— 100 项合同/安全/领域测试通过（会话生命周期 38、崩溃恢复 11、工具授权 39、领域单元 12，其中含资源释放断言：每条路径结束后 Test Adapter 存活连接与原生会话归零）。core 覆盖率 lines 95.4% / branches 87.4% / functions 95.7%，`coverage:check` 通过。M1 评审修复：detach/崩溃/取消收敛/附着失败/服务释放只关闭连接、不再调用原生 `close()`（仅显式 `close()` 与丢弃刚创建的会话关闭原生会话）；会话进入 `failed` 终态时撤销该会话全部工具授权与注入；附着失败路径泄漏的工具端点句柄已关闭。
- 证据位置：`tests/contracts/session.spec.ts`、`tests/contracts/session-resume.spec.ts`、`tests/security/tool-authority.spec.ts`、`packages/core/test/domain.spec.ts`、`tests/support/fixture.ts`、`packages/core/src/{domain,application}/`、`packages/testing/src/`、`coverage-baseline.json`。

### M2

- 代码版本：`8dda5ad` + 未提交工作树（M0–M2 全部改动在工作区）。
- 测试命令：`pnpm test`（adapter-acp 单元 + stdio fixture 集成 + `tests/protocol-replay` 回放）；`pnpm test:coverage && pnpm coverage:check`；全量门禁 `pnpm lint && pnpm format:check && pnpm typecheck && pnpm arch:check && pnpm build && pnpm docs:check`；真实 Agent 验证 `EAR_REAL_AGENTS=devin,agy,opencode node --experimental-transform-types scripts/validate-real-agents.mjs`（opt-in，不进 CI）。
- 环境：macOS arm64（Darwin）、Node v24.22.3、pnpm 11.25.0；`@agentclientprotocol/sdk` 2.12.1（ADR-0008，稳定 v1 入口）。
- 实际结果：`VERIFIED`（G2 达成）—— adapter-acp 单元/集成测试与 protocol replay 快照全部通过；真实 Agent 三方验证：Devin `3000.14.30821`、Antigravity `1.5.29`、OpenCode `1.18.32` 均 probe/create/prompt/cancel/resume/close 通过且 `mcpServers:[]` 零注入（OpenCode 需经 `session/set_config_option` 切换到已认证 provider，默认 `opencode/*` 模型 provider 未认证属环境限制，详见兼容矩阵）。codex-acp / claude-agent-acp / claude / codex 未安装 → NOT VERIFIED。adapter-acp 覆盖率 lines 88.4% / branches 76.5% / functions 88.5%（基线下限 88/76/88）。评审修复：`session/update` 在 `session/new|resume` 响应前到达时改为有界缓冲并在注册后按序冲刷（此前按未知 session 丢弃，Devin 实测丢 3 条）；`validate-real-agents.mjs` 改为只记录显式事实并对路径脱敏；`session/load` 响应类型修正为可为 `undefined`。
- 证据位置：`packages/adapter-acp/{src,test}/`、`tests/protocol-replay/`（fixtures `devin-basic`/`agy-basic`/`fixture-*`，脱敏自检通过）、`scripts/{capture-acp-transcript,validate-real-agents}.mjs`、`artifacts/real-agents/2026-12-11/`（gitignored）、`docs/reference/agent-compatibility-matrix.md`、`docs/architecture/acp-adapter.md`、`coverage-baseline.json`。

### M3

- 代码版本：`8dda5ad` + 未提交工作树（M0–M3 全部改动在工作区）。
- 测试命令：单元/合同 `pnpm test:coverage && pnpm coverage:check`；真实 Host `pnpm test:host`（`vitest.host.config.ts`，opt-in，`pnpm test` 排除 `tests/integration/**`）；全量门禁 `pnpm compat:check && pnpm lint && pnpm format:check && pnpm typecheck && pnpm arch:check && pnpm build && pnpm smoke && pnpm pack:check && pnpm smoke:packed && pnpm docs:check`。
- 环境：macOS arm64（Darwin）、Node v24.22.3、pnpm 11.25.0；DSH pin `0.2.2-rc.5`；真实 Host = 进程内 `runProfile` 启动 `web` profile + scratch `$DSH_HOME` + `dsh plugin add` 安装本插件；Harness = adapter-acp stdio fixture agent + 真实 `devin acp` 单用例。
- 实际结果：`VERIFIED`（G3 达成）—— adapter-dsh 单元测试与 plugin service 测试全部通过；真实 Host lane 11/11：native/external 会话共存、原生 `session.prompt`→external turn + `turn/start`/`user/message`/`turn/end` + `plugin:…/*` ignorable 记录、原生 `session.cancel`→`aborted`、原生 `updateQueue` 移除排队输入、`session/fork` 与未登记 binding 的原生 resume 均被 serial `agent/created` veto 拒绝且日志可读、重启后 `attach:'lazy'` 懒恢复（无 Harness 进程直到首次 prompt，`session/resume` 回同一 `externalSessionId`，无历史重放）、host 关闭无残留进程且 binding 保持 `active`、`devin acp` 真实 prompt completed。原生 Agent 回归（创建/列表/状态）通过；无模型凭据故未发真实原生 prompt。
- 边界说明：`runMaintenance` 按宿主语义实现（空闲时执行宿主任务，框架无内建维护）；`model.current()` 恒 `undefined`、`model.select()` `UNSUPPORTED`（模型权威属外部 Runtime，AD-08）；`appendPluginRecord` 受限依赖仅 `adapter-dsh/src/persistence/plugin-records.ts` 单模块（ADR-0007 方案 A）。
- 证据位置：`packages/adapter-dsh/{src,test}/`、`packages/plugin/src/{service,schema-validator,cordis-services.d.ts}`、`tests/integration/{dsh-host.spec.ts,support/host.ts}`、`vitest.host.config.ts`、`coverage-baseline.json`、`docs/architecture/dsh-integration.md`、`docs/reference/dsh-upstream-seams.md` §8、`docs/reference/upstream-proposals.md`、ADR-0002/0004/0007。

### M4

- 代码版本：`8dda5ad` + 未提交工作树（M0–M4 全部改动在工作区）。
- 测试命令：单元/合同/安全 `pnpm test:coverage && pnpm coverage:check`（含 `tests/security/tool-authority{,-mcp}.spec.ts` 51 项、`packages/tool-bridge-mcp` 38 项）；真实 Host `pnpm test:host`（`tests/integration/dsh-host-tools.spec.ts`）；真实 Agent 工具验证 `EAR_REAL_AGENTS=devin,opencode,agy EAR_MODEL=deepseek/deepseek-flash node --experimental-transform-types scripts/validate-agent-tools.mjs`（opt-in）；全量门禁 `pnpm compat:check && pnpm lint && pnpm format:check && pnpm typecheck && pnpm arch:check && pnpm build && pnpm smoke && pnpm pack:check && pnpm smoke:packed && pnpm docs:check`。
- 环境：macOS arm64（Darwin）、Node v24.22.3、pnpm 11.25.0；DSH pin `0.2.2-rc.5`；`@modelcontextprotocol/server`/`client` 2.4.0、ajv 8.20.0（ADR-0008）。
- 实际结果：`VERIFIED`（G4 达成）—— 新包 `tool-bridge-mcp` 实现 `ToolExposurePort`：HTTP 回环 Streamable HTTP（不可猜测路径 + Bearer 常量时间比较）与 stdio 代理（`bin/mcp-stdio-proxy.mjs`，env 回连一次性 token socket）；插件侧 ajv validator（draft-07/2020-12）替换最小子集；组合根接线 `toolExposure`。安全 spec 51 项全过（零注入、跨会话隔离、revoke/dispose/过期/次数/并发/schema，全部经真实 MCP client 断言）。真实 Host lane 4 pass / 1 skip：fixture agent MCP 客户端模式端到端调用+revoke 拒绝；`devin acp`、`opencode acp` 真实 harness 经 `dsh plugin add` 的 contributor 插件完成工具调用与 revoke 后拒绝；`agy acp` 因模型额度耗尽 BLOCKED（检测后诚实 skip）。独立探针 `validate-agent-tools.mjs`：devin VERIFIED（http）、opencode VERIFIED（stdio + `deepseek/deepseek-flash`）、agy BLOCKED（quota，~72h 重置）。评审修复：core `prepareEndpointForAttach` 原在 `session/new|resume` 返回后才 `setTools`，导致 harness 在会话调用期间 `tools/list` 看到空表——已提前到会话调用前发布。
- 边界说明：ACP v1 仅 `session/new|resume|load` 接受 `mcpServers`（`session-start` 注入），运行中 attach 为 `pending`；真实 Agent 对 MCP 调用发 `session/request_permission`（测试自动 `allow-once`，原生权限面属 M5）；Devin `session/load` 拒绝零 turn 会话（需 warm-up turn）。
- 证据位置：`packages/tool-bridge-mcp/{src,bin,test}/`、`packages/plugin/src/schema-validator.ts`、`tests/security/tool-authority{,-mcp}.spec.ts`、`tests/fixtures/tool-contributor-plugin/`、`tests/integration/dsh-host-tools.spec.ts`、`packages/adapter-acp/test/fixtures/fixture-agent.mjs`（MCP 客户端模式）、`scripts/validate-agent-tools.mjs`、`artifacts/real-agents/2026-12-11/tools-*.json`（gitignored）、`docs/guide/tool-contribution.md`、`docs/architecture/tool-authority.md` §4.1、`docs/reference/agent-compatibility-matrix.md` §3、ADR-0008、`coverage-baseline.json`。

### M5

- 代码版本：`8dda5ad` + 未提交工作树（M0–M5 全部改动在工作区）。
- 测试命令：单元/合同 `pnpm test:coverage && pnpm coverage:check`；真实 Host `pnpm test:host`（`tests/integration/dsh-host{,-api,-tools}.spec.ts`）；Browser E2E `pnpm test:e2e`（`playwright.config.ts`，opt-in，`pnpm test` 排除 `tests/e2e/**`）；全量门禁 `pnpm compat:check && pnpm lint && pnpm format:check && pnpm typecheck && pnpm arch:check && pnpm build && pnpm smoke && pnpm pack:check && pnpm smoke:packed && pnpm docs:check`。
- 环境：macOS arm64（Darwin）、Node v24.22.3、pnpm 11.25.0；DSH pin `0.2.2-rc.5`；`@playwright/test` 精确 pin + 缓存 Chromium。
- 实际结果：`VERIFIED`（G5 达成，fixture agent 维度）—— 宿主侧：Remote 方法统一 `(request, signal)` 签名并经真实 `/api` HTTP RPC 验证（`dsh-host-api.spec.ts` 10 例）；harness `permission.requested` 经 `ctx.approval` 进入原生 ApprovalPanel，`ApprovalOutcome`→ACP option 只映射 `allow-once`/`reject-once`，缺失/异常一律 `cancelled`（fail closed，`approvals.spec.ts` 14 例）；`externalAgentRuntime` 会话投影（`wire.view`，`stateVersion: 1`）把七种 `plugin:` 记录 + 原生 approval 审计对折叠为客户端可见状态（`external-runtime-projection.spec.ts` 33 例）。客户端侧：六个 `ConversationNodeDefinition` + 五个 `external-*` chat kind + 四个槽位 UI（hero/sidebar 创建入口、header 徽标+配置齿轮、composer dock 提示条+Settings）+ 原生 `MarkdownText`/`DiffBlock`/`JsonTree` 渲染 + `rpc.ts` 裸 RPC 客户端。Browser E2E 7/7：富回合全节点渲染、配置弹窗往返（fixture 存储为准）、reload 重放一致节点序列、ApprovalPanel approve→`allow_once`/reject→`reject_once`、stop→cancelled 通知、原生会话共存、host 重启重开续聊；零 console error/warning。截图/trace：`artifacts/e2e/<date>/`（gitignored）。
- 边界说明：会话头部徽标与齿轮在 blank 会话期被原生 `{!hideChrome}` 规则隐藏（首个 `turn/start` 前），配置入口由 composer dock 提示条承载——已实测并写入接缝文档；`conversation.input.model.options` 菜单子槽试装后移除（`ModelSelect` 无根面板返回路径）；原生模型选择器对外部会话恒空且 `model.select()` `UNSUPPORTED`（无隐藏接缝，上游事实）。真实 Agent（devin/opencode/agy）的 UI 层标 NOT VERIFIED——渲染路径与 agent 无关，ACP 层能力见兼容矩阵 §2。
- 证据位置：`packages/adapter-dsh/src/{agent/approvals.ts,projection/,remote.ts}`、`packages/plugin/src/client/{nodes,records,views,surfaces,rpc,projection,index}.ts(x)`、`tests/e2e/{external-session.spec.ts,support.ts}`、`tests/integration/dsh-host-api.spec.ts`、`packages/plugin/test/client-*.spec.ts(x)`、`docs/architecture/{dsh-integration.md §8,event-projection.md §4}`、`docs/guide/using-external-agents.md`、`docs/reference/{dsh-client-ui-seams.md,agent-compatibility-matrix.md §4}`、`coverage-baseline.json`。ADR-0007 决策不变（仍为七种 `plugin:` ignorable 记录 + `appendPluginRecord` 受限依赖），记录种类清单以 `plugin-records.ts` 为准。

### M6

- 代码版本：`8dda5ad` + 未提交工作树（M0–M6 全部改动在工作区）。
- 测试命令：单元/合同 `pnpm test:coverage && pnpm coverage:check`；真实 Host `pnpm test:host`（`tests/integration/dsh-host{,-api,-tools,-lifecycle,-crash,-plugin-absent,-stress,-native-regression,-packed}.spec.ts`，vitest host config，pool=forks 单并发）；Browser E2E `pnpm test:e2e`（`external-session.spec.ts` + `packed-install.spec.ts`）；全量门禁 `pnpm compat:check && pnpm lint && pnpm format:check && pnpm typecheck && pnpm arch:check && pnpm build && pnpm smoke && pnpm pack:check && pnpm smoke:packed && pnpm docs:check`。
- 环境：macOS arm64（Darwin 24.6.0）、Node v24.22.3、pnpm 11.25.0；DSH pin `0.2.2-rc.5`；`@playwright/test` 精确 pin + 缓存 Chromium；真实 Agent 证据环境同 M4/M5。
- 实际结果：`VERIFIED`（G6 达成）—— 九个 host spec 文件 34 passed / 1 skipped（agy 额度自跳过），87s；E2E 9/9（含 packed-install 两例）43s 零 console error；单元 577 passed / 1 skipped；全部门禁绿。
  - **G6.1 生命周期加固**（`dsh-host-lifecycle.spec.ts` 5 例 + `dsh-host-plugin-absent.spec.ts` 2 例 + `dsh-host-crash.spec.ts` 1 例）：service 行 disable→harness 进程与 MCP 端点/代理全部释放、binding 保持 `active`、re-enable 冷重注册且下个 prompt resume 同一 native 会话；contributor 插件真实 cordis dispose→工具吊销、缓存定义的 MCP 调用被拒、re-apply 恢复；`dsh plugin remove` 真实卸载后重启——服务消失、plugin 记录仍在日志、**原生 prompt/follow fail-closed `agent-preset/not-found`**（preset 哨兵，见下方 M6 后续）；harness 进程 SIGKILL mid-turn→turn 以 `error` 关闭、会话 detach、下个 prompt 重 attach；优雅停机 mid-turn→`interruptedTurnClosers` 平账、resume 正常。
  - **G6.2 资源/并发**（`dsh-host-stress.spec.ts`）：7 并发创建 + 跨会话并发 prompt + MCP 工具并发调用 + 慢回合 cancel 风暴 + 并发关闭；pid 文件追踪零残留子进程、暴露端口句柄清零、零 pending approval、binding store revision 一致无丢失。
  - **G6.3 原生回归**（`dsh-host-native-regression.spec.ts` 2 例）：插件安装 host 与裸 host 的原生会话面一致（create/list/status/queue edit）；`agents.setFactory` spy 恒 0 次调用；凭据只按**存在性**检查（`DEEPSEEK_API_KEY`/`DEEPSEEK_KEY`/`DSH_DEEPSEEK_API_KEY`，值永不读）；无凭据时两侧同为 no-real-prompt（`turnEnd=error`）。
  - **G6.4 Transcript 卫生**（`tests/protocol-replay/transcript-sanitizer.spec.ts`）：扫描全部入库 transcript/fixture 的 API-key 正则、Unix/Windows 用户家目录路径、邮箱 pattern，失败即红；`opencode-basic.jsonl` 补录（`capture-acp-transcript.mjs` 新增 `--set-config KEY=VALUE`，opencode 需 `model=deepseek/deepseek-flash`），replay 套件 7 例全绿。
  - **G6.5 安全审计**：`docs/development/security-audit.md`（中文）——威胁模型、信任边界（Harness 进程 / MCP 回环+Bearer / stdio 代理 auth 行 / 审批桥 / `env` 秘密永不落日志 / plugin 记录内容）、显式非目标（无 OS 沙箱、不控制 Harness 自有工具）、AD 回归门禁→测试文件映射、残余风险清单。
  - **G6.6 打包产物**：`dsh-host-packed.spec.ts`（2 例）——`pnpm pack` 真实 tarball → `dsh plugin add <tgz>` 进 scratch `$DSH_HOME` → web profile 启动 → 外部会话 create+prompt；零注入默认；`FIXTURE_MCP_NO_HTTP=1` 时 stdio 端点 spawn 的 `bin/mcp-stdio-proxy.mjs` realpath 证明确实解析自**安装副本**而非仓库；贡献工具调用成功。`tests/e2e/packed-install.spec.ts`（2 例）——同一浏览器流程在 tarball 安装上重放：client bundle 建会话 + 富回合全节点 + reload 重放一致。
  - **G6.7 兼容矩阵定稿**：`agent-compatibility-matrix.md` §2.0 汇总矩阵——fixture + Devin `3000.14.30821` + OpenCode `1.18.32` + Antigravity `1.5.29` 行 × 11 能力列逐项 VERIFIED/PARTIALLY/BLOCKED/NOT VERIFIED + 证据链接；OS 列仅 macOS arm64（Darwin 24.6.0），Windows/Linux 全部 `NOT VERIFIED`；未安装候选（codex-acp/claude-agent-acp/ZCode/Kimi/MiniMax/Gemini）标 NOT VERIFIED+原因，不推断。顺带修正 `tool-authority.md` §4.1 的过时 MCP-transport 论断（devin/opencode 实测均通告 http）。
  - **G6.8 指南与公共 API**：`docs/guide/installation.md`（安装+版本门禁+`agents[]` 配置示例，未验证候选显式标注）、`docs/guide/plugin-developer.md`（`ctx.externalAgentRuntime`/`ctx.externalAgentDsh` 消费、Tool Contribution API 四动作、生命周期、错误码、能力门控）、`docs/reference/public-api.md`（手写全量 API 参考：包 exports、两服务、Remote namespace 9 方法+wire 形状+错误映射、契约类型、RuntimeErrorCode 全表）、`examples/tool-contributor/`（零依赖示例插件，`tsconfig.examples.json` 纳入 typecheck）、guide/reference/root README 中英对同步。
- 边界说明：Antigravity G4 工具调用 BLOCKED（模型额度耗尽，~72h 重置）；真实 Agent 的 UI 层 NOT VERIFIED（渲染路径 agent 无关，fixture E2E 全覆盖）；plugin-absent 窗口的残余路径（`session/create` claim/blank-reuse、fork/subagent 直调、无 registry profile）记录在 `upstream-proposals.md` 提案 1（是否提交由维护者决定）；Windows/Linux 全部 NOT VERIFIED。
- 证据位置：`tests/integration/{dsh-host-lifecycle,dsh-host-crash,dsh-host-plugin-absent,dsh-host-stress,dsh-host-native-regression,dsh-host-packed}.spec.ts`、`tests/e2e/packed-install.spec.ts`、`tests/protocol-replay/transcript-sanitizer.spec.ts`、`tests/protocol-replay/fixtures/opencode-basic.jsonl`、`scripts/capture-acp-transcript.mjs`、`docs/development/security-audit.md`、`docs/reference/{agent-compatibility-matrix.md,public-api.md}`、`docs/guide/{installation,plugin-developer}.md`、`examples/tool-contributor/`、`docs/architecture/tool-authority.md` §4.1、根 README 对、`tsconfig.examples.json`、`coverage-baseline.json`。

#### M6 后续：plugin-absent fail-closed（preset 哨兵）

- 动机：M6 验收复审发现 plugin-absent 窗口违反「External Session 永不被恢复为 Native Agent」硬门禁——`agent/created` veto 依赖插件在场。复审定位到上游 `dsh-api-session-controller@0.2.2-rc.5` 的插件无关缝隙：冷恢复 `resumeObserved` 先 `composeAgent(presetForObservation)` → `presets.resolve`，未注册 preset id 以 `RemoteError('agent-preset/not-found')` 抛出，早于 `ctx.agents.resume`。
- 实现：`EXTERNAL_SESSION_AGENT_PRESET = 'dsh-ear'`（`adapter-dsh` 导出，刻意不注册；初版为 `dsh-ear/external`，后因原生 header 原样展示改为裸名）；create/resume header 均写入哨兵 meta（旧会话无哨兵、仍只有 veto 一层）。`ExternalAgent` 构造时 `bindScopeParent` 预绑定私有父级，封锁 `agentPresets.select`/`recompose` 对哨兵的覆写（select 在 bind 阶段抛错、`agent-preset/selected` 不落日志）。veto 保留为第一道防线（纵深防御）。
- 覆盖核实：`resolve()` 系触发点（prompt、follow/activate、selectModel、rename、updateQueue、fork-via-controller）全部 fail closed；`cancel` 不触发冷恢复；headless `assertAdoptable` 拒绝已记录 preset。残余：`session/create` claim/blank-reuse（UI 新建会话点击可命中 blank external session，cwd-only 刻意调用不要求 workspace 成员）、fork/subagent 直调、无 `agent-preset-registry` 的 profile——待上游持久所有权标记（提案 1）。
- 评估并否决：曾实现「workspace attach 延迟到首个 `turn/start`」以把 blank 会话移出 blank-reuse 候选池；E2E 实测否决——blank 会话脱离 `workspace.sessionIds` 后 hero composer 无 workspace chip 恒为 inert、永远无法发出第一条 prompt。已完整回退为 eager attach，残余如实记录（`dsh-integration.md` §5）。
- 验证：`dsh-host-plugin-absent.spec.ts` 重写为真实 `dsh plugin remove` + 重启断言 fail-closed（服务缺席、`agentPresets` 挂载、持久日志完整、`sc.prompt` 以 `gateway/internal` + sentinel 字符串拒绝、无 agent 发布、无新 turn 事件、`sc.list`/`sc.projections` 仍可列/观测）；`dsh-host-lifecycle.spec.ts` 新增 scope 封锁断言（`presets.select(agent,'minimal')` 拒绝 `/already bound/`、projection 仍为哨兵、无 `agent-preset/selected`）；UI 副作用核实——preset 选择器对哨兵只原样展示 id 字符串（`presetForSession` 不校验注册表），外部会话 preset 挑选被封锁拒绝，无核心流程破坏。
- 文档：`dsh-integration.md` §5（哨兵+封锁+blank-reuse 残余）、`upstream-proposals.md`（提案 1 降级为「已部分缓解」）、`security-audit.md`（威胁 #6 + 残余表）、ADR-0004 结论附录、`dsh-integration-api.md`/`dsh-client-ui-seams.md`/`public-api.md`（哨兵导出+§6 结论反转说明：原「不设 agentPreset」预判只覆盖 `reuseLive`/`restoreBlank`，漏掉了更早的 `resumeObserved`→`composeAgent` 路径）。

#### 交付前重命名：`dsh-ear`

- 维护者在首次推送前确定全量重命名（未发布，无迁移负担）：可发布包 `@dsh-electron/dsh-external-agent-runtime` → 无 scope 的 `dsh-ear`；根 workspace 包 → `dsh-ear-workspace`；仓库 `github.com/cherrchen/dsh-ear`。内部 `@dsh-ear/*` scope 不变。
- 同步标识符：cordis 行 id/`name`（`dsh-ear-compat`/`dsh-ear-service`/`dsh-ear-client`，client 锚点 `name: 'dsh-ear'` 裸包名）、记录命名空间 `plugin:dsh-ear/*`、preset 哨兵 `dsh-ear`、Connection channel `/dsh-ear`、存储 domain `dsh_ear`、环境变量 `DSH_EXTERNAL_AGENT_RUNTIME_COMPAT` → `DSH_EAR_COMPAT`（顺带修正 `upgrade.yml`/`upgrade-dsh.mjs` 中从未生效的脚手架残留 `DSH_PLUGIN_SCAFFOLD_COMPAT`——代码从未读取它，升级车道的 warn 之前实际是死配置）、scratch 前缀、`@module` 标签、日志前缀、测试夹具名。
- 有意保留的公共 API 名（描述性、已文档化）：`externalAgentRuntime` / `externalAgentDsh` 服务键、Remote namespace `externalAgentRuntime`、`externalAgentRuntimeCompat` 门禁服务、locale/node/slot 的 `external-agent` 域名、`data-external-*` 钩子。
- 历史文档中的 `dsh-plugin-scaffold` / `@dsh-electron` 字样属脚手架时期记录（completed plan、requirements、CHANGELOG 旧条目已重写），不再作为活标识符。
