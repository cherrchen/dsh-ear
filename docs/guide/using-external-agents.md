# 使用外部 Agent

本指南面向**DSH 使用者**：如何注册外部 Harness、用原生入口创建外部会话、理解模型/审批/配置语义、以及已知限制。GUI 中的「外部 Harness」即本仓库内部的 external Runtime 概念（同一个东西的两个名字）。架构与接缝细节见 [DSH 集成](../architecture/dsh-integration.md) 与 [事件投影](../architecture/event-projection.md)；各真实 Agent 的实测能力见 [兼容矩阵](../reference/agent-compatibility-matrix.md)；原生接入决策见 [ADR-0009](../decisions/ADR-0009-native-session-integration.md)。

## 这个插件做什么

插件把外部 Agent Harness（经 ACP 协议启动的进程，如 `devin acp`、`opencode acp`）接入 DSH：外部会话是**正式的 DSH 会话**——出现在原生会话列表、用原生 composer 提交/排队/停止、历史可回放、宿主重启后自动恢复。区别在于：模型调用、推理、工具执行都发生在 Harness 进程内，DSH 只观察并如实呈现，**不虚构**原生模型事件。

## 1. 注册外部 Harness

有两条路径，最终合并成同一份 Harness 目录：

1. **GUI 设置页**（推荐）：Settings →「外部 Harness」→「添加」。表单沿用 DSH 设置页的控件样式：从已安装的已知 Harness 预设中选择（Devin、opencode、Antigravity/agy、Gemini CLI、Claude Code、Codex 的 ACP 入口），预设会自动填好 id、显示名、启动命令与参数，以及该 Harness 的凭据变量（如 Gemini 的 `GEMINI_API_KEY`）；也可以选「自定义命令」手动填写。**模型不再手填**：点「获取模型」从 Harness 的 ACP 配置项读取模型与推理等级（只读展示，保存时一并写入），列表行只保留启用/编辑/删除；环境变量策略、透传变量与 `KEY=VALUE` 收在「高级设置」里。GUI 条目持久化在 Host 的 `$DSH_HOME/storages/` 下，环境变量的**值只保存在 Host**（浏览器只看得到键名，编辑时留空即保留原值；已保存变量按名合并，不会因只改一个变量而丢失其它值）。**删除**只移除该 Harness 的启动定义与虚拟 provider 路由，不会关闭或删除已经生成的会话——它们在本次 Host 运行期间仍可继续，Host 重启后不可再恢复（历史仍可查看）；想保留可恢复性请改用停用（见 [ADR-0012](../decisions/ADR-0012-deleting-harness-not-blocked-by-sessions.md)）。

   自动识别只检查可执行文件是否在 Host 的 `PATH` 上，**不执行** Harness、也不验证登录状态；未识别到的 Harness 用「自定义命令」注册即可。「刷新」会在安装后重新识别并刷新列表。

2. **cordis config `agents[]`**（只读）：适合部署时固定声明。每个条目：

```yaml
- id: dsh-ear-service
  config:
    agents:
      - id: devin # 稳定 id，同时作为虚拟模型 provider id
        displayName: Devin # 可选，默认同 id
        command: devin # 可执行名或绝对路径
        args: [acp] # ACP 入口参数
        env: # 可选：显式追加的变量值（可能含敏感值，永不进日志）
          # envPolicy: minimal   # 默认：只传系统基础变量 + passEnv + env
          # passEnv: [HTTPS_PROXY] # 可选：按变量名透传 Host 环境，值不回浏览器
          SOME_FLAG: '1'
        models: [swe-2, swe-1.6] # 可选：声明虚拟模型（出现在原生模型选择器）
        enabled: true # 可选，默认 true
        # flavor / hostCapabilities / runtimeOptions：可选的 runtime 扩展，见 ADR-0005/AD-05
```

把它写进你的组合 patch（与 `dsh plugin add` 安装的插件行并存），然后 `dsh --profile web --dump-config` 确认 service 行带上了 `config.agents`。已验证的启动命令清单见[兼容矩阵 §1](../reference/agent-compatibility-matrix.md)。

