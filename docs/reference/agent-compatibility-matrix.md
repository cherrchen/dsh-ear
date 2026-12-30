# Agent 兼容矩阵

本矩阵按「Agent × 操作系统 × 能力」分别记录**实际验证结果**。未执行的组合一律标记 `NOT VERIFIED`；不得从 macOS 结果推导 Windows / Linux。状态词汇见 [验证策略](../development/verification-strategy.md#3-验收状态词汇)。

真实会话验证环境（独立初始化探针见 §6）：**仅 macOS arm64（Darwin 24.6.0）、Node v24.22.3**、`@dsh-ear/adapter-acp` + `@agentclientprotocol/sdk` 2.12.1（ACP protocolVersion 1）。Windows 与 Linux 的真实会话对所有 Agent 均为 `NOT VERIFIED`，不得从 macOS 结果推导。证据明细在 gitignored 的 `artifacts/real-agents/2026-12-11/<agent>.json` 与 `artifacts/e2e/<date>/`；已入库的脱敏录制 Transcript 为 `tests/protocol-replay/fixtures/{devin,agy,opencode,fixture-*}-basic.jsonl` 等（`opencode-basic.jsonl` 于 M6 补录，录制脚本新增 `--set-config`），全部入库文件由 `tests/protocol-replay/transcript-sanitizer.spec.ts` 做秘密扫描审计。

## 1. 候选 Agent 与 ACP 入口

| Agent        | ACP 入口                                                                        | 本机（macOS arm64）可用性                     | 认证                                                                                                                              |
| ------------ | ------------------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Codex        | [`codex-acp`](https://github.com/agentclientprotocol/codex-acp)                 | NOT VERIFIED                                  | 登录或 API key；仅发现凭据文件不能确认认证                                                                                        |
| Claude Code  | [`claude-agent-acp`](https://github.com/agentclientprotocol/claude-agent-acp)   | NOT VERIFIED                                  | 未确认；不能从桌面客户端登录态推断 SDK 可用                                                                                       |
| Devin        | `devin acp`                                                                     | 已安装 `devin 3000.14.30821`                  | 已配置（prompt 正常完成）                                                                                                         |
| OpenCode     | `opencode acp`                                                                  | 已安装 `opencode 1.18.32`                     | `xai`/`deepseek` provider 已配置；默认 `opencode/*` 模型的 `opencode-login` 未完成                                                |
| Antigravity  | `agy acp`                                                                       | 验证记录为 `agy 1.5.29`；本机后续升级 `1.6.0` | `1.5.29` 已配置（prompt 正常完成；2026-12-11 起模型额度耗尽）；`1.6.0` 本机 executor BLOCKED，见 §3                               |
| Kimi CLI     | [`kimi acp`](https://moonshotai.github.io/kimi-code/en/reference/kimi-acp.html) | NOT VERIFIED                                  | 先配置 CLI                                                                                                                        |
| MiniMax Code | [`mcode acp`](https://code.minimax.io/docs/cli/integrations)                    | NOT VERIFIED                                  | 注意账号区域、profile；[命令参考](https://code.minimax.io/docs/cli/reference)                                                     |
| Gemini CLI   | [`gemini --acp`](https://geminicli.com/docs/cli/acp-mode/)                      | NOT VERIFIED                                  | 旧版可能需 `--experimental-acp`，按本机帮助手动配置                                                                               |
| Oh My Pi     | [`omp acp`](https://omp.sh/docs/acp)                                            | NOT VERIFIED                                  | 配置 provider；使用独立二进制或满足 [npm 包](https://www.npmjs.com/package/@oh-my-pi/pi-coding-agent)要求的 Bun，不当作 Node 脚本 |
| Pi           | [`pi-acp`](https://github.com/svkozak/pi-acp)（社区适配器）                     | NOT VERIFIED                                  | 另需已配置的 `pi`；`pi --mode rpc` 不是 ACP                                                                                       |
| ZCode        | [`zcode-acp-server`](https://github.com/william0wang/zcode-acp)（社区适配器）   | NOT VERIFIED                                  | 另需 ZCode CLI 与凭据；`zcode app-server --stdio` 不是 ACP，不用桌面入口 `zcode-acp` 替代                                         |

### 发行依赖与证据边界

以下是 npm 指定版本元数据（`bin`、`dependencies`、`optionalDependencies`、`license`），不是平台实测；[ACP 入口列表](https://agentclientprotocol.com/get-started/agents)或上游能力声明也不是本插件的验证结果。

- [`@agentclientprotocol/codex-acp@2.18.0`](https://www.npmjs.com/package/@agentclientprotocol/codex-acp/v/2.18.0)（Apache-2.0）→ [`@openai/codex@^0.180.0`](https://www.npmjs.com/package/@openai/codex/v/0.180.0)（Apache-2.0）。0.180.0 的可选原生包覆盖 macOS / Linux / Windows 的 x64、arm64；可按适配器文档用 `CODEX_PATH` 指向兼容的 Codex。API key 模式下 `CODEX_API_KEY` 优先于 `OPENAI_API_KEY`。
- [`@agentclientprotocol/claude-agent-acp@0.119.2`](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp/v/0.119.2)（Apache-2.0）→ [`@anthropic-ai/claude-agent-sdk@0.3.355`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk/v/0.3.355)（`SEE LICENSE IN README.md`）。可选原生包覆盖上述六种组合及 Linux musl x64、arm64。**SDK 和原生包不能套用适配器的 Apache 许可**；见 [SDK 许可](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/LICENSE.md)及各包随附条款，使用和再分发前须单独核对 Anthropic 商业条款。

两个适配器的 JS 入口均为 `dist/index.js`。仅有该文件不证明原生依赖完整、进程能启动、认证通过、模型有额度或支持任何特定 ACP 能力。跳过 optional dependencies、跨平台复制安装树、Desktop 的 PATH 差异都可能导致缺失。安装和回退见[安装指南](../guide/installation.md#3-注册-harness-与配置-agents)。

## 2. 验证结果（2026-12-11，macOS arm64）

### 2.0 能力总览矩阵（G6 定稿）

每格一个状态词；`—` 表示该能力对该 Agent 不适用或未被选中。所有行的 OS 均为 **macOS arm64（Darwin 24.6.0）**；Windows / Linux 的真实会话全部 `NOT VERIFIED`。

| Agent（版本）                             | launch / initialize | session/new  | resume / load      | prompt / 流式                        | cancel       | permission                     | config options | MCP 端点（http / stdio）                              | G4 工具调用  | UI E2E       |
| ----------------------------------------- | ------------------- | ------------ | ------------------ | ------------------------------------ | ------------ | ------------------------------ | -------------- | ----------------------------------------------------- | ------------ | ------------ |
| fixture-agent（测试替身，非真实 Harness） | VERIFIED            | VERIFIED     | VERIFIED           | VERIFIED                             | VERIFIED     | VERIFIED（replay）             | VERIFIED       | http VERIFIED / stdio VERIFIED（packed lane）         | VERIFIED     | VERIFIED     |
| Devin `3000.14.30821`                     | VERIFIED            | VERIFIED     | VERIFIED（load）   | VERIFIED                             | VERIFIED     | VERIFIED（G4 allow-once 往返） | VERIFIED       | http VERIFIED / stdio NOT VERIFIED                    | VERIFIED     | NOT VERIFIED |
| Antigravity `1.5.29`                      | VERIFIED            | VERIFIED     | VERIFIED（resume） | VERIFIED                             | VERIFIED     | NOT VERIFIED（额度阻塞未触发） | VERIFIED       | http PARTIALLY（注入被接受，调用 BLOCKED）/ stdio N/A | BLOCKED      | NOT VERIFIED |
| OpenCode `1.18.32`                        | VERIFIED            | VERIFIED     | VERIFIED（resume） | PARTIALLY→VERIFIED（切已认证模型后） | VERIFIED     | VERIFIED（G4 allow-once 往返） | VERIFIED       | http VERIFIED / stdio NOT VERIFIED                    | VERIFIED     | NOT VERIFIED |
| Codex（`codex-acp` 2.18.0）               | VERIFIED（§6）      | NOT VERIFIED | NOT VERIFIED       | NOT VERIFIED                         | NOT VERIFIED | NOT VERIFIED                   | NOT VERIFIED   | NOT VERIFIED                                          | NOT VERIFIED | NOT VERIFIED |
| Claude Code（`claude-agent-acp` 0.119.2） | VERIFIED（§6）      | NOT VERIFIED | NOT VERIFIED       | NOT VERIFIED                         | NOT VERIFIED | NOT VERIFIED                   | NOT VERIFIED   | NOT VERIFIED                                          | NOT VERIFIED | NOT VERIFIED |
| ZCode                                     | NOT VERIFIED        | NOT VERIFIED | NOT VERIFIED       | NOT VERIFIED                         | NOT VERIFIED | NOT VERIFIED                   | NOT VERIFIED   | NOT VERIFIED                                          | NOT VERIFIED | NOT VERIFIED |
| Kimi Code                                 | NOT VERIFIED        | NOT VERIFIED | NOT VERIFIED       | NOT VERIFIED                         | NOT VERIFIED | NOT VERIFIED                   | NOT VERIFIED   | NOT VERIFIED                                          | NOT VERIFIED | NOT VERIFIED |
| MiniMax Code                              | NOT VERIFIED        | NOT VERIFIED | NOT VERIFIED       | NOT VERIFIED                         | NOT VERIFIED | NOT VERIFIED                   | NOT VERIFIED   | NOT VERIFIED                                          | NOT VERIFIED | NOT VERIFIED |
| Gemini                                    | NOT VERIFIED        | NOT VERIFIED | NOT VERIFIED       | NOT VERIFIED                         | NOT VERIFIED | NOT VERIFIED                   | NOT VERIFIED   | NOT VERIFIED                                          | NOT VERIFIED | NOT VERIFIED |
| Pi / Oh My Pi                             | NOT VERIFIED        | NOT VERIFIED | NOT VERIFIED       | NOT VERIFIED                         | NOT VERIFIED | NOT VERIFIED                   | NOT VERIFIED   | NOT VERIFIED                                          | NOT VERIFIED | NOT VERIFIED |

说明：

- **stdio 列**：三个真实 Agent 均通告 `mcpCapabilities.http`，传输选择恒为 HTTP；stdio 代理路径由 fixture-agent（`FIXTURE_MCP_NO_HTTP=1`，packed host lane）与 `tool-bridge-mcp` 集成测试覆盖，未对真实 Agent 强制 stdio（`EAR_PREFER_STDIO=1` 诊断开关存在但未留存实机证据）。
- **推理等级（`thought_level`）**：Devin 与 Antigravity 在 ACP `configOptions` 中通告 `thought_level`（本机 agy 实测 values 为 `low`/`medium`/`high`/`xhigh`，current 为 `high`）；OpenCode 1.18.32 只通告 `model`/`mode`，没有推理等级通道（2026-12-13 本机实测）。插件把 Harness 报告的 `thought_level` 暴露为原生模型选择器的 Effort 行；未报告时不显示。
- **permission 列**：真实 Agent 的 OK 类 prompt 不触发权限请求；Devin / OpenCode 在 G4 MCP 工具调用前实测发出 `session/request_permission` 并被宿主应答 `allow-once`（§3 注）。
- **UI E2E 列**：渲染路径与 Agent 无关（记录 fold → 节点 → 视图），fixture 覆盖全部节点类与交互；真实 Agent 的 UI 差异只可能来自其 ACP 事件内容（§2 能力已逐项验证）。
- **仅核对入口的候选**：§1 所列命令及发行包不改变真实能力的 `NOT VERIFIED` 状态。

以下逐 Agent 记录明细证据。

每行记录：Agent 与版本、能力项、状态、证据。`permission` 行的真实 Agent 验证为 `NOT VERIFIED`（OK 类 prompt 未触发权限请求），但同一投影路径由已入库 replay fixture `fixture-permission.jsonl` 覆盖；G4 期间 Devin / OpenCode 的 MCP 调用前权限往返另获实机验证（见 §3 末注）。

| Agent（版本）                                              | 能力                                                                                       | 状态                                                                                                                                                                                                                                                                | 证据                                                                                  |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Devin `3000.14.30821`（agentInfo `affogato`）              | probe / initialize                                                                         | VERIFIED                                                                                                                                                                                                                                                            | `artifacts/real-agents/2026-12-11/devin.json`；replay `devin-basic.jsonl`             |
|                                                            | createSession（`session/new`，`mcpServers:[]`）                                            | VERIFIED                                                                                                                                                                                                                                                            | 同上；`mcpServersEmpty: true`                                                         |
|                                                            | prompt 流式（`message.delta`/`reasoning.delta`/`usage.reported` → `turn.ended completed`） | VERIFIED                                                                                                                                                                                                                                                            | 同上                                                                                  |
|                                                            | cancel（`session/cancel` → `turn.ended cancelled`）                                        | VERIFIED                                                                                                                                                                                                                                                            | 同上                                                                                  |
|                                                            | resume / load                                                                              | VERIFIED（经 `load`；agent 未通告 `sessionCapabilities.resume`，binding `resumeStrategy=load`）                                                                                                                                                                     | 同上                                                                                  |
|                                                            | close（`session/close`）                                                                   | VERIFIED                                                                                                                                                                                                                                                            | 同上                                                                                  |
|                                                            | permission（`session/request_permission` 往返）                                            | NOT VERIFIED（真实运行未触发；fixture replay 覆盖）                                                                                                                                                                                                                 | `fixture-permission.jsonl`                                                            |
|                                                            | config options（`mode`/`model`/`thought_level`/`speed` + 合成 `acp.mode`）                 | VERIFIED                                                                                                                                                                                                                                                            | `devin.json` `steps.session.configOptions`                                            |
|                                                            | fork / steering                                                                            | NOT SUPPORTED（ACP v1 稳定入口无对应方法）                                                                                                                                                                                                                          | [ACP Adapter](../architecture/acp-adapter.md)                                         |
| Antigravity `1.5.29`（agentInfo `Antigravity ACP Server`） | probe / initialize                                                                         | VERIFIED                                                                                                                                                                                                                                                            | `artifacts/real-agents/2026-12-11/agy.json`；replay `agy-basic.jsonl`                 |
|                                                            | createSession（`session/new`，`mcpServers:[]`）                                            | VERIFIED                                                                                                                                                                                                                                                            | 同上；`mcpServersEmpty: true`                                                         |
|                                                            | prompt 流式                                                                                | VERIFIED                                                                                                                                                                                                                                                            | 同上                                                                                  |
|                                                            | cancel                                                                                     | VERIFIED                                                                                                                                                                                                                                                            | 同上                                                                                  |
|                                                            | resume / load                                                                              | VERIFIED（经 `resume`；agent 同时通告 resume 与 load，策略取 `resume`）                                                                                                                                                                                             | 同上                                                                                  |
|                                                            | close                                                                                      | VERIFIED                                                                                                                                                                                                                                                            | 同上                                                                                  |
|                                                            | permission                                                                                 | NOT VERIFIED（同上，fixture 覆盖）                                                                                                                                                                                                                                  | `fixture-permission.jsonl`                                                            |
|                                                            | config options（`model`/`thought_level`/`mode` + 合成 `acp.mode`；另通告 audio 输入）      | VERIFIED                                                                                                                                                                                                                                                            | `agy.json`                                                                            |
|                                                            | fork / steering                                                                            | NOT SUPPORTED                                                                                                                                                                                                                                                       | [ACP Adapter](../architecture/acp-adapter.md)                                         |
| OpenCode `1.18.32`                                         | probe / initialize                                                                         | VERIFIED                                                                                                                                                                                                                                                            | `artifacts/real-agents/2026-12-11/opencode.json`                                      |
|                                                            | createSession（`session/new`，`mcpServers:[]`）                                            | VERIFIED                                                                                                                                                                                                                                                            | 同上；`mcpServersEmpty: true`                                                         |
|                                                            | prompt 流式                                                                                | PARTIALLY VERIFIED：默认模型 `opencode/big-pickle` 的 provider 未认证（`opencode-login` 未完成），prompt 静默 0 token、cancel 后 `end_turn` 零用量；经 `session/set_config_option` 切到已认证 provider（`deepseek/deepseek-flash`）后 prompt/cancel/resume 全部正常 | 同上 `steps.setModel`；诊断录音 `/tmp/opencode-acp-raw.log`（会话内临时文件，未入库） |
|                                                            | cancel                                                                                     | VERIFIED（切换模型后；默认模型下 cancel 亦返回 `end_turn` 但零用量）                                                                                                                                                                                                | 同上                                                                                  |
|                                                            | resume / load                                                                              | VERIFIED（经 `resume`）                                                                                                                                                                                                                                             | 同上                                                                                  |
|                                                            | close                                                                                      | VERIFIED                                                                                                                                                                                                                                                            | 同上                                                                                  |
|                                                            | permission                                                                                 | NOT VERIFIED（真实运行未触发；fixture 覆盖）                                                                                                                                                                                                                        | `fixture-permission.jsonl`                                                            |
|                                                            | config options（`model` 大选单 + `mode`；`set_config_option` 生效）                        | VERIFIED                                                                                                                                                                                                                                                            | `opencode.json`                                                                       |
|                                                            | fork / steering                                                                            | NOT SUPPORTED（agent 通告 `sessionCapabilities.fork` 但稳定 v1 无 `session/fork` 方法）                                                                                                                                                                             | [ACP Adapter](../architecture/acp-adapter.md)                                         |
| codex-acp `2.18.0` / claude-agent-acp `0.119.2`            | initialize 探针                                                                            | VERIFIED（仅 initialize；macOS 隔离环境）                                                                                                                                                                                                                           | §6                                                                                    |
| 同上两个适配器的其余能力、claude / codex CLI               | 全部其余                                                                                   | NOT VERIFIED                                                                                                                                                                                                                                                        | —                                                                                     |
| ZCode / Kimi Code / MiniMax Code / Gemini / Pi / Oh My Pi  | 全部                                                                                       | NOT VERIFIED（未执行真实会话）                                                                                                                                                                                                                                      | —                                                                                     |

## 3. 工具贡献（G4）验证结果（2026-12-11，macOS arm64）

方法：`scripts/validate-agent-tools.mjs` 走**真实 core 栈**（`createAcpRuntime` + `createRuntimeService` + `createMcpToolExposure`），注册一个贡献工具 `probe_tools__echo`，attach+grant 后 detach→resume 让 `mcpServers` 在 session-start 注入，prompt 要求调用该工具，随后 revoke 再 prompt。证据：`artifacts/real-agents/2026-12-11/tools-<agent>.json` 与 `tools-summary.json`。

实测传输选择（以 `tools-<agent>.json` 的 `mcpServersAnnounced` 为准）：Devin / Antigravity / OpenCode 三者**均通告 `mcpCapabilities.http`**，端点一律走 HTTP 回环；OpenCode 1.18.32 的 capabilities 含 `http+sse`（`opencode.json` 与 `tools-opencode.json` 一致）。stdio 代理路径未被真实 Agent 选中，证据见下表 fixture 行与 §2.0 说明。

| Agent（版本）                   | MCP 工具调用                                | 状态                    | 备注                                                                                                                                                                                                                    |
| ------------------------------- | ------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Devin `3000.14.30821`           | `probe_tools__echo` 经 HTTP 端点调用成功    | VERIFIED                | handler 在 host 内执行 1 次；revoke 后再次 prompt 无执行。注意：`session/load` 对**零 turn 会话**报 `session_not_found`，需先有一个 warm-up turn                                                                        |
| OpenCode `1.18.32`              | `probe_tools__echo` 经 HTTP 端点调用成功    | VERIFIED                | 需 `EAR_MODEL=deepseek/deepseek-flash`（默认 provider 未认证）；agent 对 MCP 调用发 `session/request_permission`，验证脚本自动应答 `allow-once`                                                                         |
| Antigravity `1.5.29`            | —                                           | BLOCKED（模型额度耗尽） | agent 回复 "Individual quota reached … Resets in ~72h"；`mcpServers`(http) 已通告且被接受，会话可用但无法产生任何工具调用，额度恢复后重测                                                                               |
| fixture-agent（MCP 客户端模式） | `fixture_tools__echo`/`add` 经真实 DSH host | VERIFIED                | `pnpm test:host` → `tests/integration/dsh-host-tools.spec.ts`（4 pass / 1 skip：agy 额度跳过）；stdio 路径另由 `dsh-host-packed.spec.ts`（`FIXTURE_MCP_NO_HTTP=1` → stdio 代理，proxy bin 解析自 tarball 安装副本）覆盖 |

G4 期间新确认的 permission 事实：Devin 与 OpenCode 在调用 MCP 工具前会发 `session/request_permission`，宿主应答 `allow-once` 后调用正常完成——permission 往返机制在真实 Agent 上得到验证（此前矩阵 §2 的 permission 行仅由 fixture replay 覆盖）。

2026-12-19 补充观察（不计入 VERIFIED 行）：本机升级到 `agy 1.6.0` 后，在当前账号/地区下 `agy acp` 的 `configOptions` 只通告 `mode`/`acp.mode`，未通告 `model`/`thought_level`；ACP prompt 返回 `failed to construct executor: plan model not specified`，直接 `agy -p` 又命中 `User location is not supported for the API use`。因此 host lane 的 agy 真实工具用例在该机诚实 skip；这不改变 `1.5.29` 的历史验证结论，也不构成对 `1.6.0` 的 VERIFIED。

## 4. Native UI 与 Browser E2E（G5，2026-12-12，macOS arm64）

方法：`pnpm test:e2e`（opt-in，Playwright + 缓存 Chromium）在真实 `web` profile 上验证完整浏览器交互。E2E 使用 **ACP fixture agent**（`tests/e2e/external-session.spec.ts`，8 场景全绿）：经原生新建会话与虚拟模型创建外部会话 → 原生 composer 提示 → 流式 assistant Markdown + Harness reasoning 的 Think row + plan + 动作词工具 rows（diff/terminal 引用、execute 终端卡片、长标题换行）渲染 → 原生 ApprovalPanel 应答（approve→`allow_once`，reject→`reject_once`）→ 停止慢回合 → cancelled 通知 → 原生会话共存 → 页面重载历史重放一致节点 → host 重启后重开续聊。另覆盖：header 齿轮的配置弹窗往返（fixture 持久化存储为准）、composer mode chip 与原生 permission chip 隐藏、状态点徽标、设置页注册/获取模型/编辑/删除（`external-harness-settings.spec.ts`，含 150 个模型的大目录往返）。截图与 trace 在 `artifacts/e2e/<date>/`（gitignored）。

| Agent                                                     | Browser UI（M5/G5）                    | 状态                    | 备注                                                                                   |
| --------------------------------------------------------- | -------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------- |
| fixture-agent（E2E 专用 scenario）                        | 全部节点类 + 审批 + 配置 + 重放 + 重启 | VERIFIED                | `tests/e2e/external-session.spec.ts`；渲染路径与 agent 无关（记录 fold → 节点 → 视图） |
| Devin `3000.14.30821`                                     | —                                      | NOT VERIFIED（UI 层面） | ACP 层能力见 §2 VERIFIED；浏览器 lane 未对真实 harness 跑过（可选实机用例未执行）      |
| OpenCode `1.18.32`                                        | —                                      | NOT VERIFIED（UI 层面） | 同上；另需 `EAR_MODEL` 切到已认证 provider                                             |
| Antigravity `1.5.29`                                      | —                                      | NOT VERIFIED（UI 层面） | 同上；且 G4 时模型额度耗尽                                                             |
| 其他候选（codex/claude/zcode/kimi/minimax/gemini/pi/omp） | —                                      | NOT VERIFIED            | 未执行真实浏览器会话                                                                   |

说明：UI 层（记录 → 投影 → 节点 → 视图）消费的是与 agent 无关的 `plugin:` 记录与投影字段，fixture 已覆盖全部节点类与交互路径；真实 Agent 的 UI 差异只可能来自其 ACP 事件内容差异（§2 已逐项验证）。G6 新增 packed-artifact 浏览器 lane：`tests/e2e/packed-install.spec.ts` 在 `dsh plugin add <tgz>` 安装的产物上重放创建会话 + rich turn + 重载回放（`pnpm test:e2e` 内）。如需实机 UI 证据，可对 `devin acp` 手动复现 §5 复现方式中的 host lane 后用浏览器打开同一 `$DSH_HOME`。

## 5. 复现方式

```bash
# 真实 Agent 验证（opt-in，不进 pnpm test；每 agent ≤3 个短 prompt）
EAR_REAL_AGENTS=devin,agy,opencode EAR_MODEL=deepseek/deepseek-flash \
  node --experimental-transform-types scripts/validate-real-agents.mjs

# 真实 Agent 工具贡献验证（G4；真实 MCP bridge + 贡献工具调用 + revoke）
EAR_REAL_AGENTS=devin,agy,opencode EAR_MODEL=deepseek/deepseek-flash \
  node --experimental-transform-types scripts/validate-agent-tools.mjs
# 诊断开关：EAR_PREFER_STDIO=1 强制 stdio 传输（即使 agent 通告 http）

# DSH 真机 host lane（fixture + devin/opencode/agy 真实 harness + M6 加固：
#   lifecycle / crash / stress / native-regression / plugin-absent / packed tarball）
pnpm test:host

# Browser E2E lane（真实 web profile + Chromium；fixture agent scenarios + packed-install）
pnpm test:e2e

# Transcript 录制（脱敏自检后写入 tests/protocol-replay/fixtures/；
#   --set-config KEY=VALUE 可在 prompt 前固定 config option，如 opencode 的模型）
node --experimental-transform-types scripts/capture-acp-transcript.mjs \
  --command devin --arg acp --name devin-basic
node --experimental-transform-types scripts/capture-acp-transcript.mjs \
  --command opencode --arg acp --set-config model=deepseek/deepseek-flash \
  --name opencode-basic
```

`EAR_MODEL` 为可选项：仅当 agent 提供 `model` config option 时生效（OpenCode 默认模型 provider 未认证时用于切换到已配置 provider）。录制的 Transcript 入库前还需通过 `tests/protocol-replay/transcript-sanitizer.spec.ts` 的秘密扫描（随 `pnpm test` 自动执行）。

## 6. npm ACP 适配器 initialize 探针

复现：在仓库根目录执行 `node scripts/probe-acp-distribution.mjs`。脚本核对包名、固定版本和 bin 入口，对本地安装的两个 npm ACP 适配器 JS 入口，在**隔离环境**（空临时 `HOME`、最小环境变量、PATH 仅包含 Node 所在目录）经 stdin 发送单条 `initialize`（`protocolVersion:1`，`clientCapabilities:{}`），20s 超时；仅记录通告的能力/版本/错误，未发送任何 prompt、未接触凭据。

| 适配器                                          | initialize | 通告的 `sessionCapabilities.systemPrompt` |
| ----------------------------------------------- | ---------- | ----------------------------------------- |
| `@agentclientprotocol/codex-acp@2.18.0`         | PASS       | 通告 `systemPrompt`（含 append 路径）     |
| `@agentclientprotocol/claude-agent-acp@0.119.2` | PASS       | 仅通告 `systemPrompt.mode.override`       |

说明与边界：

- 按 `@agentclientprotocol/sdk` v1 类型定义，`mode.override` 是**基线 append 之外**的附加模式；两个厂商的 initialize 通告都覆盖了 append 能力的存在，但**两者均未实际验证注入行为**（未跑 `session/new`+instructions+prompt）。
- Claude 适配器独有的 `override` 模式**本插件从未使用**（只发送 `mode:'append'`，且仅在协商到 `systemPrompt` 时发送）。
- 2026-12-24 在 macOS arm64 本地验证。2026-12-25 的 [CI 运行](https://github.com/cherrchen/dsh-ear/actions/runs/51782690322)中，Ubuntu、macOS、Windows 三个 distribution 任务的探针步骤均通过。两个适配器在这三个平台的 session/new、prompt、cancel、resume、permission、MCP 和工具调用均为 `NOT VERIFIED`。

## 7. Harness 子会话（ACP Subagents）

2026-12-26，macOS arm64。EAR 在 `initialize` 中通告 `clientCapabilities.subagents: {}`。协议没有对应的 Agent 能力，只有收到首个 `subagent_update` 才能确认标准子会话支持。下表记录标准协议验证，工具兼容路径见表后。

| Harness                    | 带该能力的 `initialize` | 静态证据                                      | 真实子会话 | 结论                                 |
| -------------------------- | ----------------------- | --------------------------------------------- | ---------- | ------------------------------------ |
| codex-acp `2.18.0`         | PASS                    | 包内代码与 README 声明：v1 客户端按该能力启用 | `NOT_RUN`  | PARTIALLY VERIFIED，预期支持         |
| claude-agent-acp `0.119.2` | PASS                    | 包内代码按该能力启用标准形式                  | `NOT_RUN`  | PARTIALLY VERIFIED，预期支持         |
| Devin `3000.18.13`         | PASS                    | 可执行文件中未发现协议字段                    | `NOT_RUN`  | 未验证；没有支持证据                 |
| OpenCode `1.18.32`         | PASS                    | 可执行文件中未发现协议字段                    | `NOT_RUN`  | 未验证；没有支持证据                 |
| Antigravity `1.6.0`        | PASS                    | 可执行文件中未发现协议字段                    | `NOT_RUN`  | 未验证；没有支持证据                 |
| fixture-agent              | PASS                    | —                                             | VERIFIED   | 仅证明本插件的协议实现，不是厂商认证 |

`NOT_RUN` 的原因：只有模型决定委派时 Harness 才会宣告子会话，需要付费回合，本轮未获授权。“未发现协议字段”只是字符串检索结果，压缩或混淆的代码可能漏检，不能证明不支持。

**工具委派回放（2026-12-26）**。从 DSH Desktop 保存的 `tool.observed` 记录验证以下两种格式：

- Devin（`affogato`）的 `run_subagent:<序号>#<标识>`，参数含 `profile/task/title`，样本状态为等待、执行、失败（用户中断）。
- Antigravity（`Antigravity ACP Server`）的 `call_<数字>`、`Run invoke_subagent`，参数含 `Prompt/Role/TypeName`，样本状态为执行、完成，无独立输出。同一父会话的 MCP 委派未重复投影。

两份记录经脱敏后还原为 [ACP 调用和补丁](../../packages/adapter-acp/test/fixtures/tool-children.json)，通过 [DSH 浏览器测试](../../tests/e2e/harness-subagents.spec.ts) 检查原生目录、只读页面和任务文本。样本来自持久化快照，未捕获原始传输帧，也未重新发起付费模型调用。
