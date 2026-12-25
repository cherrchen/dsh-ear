# 安装与配置

本指南面向**要把本插件装进 DSH 并跑起第一个外部会话的使用者**：安装、版本门禁、`agents[]` 配置与安装后验证。装好之后怎么用会话、审批与配置项，见[使用外部 Agent](./using-external-agents.md)；各真实 Agent 的实测能力边界见[兼容矩阵](../reference/agent-compatibility-matrix.md)。

## 1. 前置条件

- **DSH `0.3.0-rc.1` / `0.3.0-rc.2` / `0.3.0-rc.3` / `0.3.0-rc.4` / `0.3.0-rc.5`（精确版本）**：支持矩阵是精确 allowlist，不是范围。宿主版本不在清单上、或若干 `@deepseek-ai/dsh-*` 包混装了不同版本时，插件的宿主行**不会启动**，组合退化为"没装这个插件"（门禁只打一条日志说明，见[故障排查：不支持的 DSH 版本](../troubleshooting/unsupported-dsh-release.md)）。
- **从 0.2.x 迁移**：`0.2.2-rc.5` 已不在支持矩阵（ADR-0013）。仍在 DSH 0.2.x 上的宿主升级插件后会被门禁判为 `unsupported`——要么先把 DSH 升到 `0.3.0` rc 系列，要么留在旧版插件。已持久化的外部会话日志本身不受影响（格式限制 `KNOWN_SESSION_EVENT_TYPES` 与 ignorable 语义在 0.3.0 未变），DSH 升级后插件照常恢复。
- **`web` profile**：客户端 UI（会话列表徽标、配置弹窗、原生审批面板）只在 web 客户端存在；宿主半部在任意 profile 都能跑，但没有浏览器入口时只能走 Remote/`ctx.externalAgentRuntime`。
- **准备要使用的 Harness**：`devin` / `opencode` / `agy` 等需在 Host 的 PATH 上或指定可执行路径。Codex 和 Claude Code 可使用插件的可选适配器（见 §3）。插件不会代你登录或购买额度。

## 2. 安装

```sh
dsh plugin --profile web add <来源>
```