> **环境变量策略（[ADR-0010](../decisions/ADR-0010-harness-environment-inheritance.md)）**：默认 `minimal` —— Harness 只拿到系统基础变量（`PATH`、`HOME`、`USER`、`SHELL`、`LANG`、`TMPDIR`、`XDG_*` 等）、该 Harness 显式 `passEnv` 的变量名、以及 `env` 里写的值；Host 专属秘密（`DEEPSEEK_API_KEY`、`DSH_*`、桌面/Web 令牌）不会传过去。旧配置同样按 `minimal` 处理。若 Harness 需要 Host 环境中的某个变量（如代理或它自己的 API key），把变量**名**加进 `passEnv`；确实需要完整 Host 环境时才显式设 `envPolicy: inherit`。

## 2. 创建外部会话（原生入口）

外部会话不再有独立创建入口，走**原生「新建聊天」+ 原生模型选择器**：

1. 在目标 workspace 点「新建聊天」，得到原生空白会话；
2. 打开原生模型选择器，选择 `<harness>/<model>`（例如 `devin/swe-2`）。模型 ID 中的方括号会原样保留，例如 `claude-code/deepseek-flash[1m]`。实际上下文长度由 Harness 和模型服务决定。这些虚拟模型来自已启用 Harness 的「获取模型」发现结果（GUI 注册表）或 `agents[]` 的显式声明（cordis 配置）；Harness 报告的推理等级（ACP `thought_level`，如 Devin/Antigravity）会出现在同一选择器的 Effort 行，选择后写入 Harness；
3. 选择后 Host 会在**同一工作目录**创建 ExternalAgent 会话，浏览器自动切换过去。切换完成前发送会被拒绝，不会排队或自动重发。请等外部会话打开，核对模型和草稿后再发送。普通文本草稿会随切换带过去，附件或会话内引用留在原会话，此时原会话不会被归档；
4. 部署默认模型**不会**被虚拟模型覆盖；Host 直接跳过虚拟路由的默认值写入。

> 语义边界：只有**空白**原生会话可以这样提升。在已聊过的原生会话里选择虚拟模型会被回退（不切换、不产生外部会话）——这是刻意 fail closed 的「未定义切换」语义（见 [ADR-0009](../decisions/ADR-0009-native-session-integration.md)）。反过来，在外部会话里选择外部模型以外的模型（普通模型或另一个 Harness 的模型）不再报错：Host 会承接一个新会话并导航过去（普通模型 → 同工作区的新原生会话；另一个 Harness → 该 Harness 的新外部会话），当前外部会话保留在历史里；虚拟模型不会成为部署默认模型（见 [ADR-0011](../decisions/ADR-0011-cross-boundary-model-handoff.md)）。

## 3. 对话体验

