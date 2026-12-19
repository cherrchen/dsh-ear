<div align="center">

# Changelog

中文 | [English](./CHANGELOG.en.md)

</div>

本文件记录每个**已发布**版本对使用者可见的变更。

- 格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。
- 安装方式、受支持的上游运行时与已知限制见 [README](./README.md)。
- 每个版本的实施证据、编号口径与发布状态见[路线图 §进度总账](./docs/roadmap/README.md#进度总账)；GitHub Release 的正文由 `scripts/release-notes.mjs` 从 commit 历史生成，是本文件之外的完整原始清单。

## [0.0.2] - 2026-12-19

### 不兼容变更

- Harness 进程环境默认改为 `minimal`：不再隐式继承完整 Host 环境；Harness 只收到系统基础变量、`passEnv` 显式点名变量的值与 `env` 值。依赖隐式 Host 环境的部署需要补充 `passEnv`，或显式设置 `envPolicy: inherit`。
- 独立的「New external session」GUI 入口已移除；创建外部会话统一走原生「新建聊天」+ 原生模型选择器。`createExternalSession` Remote 保留供兼容与自动化。

### Added

- **原生会话接入**：已启用 Harness 的模型以 `<harness>/<model>` 出现在原生模型选择器；在空白原生会话中选择后自动创建并导航到外部会话，原生 composer、排队、停止、历史回放与宿主重启恢复沿用 DSH 会话语义，部署默认模型不会被虚拟标签覆盖。
- **GUI Harness 注册表**：Settings「外部 Harness」支持自动识别已知 Harness（Devin、OpenCode、Antigravity、Gemini CLI、Claude Code、Codex）、添加/编辑/删除/启停、连接检测与高级环境变量设置；GUI 条目持久化在 Host，环境变量值不进入浏览器。
- **模型与推理等级发现**：注册表单可从 Harness 的 ACP `model` / `thought_level` 配置项读取模型目录和推理等级；推理等级出现在原生模型选择器的 Effort 行，同一 Harness 内切换模型或等级会写回 Harness。
- **跨边界模型承接**：在外部会话中选择普通模型或其他 Harness 的模型时，Host 会打开相应的新会话并自动导航；当前外部会话保留在历史中。
- **原生会话界面**：外部会话使用 Harness 徽标、运行状态点、配置入口、composer 模式 chip 与原生风格的思考/计划/工具/命令节点；配置弹窗枚举项使用 DSH 原生 Button + Menu。

### Changed

- 「外部 Harness」设置页对齐 DSH 原生设置界面：模型与推理等级只读展示，环境变量策略、透传变量和 `KEY=VALUE` 收入高级设置；列表行保留启用/编辑/删除，页头提供「刷新」「添加」。
- 删除 Harness 不再因已有会话被阻止；删除只移除启动定义与虚拟模型路由。已有会话在当前 Host 运行期间仍可继续，Host 重启后不可恢复，历史仍保留。
- 时间线进一步对齐原生 process row：计划折叠行显示 `计划 · n/m` 并展开为详情卡；命令折叠行保持单行省略，完整命令在终端卡或 IN/OUT 卡中展示；思考摘要在折叠态以省略号截断。

### Fixed

- 传输连接在 create/resume attach 过程中断开时，会话不再被错误发布为 idle；插件会关闭孤立的 Harness 会话并失败关闭，避免向死连接排队输入。
- 模型目录上限提升到 1000，覆盖真实 Devin 报告的 185 个模型值；目录过大与非法模型 id 现在分别报告。
- 编辑环境变量时按名合并，只新增或更新一个变量不再丢失其他已保存变量。
- 插件关闭时等待在途创建/恢复事务并清理默认模型恢复计时器，降低 Host 重启与关闭竞态。
- blank 外部会话存在时点击原生「New Session」不再暴露 `scope key is already bound`；宿主会正确创建新的原生空白会话。
- 会话头部原生模式标签不再显示 `dsh-ear/external` 子路径；外部会话徽标显示 Harness 的显示名。

## [0.0.1] - 2026-12-12

### Added

- **DSH External Agent Runtime（`dsh-ear`）首个版本**：把 Codex、Claude Code、Devin、OpenCode 等外部智能体宿主经 ACP 接入 DeepSeek Harness（DSH）的运行时框架与可发布插件包。
  - **Runtime Core**（`@dsh-ear/core`）：协议无关的会话生命周期、输入调度、取消/恢复与工具授权（`@dsh-ear/contracts` 公共类型、`@dsh-ear/testing` 测试替身）。
  - **Generic ACP Adapter**（`@dsh-ear/adapter-acp`）：ACP v1 传输、会话/配置/权限投影。
  - **DSH Integration Adapter**（`@dsh-ear/adapter-dsh`）：外部会话作为原生 agent 发布、fail-closed `agent/created` veto、未注册 preset 哨兵（插件缺席窗口的第二道防线）、审批桥（映射到原生 ApprovalPanel，仅 allow-once/reject-once）、`externalAgentRuntime` 会话投影。
  - **MCP 工具桥**（`@dsh-ear/tool-bridge-mcp`）：会话级端点——回环 Streamable HTTP + stdio 代理，Bearer 认证。
  - **可发布包 `dsh-ear`**（`packages/plugin`）：兼容性门禁（`externalAgentRuntimeCompat`）、宿主服务行（`ctx.externalAgentRuntime`）、浏览器 client 图锚点（原生 UI 复用：会话节点渲染、徽标/配置弹窗/审批入口）、原生 Remote namespace `externalAgentRuntime`。
  - **工程与验证**：精确版本 allowlist（当前 `0.2.2-rc.5`）、`unsupported`/`mixed`/`incomplete` 判定、升级车道、协议回放与真实 Agent 验证（Devin / OpenCode / Antigravity fixture 级 VERIFIED）、真实 Host 集成车道、Playwright 浏览器 E2E、打包产物冒烟、架构边界门禁与覆盖率基线。
- 仓库由通用脚手架演进而来：发布包名 `dsh-ear`、仓库 `github.com/cherrchen/dsh-ear`、环境变量 `DSH_EAR_COMPAT`；记录命名空间 `plugin:dsh-ear/*`。

### Fixed

- 修复首次安装时未配置外部 Agent 导致插件无法启用的问题。
- 浏览器的 Agent 选择器仅接收展示信息，启动参数、环境变量和运行时选项保留在宿主端。
- 并发恢复同一会话时共用一个 Agent。永久恢复失败会释放空闲等待者，工具发布失败会关闭新建的端点。

[0.0.2]: https://github.com/cherrchen/dsh-ear/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/cherrchen/dsh-ear/releases/tag/v0.0.1
