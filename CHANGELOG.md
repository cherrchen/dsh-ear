<div align="center">

# Changelog

中文 | [English](./CHANGELOG.en.md)

</div>

本项目的所有显著变更都将记录在此文件中。

本文档格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，并且本项目遵循 [语义化版本规范](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added

- 外部主 Agent 可以委派 DSH 原生子智能体：启用后，Harness 获得派发、查询和取消三个工具；子智能体使用 DSH 自己的模型与权限，在原生子智能体页面可见、可停止、可继续对话。默认关闭，可按 Harness 对新会话启用，或在会话配置弹窗中对单个会话启用。
- Harness 自己创建并经 ACP Subagents 协议暴露的子会话会出现在原生子智能体面板中，以只读页面显示来源、状态与独立输出，支持嵌套；仅当 Harness 通告可取消时提供停止按钮。没有暴露子会话的 Harness 不受影响。

### Changed

- 虚拟模型在写入时即被拒绝成为部署默认模型，不再先写入后恢复。
- 工具调用、思考、计划和子智能体委派行现在与原生行外观一致：单行折叠、文件路径摘要可点击、子智能体任务带状态徽章和详情卡。
- 停止回合不再有边框通知：部分回复末尾只延续低调的「已停止」标记，未完成的工具行显示为已停止。
- 回合失败或超限只显示一次——沿用原生回合行，不再出现重复的错误行。

### Fixed

- 修复插件重载后，在已有空白会话的工作区点击「新建会话」时报 `domain 'dsh_ear' is closed` 的问题。
- 修复从原生模型切换到外部 Harness 模型时，选择器短暂回跳到默认模型的问题。
- 切换失败时模型只回滚一次，并在输入框上方显示原因；此前只写入日志。
- 在同一空白会话中再次切换到外部模型时，中途改回原生模型后可以继续发送消息。
- 保留 Harness 在会话创建完成前发出的子会话公告和输出，重连时避免重复写入已有历史。

## [0.0.4] - 2026-12-25

### Added

- Runtime Bridge 支持协商会话级 instructions，以 append 模式传给支持的 Harness；恢复时校验版本，只持久化版本标记。
- 新增执行边界与非阻塞 `requestCancel`，通过会话快照和 turn 结束事件区分取消已确认与结果未知；工具在取消期间拒绝新执行。
- 创建会话时可通过 `prepareTools` 在原生连接前发布工具；新增保留的 `manageCache` 接口，当前返回 `UNSUPPORTED`。
- 支持从插件可选依赖解析 Codex 和 Claude ACP 入口，保存稳定的启动定义并在启动时重新解析；新增 `dsh-ear/contracts` 类型导出。

### Changed

- DSH 精确支持矩阵扩展至 `0.3.0-rc.5`，开发基线同步升级。
- 原生模型切换统一通过会话重定向承接未发送草稿，跨 Harness 切换保留源外部会话。

### Fixed

- 修复会话提升和切换期间的竞态与草稿丢失，并在目标创建失败时保留源会话。
- 修复取消、断线及恢复期间的执行状态和工具授权边界，避免将未确认的结束视为已确认。

## [0.0.3] - 2026-12-21

### Changed

- **不兼容变更**：DSH 支持矩阵更新为精确版本 `0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3` 与 `0.3.0-rc.4`，`0.2.2-rc.5` 已移出支持矩阵。仍停留在 DSH 0.2.x 的宿主在升级插件后会被兼容门禁拒绝；需要先将 DSH 升级到 `0.3.0`，或继续使用旧版插件。已持久化的外部会话日志不需要迁移。
- **不兼容变更**：从源码开发所需的最低 Node.js 版本调整为 `^24.22.3 || >=26.13.1`，Cordis 基线为 `~4.2.0`；开发基线 DSH 版本为 `0.3.0-rc.4`。

### Fixed

- 宿主关闭发生在惰性重连窗口、且输入已排队但 turn 尚未开始时，关闭流程不再等待永远不会出现的 `turn.ended` 而卡住；该未启动的 turn 会以 `aborted`（原因 `disposed`）关闭。
- 在 DSH 0.3.0 下，宿主崩溃后恢复会话时，未打开 `step` 的排队输入会重新入队，不再丢失。

## [0.0.2] - 2026-12-19

### Added

- **原生会话接入**：已启用 Harness 的模型以 `<harness>/<model>` 出现在原生模型选择器；在空白原生会话中选择后自动创建并导航到外部会话，原生 composer、排队、停止、历史回放与宿主重启恢复沿用 DSH 会话语义，部署默认模型不会被虚拟标签覆盖。
- **GUI Harness 注册表**：Settings「外部 Harness」支持自动识别已知 Harness（Devin、OpenCode、Antigravity、Gemini CLI、Claude Code、Codex）、添加/编辑/删除/启停、连接检测与高级环境变量设置；GUI 条目持久化在 Host，环境变量值不进入浏览器。
- **模型与推理等级发现**：注册表单可从 Harness 的 ACP `model` / `thought_level` 配置项读取模型目录和推理等级；推理等级出现在原生模型选择器的 Effort 行，同一 Harness 内切换模型或等级会写回 Harness。
- **跨边界模型承接**：在外部会话中选择普通模型或其他 Harness 的模型时，Host 会打开相应的新会话并自动导航；当前外部会话保留在历史中。
- **原生会话界面**：外部会话使用 Harness 徽标、运行状态点、配置入口、composer 模式 chip 与原生风格的思考/计划/工具/命令节点；配置弹窗枚举项使用 DSH 原生 Button + Menu。

### Changed

- **不兼容变更**：Harness 进程环境默认改为 `minimal`：不再隐式继承完整 Host 环境；Harness 只收到系统基础变量、`passEnv` 显式点名变量的值与 `env` 值。依赖隐式 Host 环境的部署需要补充 `passEnv`，或显式设置 `envPolicy: inherit`。
- 「外部 Harness」设置页对齐 DSH 原生设置界面：模型与推理等级只读展示，环境变量策略、透传变量和 `KEY=VALUE` 收入高级设置；列表行保留启用/编辑/删除，页头提供「刷新」「添加」。
- 删除 Harness 不再因已有会话被阻止；删除只移除启动定义与虚拟模型路由。已有会话在当前 Host 运行期间仍可继续，Host 重启后不可恢复，历史仍保留。
- 时间线进一步对齐原生 process row：计划折叠行显示 `计划 · n/m` 并展开为详情卡；命令折叠行保持单行省略，完整命令在终端卡或 IN/OUT 卡中展示；思考摘要在折叠态以省略号截断。

### Removed

- **不兼容变更**：独立的「New external session」GUI 入口已移除；创建外部会话统一走原生「新建聊天」+ 原生模型选择器。`createExternalSession` Remote 保留供兼容与自动化。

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

[Unreleased]: https://github.com/cherrchen/dsh-ear/compare/v0.0.4...HEAD
[0.0.4]: https://github.com/cherrchen/dsh-ear/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/cherrchen/dsh-ear/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/cherrchen/dsh-ear/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/cherrchen/dsh-ear/releases/tag/v0.0.1