- **Composer**：原生提交、排队、停止全部可用。停止会把 runtime turn 取消：宿主以 aborted 关闭回合（原生过程行显示 Stopped），部分回复末尾只延续一枚原生低调「已停止」标记，没有边框通知。停止时仍未结算的工具调用行不再转动，命令行摘要变为警示色的「已停止」。Harness 报告的 mode config option 渲染为 composer 左下的模式 chip；外部会话里无意义的原生 permission/plan chips 会在该 chip 存在时隐藏。composer 不再有常驻说明条，只有跨边界承接失败时出现一行错误。
- **时间线节点**（按原生 process row 语言呈现，无 `External` 来源标记或状态胶囊）：
  - `external-message`：Harness 回报的助手/用户文本，像普通助手回复一样只做 Markdown 渲染，与相邻节点保持原生 12px 回复间距；
  - `external-reasoning`：Harness 自报的思考内容，完全按原生 Think 行呈现——14px 图标、折叠定高单行、展开后吸顶行头、流式摘要渐变遮罩，`<signature>` 块按原生规则剔除；
  - `external-tool`：观察到的工具调用行，一律是原生 24px 单行行——标题是本地化动作词（运行命令 / 读取 / 编辑等），图标随种类。摘要：execute 取描述或命令首行；文件类调用若标题恰好只命名那一个路径，摘要显示为可点的相对路径（原生虚线链接样式）；其余保留 Harness 原标题，绝不丢失信息。失败行摘要是输出首行的错误色；非零退出码在摘要旁带原生退出码胶囊；diff 总行数以 +n -m 后缀显示。展开后：execute 为完整终端卡片，diff 合并为一张 DiffBlock（最多 9 行），其余为原生 IN/OUT 卡（输入是美化 JSON，两节各自最多 150px 独立滚动）。位置、terminal 引用、会话引用以浅色小字行列出，图片保留 4px 缩进。DSH 没有执行它；
  - `external-plan`：Harness 发布的计划快照，按原生任务清单行呈现——折叠行是 `{done}/{total} 已完成 · 首个进行中项`（更多进行中项以 `+n` 后缀），展开后是原生详情卡（勾选 / 播放 / 空心方块图标，状态文字在右）；
  - `external-session-message`：智能体之间的消息，按原生上下文注入行呈现——纸飞机图标、「收到任务消息」标题、`发送方 → 接收方` 来源与首行摘要，默认折叠，展开后是紧凑 Markdown 正文盒；执行过程折叠后仍可见；
  - `external-notice`：非 completed 的 turn 结局与 runtime 级失败。宿主关闭回合的原生行已覆盖 error / max-tokens / interrupted 结局（cancelled 见上），插件只在原生行缺席时按原生 turn-error 行几何补画；runtime 失败行标题为「外部 Harness 失败」，与回合错误行信息相同则去重。
- **会话头部徽标**：显示 **Harness 显示名**（来自注册表；解析失败时回退 agent id）、表示运行状态的有色状态点（绿：running/idle；黄：starting/closing；灰：detached/closed；红：failed）与配置齿轮。原生模式标签对未注册的会话 preset 原样展示，因此外部会话只显示插件裸名 `dsh-ear`，对话开始后由该徽标展示实际 Harness 名称。注意：**空白会话期**（首个 turn 开始前）原生会隐藏整个会话头部 chrome，徽标与齿轮暂时不可见。
- **重连与历史**：刷新页面或重启宿主后，会话从侧边栏重开，历史按原生事件窗口回放出**相同的节点序列**；宿主重启后的恢复走 lazy attach——你发消息前不会重新拉起 Harness 进程。

## 4. 权限审批

Harness 发起 `session/request_permission` 时，请求经宿主审批桥进入**原生 ApprovalPanel**（与原生工具审批同一个界面）：

- 「Allow once」→ Harness 收到其提供的 `allow-once` 选项；「Reject」→ `reject-once`。**永远不会**替你选择 `allow-always`/`reject-always`——原生审批结果没有「总是」语义。
- 宿主的审批策略（含自动批准 / `never` 档位）同样治理这些请求；审批服务缺席、请求已过期、或 Harness 没提供对应选项时，请求按 `cancelled` 结算（fail closed，绝不自动允许）。
- 这只约束 Harness **询问**你的权限；它不限制 Harness 自身的文件/终端/网络权限，也不约束其自有工具的权限模型。

## 5. 配置选项与模型（模型 / 模式 / 推理强度）

配置权威属于外部 Runtime：Harness 自己通告的 config options（ACP `configOptions`，如 model / mode / thought_level）按类别分组显示在配置弹窗里。