`<来源>` 三种形态（详见[用户指南：各安装来源的差异](./README.md#各安装来源的差异)）：

- **npm 注册表**：`dsh plugin add dsh-ear`——包名即 `dsh-ear`（无 scope），预构建产物即装即用；
- **本地目录 / 打包 tarball**：`dsh plugin add /path/to/packages/plugin` 或 `dsh plugin add ./dsh-ear-<ver>.tgz`——发布形态，产物即装即用；
- **GitHub**：`dsh plugin add github:cherrchen/dsh-ear#vX.Y.Z`——装的是源码，`add` 时由包内 `prepare` 脚本构建，`allowBuilds` 需含本包；
- **从源码 checkout**：`pnpm link:` 链接本地仓库（需先 `pnpm build` 生成 `lib/`）。

安装后验证组合真的进了图：

```sh
dsh --profile web --dump-config | grep -A4 'dsh-ear'
```

预期看到三行（`compat` 门禁 / `service` 宿主半部 / `client` 图锚点），见根 README「安装与验证组合」。**只看到一两行或完全没有**：多半是兼容门禁拒绝（版本不符）或 `dsh plugin add` 装到了别的 profile——按上面 §1 核对。

## 3. 注册 Harness 与配置 agents[]

首次安装后无需配置即可启用插件。省略 `config`、使用 `config: {}` 或设置 `agents: []` 都会得到空的 Agent 列表。要创建外部会话，推荐直接在 Settings →「外部 Harness」注册或自动识别已知 Harness（操作细节见[使用外部 Agent](./using-external-agents.md)）；需要由部署固定声明时，再在 service 行的 cordis config 里声明 `agents[]`。两条路径会合并成同一份 Harness 目录，config 条目在 GUI 中只读。把下面的行合并进你的组合 patch（与 `dsh plugin add` 写入的插件行并存）：

```yaml
- id: dsh-ear-service
  config:
    agents:
      - id: devin
        displayName: Devin
        command: devin
        args: [acp]
```

字段语义（完整 schema 见 [public-api](../reference/public-api.md) 与 `packages/plugin/src/service.ts` 的 `Config`）：

| 字段               | 必填 | 说明                                                                                                       |
| ------------------ | ---- | ---------------------------------------------------------------------------------------------------------- |
| `id`               | 是   | 稳定标识；创建会话、Remote 调用、日志都用它                                                                |
| `displayName`      | 否   | UI 显示名，默认同 `id`                                                                                     |
| `command`          | 是   | 可执行名或绝对路径                                                                                         |
| `args`             | 否   | 启动参数，默认 `[]`                                                                                        |
| `env`              | 否   | 追加到启动环境的变量，最后应用并覆盖同名项；可能含敏感值，永不进日志（AD-05）                              |
| `envPolicy`        | 否   | 环境继承策略，默认 `minimal`：只传系统基础变量 + `passEnv` + `env`；`inherit` 表示显式完整继承 Host 环境   |
| `passEnv`          | 否   | `minimal` 下按名透传的 Host 变量；只写变量名，值不进浏览器/日志                                            |
| `flavor`           | 否   | runtime 扩展标记（如 `codex`/`claude-code`），通用路径不依赖它                                             |
| `hostCapabilities` | 否   | 借用宿主能力的显式 opt-in：`fileSystem`（ACP `fs/*`）、`terminal`（ACP `terminal/*`），默认全 false        |
| `runtimeOptions`   | 否   | JSON 对象，仅由 runtime 解释                                                                               |
| `models`           | 否   | 声明虚拟模型 id；非空且启用时出现在原生模型选择器                                                          |
| `reasoning`        | 否   | 声明 Harness 的推理等级（`efforts`/`defaultEffort`），供原生 Effort 行使用；GUI 条目通常经「获取模型」发现 |
| `enabled`          | 否   | 是否在原生模型选择器中提供该 Runtime，默认 `true`                                                          |

### 已验证的配置示例（macOS arm64，2026-12 实测）

```yaml
agents:
  # Devin — VERIFIED（devin 3000.14.30821；resume 经 session/load）
  - id: devin
    displayName: Devin
    command: devin
    args: [acp]

  # OpenCode — VERIFIED（opencode 1.18.32；默认模型 provider 未认证，
  # 首个会话里用配置弹窗把 model 切到已认证 provider，如 deepseek/deepseek-flash）
  - id: opencode
    displayName: OpenCode
    command: opencode
    args: [acp]

  # Antigravity — 1.5.29 launch/session VERIFIED；账号/地区或新版 executor
  # 不可用时 prompt BLOCKED（见兼容矩阵 §3）
  - id: agy
    displayName: Antigravity
    command: agy
    args: [acp]
```

### 可选适配器与启动顺序

1. 自定义路径优先。指定 `/opt/bin/codex-acp` 等路径时，插件不会根据 Harness id 另选程序；路径无效时也不会自动换用其他程序。
2. 对裸命令 `codex-acp`、`claude-agent-acp`（兼容 `claude-code-acp`），Node Host 优先从**插件自身**解析可选 npm 依赖，以 Host 的 Node 可执行文件启动适配器 JS，后接原参数。不会在启动时运行 `npx`、下载包或经 shell 拼接命令。
3. 找不到可读的适配器入口时回退到 Host PATH，Claude 优先查指定名称，再查另一名称。已启动的适配器若报错，不会悄悄换另一个实现重试。Windows 的 `.cmd` / `.bat` 即使能被发现也未必能直接执行，优先使用原生可执行文件或明确指定 Node 和脚本路径。

自动识别只检查文件，不启动进程。`source` 表示本地适配器 `local` 或 Host `path`，`available` 只表示找到入口，`auth` 为 `unknown`。找不到的预设不会出现在自动识别列表。**发现入口、完成 ACP 握手、已通过认证是不同的事**。获取模型会实际启动 Harness 并创建临时会话，可能访问厂商服务；认证失败时先按厂商说明完成登录，或用 `passEnv` 明确放行所需变量。不要把密钥放进命令或参数。

Desktop 应使用 [packed 安装而非源码链接](../troubleshooting/desktop-plugin-enable-enoent-pnpm-path.md)。在 Electron 下，插件优先用 Desktop 随附的独立 Node.js 启动本地适配器，其次查找 Host PATH 中的 Node.js。两者都不可用时，按上面的规则查找独立 ACP 命令。仅安装原生 `claude` 或 `codex` 命令无法替代 ACP 适配器。GUI 保存的是选中时的命令和参数；升级插件或 Node 后如旧脚本路径失效，请重新选择预设，或手动填写下列裸命令以便重新解析。

### 未验证的候选（只示范入口，不代表认证或模型可用）

```yaml
agents:
  - id: codex
    displayName: Codex
    command: codex-acp

  - id: claude-code
    displayName: Claude Code
    command: claude-agent-acp
```

完整入口清单（含 Pi、ZCode、Oh My Pi、Kimi、MiniMax、Gemini）、社区适配器前提、依赖平台和许可见[兼容矩阵 §1](../reference/agent-compatibility-matrix.md#1-候选-agent-与-acp-入口)。上述示例未声明 `models`，不会直接生成可选虚拟模型。

## 4. 安装后验证

1. `dsh --profile web --dump-config` 确认 service 行带 `config.agents`；
2. 启动 `web` profile，在 workspace 点原生「新建聊天」，原生模型选择器里应出现 `<harness>/<model>` 虚拟模型；
3. 选择该虚拟模型后浏览器自动切到外部会话；发一条短 prompt，时间线上应出现 assistant Markdown 消息，会话头部显示 Harness 显示名、运行状态点与配置齿轮（OK 类 prompt 可能不触发权限请求——权限链路的实机证据见兼容矩阵 §3/§4）；
4. 空白期（首个 turn 前）徽标被原生 chrome 隐藏；Harness mode 选项在 composer 左下的模式 chip 中，完整配置弹窗在首个 turn 后由 header 齿轮打开；
5. 想确认 Harness 进程真的起来了：新建会话时 runtime 即完成 create+attach，`ps` 里应有对应 `command args` 的子进程；只有宿主重启后的**恢复**是 lazy attach——你发消息前不会重新拉起 Harness 进程。

装好即用的完整交互（审批、配置项、重启恢复、历史回放）见[使用外部 Agent](./using-external-agents.md)。排障见[常见问题排查](../troubleshooting/README.md) 与该指南末尾的排障小节。