- **入口**：会话头部徽标的齿轮打开完整配置弹窗（首个 turn 前头部 chrome 被原生隐藏，因此完整弹窗在非空白会话可用）；Harness 的 mode 选项同时直接出现在 composer 的模式 chip 中。
- **生效方式**：chip 或弹窗选择即经 Remote → runtime → ACP `session/set_config_option` 下发；Harness 回报 `config.updated` 后界面自动刷新。弹窗中的枚举选项使用 DSH 原生 `Button` + `Menu` 控件，而不是平台原生 `<select>`。
- **原生模型选择器**：外部会话的 picker 显示当前 `<runtime>/<model>` 与其推理等级。**同一 Runtime 内**换模型/推理等级会映射到 Harness 自己的 `model`/`thought_level` config option（投影随 `config.updated` 刷新）；选择其他 Runtime 的模型或普通模型会承接一个新会话并导航（见 §2 语义边界），不会原地改写当前会话的驱动。外部 Runtime 对其内部模型/模式的权威不被覆盖。
- 普通会话通过虚拟模型选择外部 Harness，实际推理由该 Harness 执行。DSH 子智能体也可使用这条路由，见[子智能体](#7-子智能体)。若 Harness 只用 CLI 参数（而非 config option）控制模型，请把模型值声明为该 Runtime 的虚拟模型，并在启动参数里固定；同 Runtime 换模型将不可用（`UNSUPPORTED`）。

## 6. 工具贡献（可选）

其他 cordis 插件可以向外部会话贡献 MCP 工具（零注入默认；attach+grant 后 Harness 才能看到）。见 [工具贡献指南](./tool-contribution.md)。

## 7. 子智能体

两类子智能体都出现在原生子智能体面板中，但执行者不同：

|          | DSH 原生子智能体                                       | Harness 子会话                  |
| -------- | ------------------------------------------------------ | ------------------------------- |
| 谁执行   | DSH                                                    | 外部 Harness                    |
| 如何产生 | 原生或外部主 Agent 通过 DSH 委派                       | Harness 自己创建，并经 ACP 暴露 |
| 页面     | 可继续对话                                             | 只读，头部显示来源与状态        |
| 停止     | 可以                                                   | 仅当 Harness 通告可取消         |
| 模型权限 | DSH 子智能体默认模型（可选虚拟模型），否则部署默认模型 | Harness 自己决定                |

**选择委派方式**

模型菜单中的「子智能体」一行显示当前模式。进入二级菜单，打开「DSH 子智能体」即可切换到 DSH，关闭则使用外部子智能体。会话齿轮和 Harness 默认设置沿用同一开关，默认关闭。开启后提供启动、查询、取消三个 MCP 工具，要求 Harness 仅通过 DSH 委派。关闭时不注入这些工具或委派提示词。ACP 没有禁用 Harness 内置工具的通用接口，不能保证外部框架遵循指令。支持系统提示词追加的 Harness 会收到委派规则，其他 Harness 通过工具描述读取规则。

DSH 默认子模型可选已注册的外部模型。此时 DSH 仍显示子会话和最终回复，外部 Runtime 在 DSH 为子任务指定的工作目录中处理文本任务，需要人工授权的操作会被拒绝。切换工作目录会重建外部会话，原 Harness 的私有上下文不会转移。

- 对新会话：在 Settings →「外部 Harness」的高级设置中选择「DSH 子智能体」，或在 `agents[]` 中设置 `nativeSubagents: true`；
- 对单个会话：选好外部模型后，在输入框的模型菜单中选择「子智能体」→「DSH 子智能体」，开关只保存选择，发送第一条消息时才连接 MCP。发送前关闭即可取消。会话头部齿轮里也能切换同一设置。
- 已发送过消息的会话须空闲、至少成功完成一轮，且 Harness 支持恢复。启用后，下一条消息会自动重连。

聊天中的 DSH 子智能体工具调用以 DSH 原生折叠行展示（标题：创建子智能体 / 查看子智能体 / 中断智能体），展开回合过程可查看委派、查询或取消记录。摘要显示任务描述或状态；展开后是原生详情卡——每个任务带状态徽章、ID、描述、输出与消息，任务内容放在可折叠分组中。结果回显（`智能体回复`）本身就是助手的回答，默认展开。若工具只确认已受理请求，未返回任务状态，徽章显示「状态未知」。当前进度以子智能体面板为准。

外部主 Agent 需要主动查询结果；子智能体完成不会自动启动新的 Harness 回合。撤销后工具立即失效，已在运行的子智能体不受影响。空白会话或可恢复的会话会在下次提交前更新连接。重连时，插件会向支持追加指令的 Harness 发送更新后的说明，必要时显式清空旧说明。若 Harness 不支持恢复、重连时不再支持追加指令或自行保留旧说明，可新建会话。如果 Harness 在第一条消息前已报告子会话，插件会保留原父会话。此时若 Harness 无法恢复，关闭仍会撤权，重新启用需新建会话。

重连期间点「停止」，当前消息不会发给 Harness，其他排队消息会保留。重连后会恢复最近通过模型选择器或齿轮确认的模型和推理强度。宿主重启后同样会检查配置。若此前可用的配置项消失，或 Harness 返回的值与选择不符，本轮会中止，避免用其他模型发送消息。请检查 Harness 配置，重新选择模型后再发送。如果原会话已不存在，当前回合会显示恢复错误，队列中的消息会取消。请新建会话后再发送。

Harness 自己发起的子任务无需打开「DSH 子智能体」。Devin 和 Antigravity 仅报告委派工具时，原生目录中的只读页面显示任务和工具记录，状态表示工具调用的进度。无法单独停止，也无法查看 Harness 未提供的内部对话。具体支持范围见[兼容矩阵 §7](../reference/agent-compatibility-matrix.md#7-harness-子会话acp-subagents)。

## 8. 已知限制

- **fork 不支持**：对外部会话做原生 fork 会被创建 veto 拒绝（继承前缀携带所有权标记）。
- **steer/inject 取决于 Harness**：runtime 未协商 steering 时 `steer` 报 `UNSUPPORTED`，绝不静默转排队。
- **审批粒度**：只映射 `allow-once`/`reject-once`；Harness 若只给 `*_always` 选项将得到 `cancelled`。
- **能力因 Agent 而异**：resume 策略（`resume`/`load`）、config options、MCP http/stdio 支持都以各 Agent 实测为准——查[兼容矩阵](../reference/agent-compatibility-matrix.md)，未验证组合标 `NOT VERIFIED`。
- **冷取消**：宿主冷会话上的原生 `session.cancel` 返回 `session/not-found`（上游 cancel 不做冷恢复）。
- **插件缺席窗口**：插件未加载时 veto 监听器不存在，原生 resume 理论上可接管外部会话（上游缺口，见 [upstream-proposals](../reference/upstream-proposals.md)）。
- **跨边界切换是“承接”而非原地切换**：外部会话里选普通模型或其他 Harness 的模型会打开新会话，原会话保留历史；虚拟模型永不成为部署默认（写入时即被拒绝）。原生会话 → 外部仍只允许 blank 会话的提升。

## 排障

- **模型选择器里看不到外部 Harness**：Harness 未启用、尚未「获取模型」、provider id 与真实 LLM provider 冲突，或插件未加载。到 Settings「外部 Harness」检查状态并按「编辑 → 获取模型」刷新；`agents[]` 部署方式可 `dsh --profile web --dump-config` 核对 `models`/`reasoning`。
- **选了虚拟模型但会话没有切换**：确认目标是**空白**原生会话（已聊过的会话不会提升，选择会被回退）；查看 Host 日志中的 `promotion … failed` 告警（常见原因：没有 cwd、Runtime 启动失败）。若新建的外部会话立即关闭，检查 `binding record failed` 和 `promotion record failed`。若刚更新了 Desktop 插件，完全退出并重启应用，排除旧模块缓存。若导航中断后原会话仍提示正在切换，可显式选择普通模型恢复原生发送。
- **仅在某个工作区新建失败，提示 `refusing to publish a native agent` 且绑定为 `closed`**。此前切换失败留下的空白外部会话可能被选中复用。安装包含冷复用修复的插件，完全退出并重启 Desktop，在原工作区点击「新建会话」即可重试，无需删除历史记录。
- **会话没有 Harness 徽标**：该会话不是外部会话（原生会话本就不显示）；空白期徽标被原生 chrome 隐藏，发首条消息后出现。
- **权限请求显示 cancelled**：审批策略拒绝、turn 已关闭、或 Harness 未提供 `allow-once`/`reject-once` 选项——查 host 日志中 `approval ask … failed closed` 告警。
- **模型选项改了不生效**：确认改的是同一 Runtime 的模型/推理等级（跨 Harness 的选择会承接新会话）；Harness 未实现该 config option 或未声明/发现该模型时以其回报为准；配置弹窗（header 齿轮）与非 model/effort 选项始终是运行时权威面。
