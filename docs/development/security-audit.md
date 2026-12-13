# 安全审计（M6）

本文是 M6 交付（gate G6）的安全审计记录：威胁模型、信任边界、显式非目标、强制回归门禁到测试的映射，以及已知发现与残留风险。相关设计文档：[工具贡献与授权模型](../architecture/tool-authority.md)、[事件投影](../architecture/event-projection.md)、[DSH Integration](../architecture/dsh-integration.md)；上游接缝事实见 [dsh-upstream-seams.md](../reference/dsh-upstream-seams.md)。

## 1. 范围与方法

- 审计对象：`packages/contracts`、`packages/core`、`packages/adapter-acp`、`packages/adapter-dsh`、`packages/tool-bridge-mcp`、`packages/plugin` 及其测试、脚本与打包产物。
- 方法：静态走查 + 既有正反向安全测试清单核对 + 真实 Host / Browser E2E 证据索引。本文每条边界陈述都给出代码位置；每条门禁给出执行它的测试文件。
- 不审计：上游 DSH 自身实现、第三方 Harness 的内部安全性、用户本机环境配置（见 §4 非目标）。

## 2. 威胁模型

### 2.1 资产

| 资产                                     | 位置                                          | 影响面                   |
| ---------------------------------------- | --------------------------------------------- | ------------------------ |
| 用户凭据（模型 API key、Harness 登录态） | Host 环境变量、Harness 自身配置、`launch.env` | 账户被盗用、费用损失     |
| 贡献工具 handler 的副作用                | 贡献插件代码                                  | 以插件权限执行任意操作   |
| Session 日志与绑定存储                   | `$DSH_HOME` 持久化                            | 会话内容泄漏、身份错乱   |
| Host 可用性                              | DSH 进程                                      | 崩溃、资源耗尽、端点残留 |

### 2.2 对手假设

1. **外部 Harness 进程是半可信的**。它是被用户显式配置并启动的 Agent，拥有与用户相同的 OS 权限；但它可能被提示注入、幻觉或被攻陷，尝试：调用超出授权的贡献工具、探测/伪造 MCP 端点、把敏感内容写进会话事件。
2. **本机其他进程**可能尝试连接回环端点（端口可扫，路径与 token 不可猜）。
3. **贡献插件是可信代码**（与任何 DSH 插件同级），但其 handler 可能有 bug 或被恶意贡献；框架必须保证它只能在授权会话、授权次数、授权时效内被调用。
4. **网络对手**：所有框架自有端点只绑 `127.0.0.1`，不监听外部接口；ACP 走 stdio，无网络监听。

### 2.3 框架的安全职责（不变量）

- **零默认注入**：没有任何已授权贡献工具时，不向 Harness 声明任何 MCP Server（AD-05）。
- **会话作用域授权**：贡献工具只能 attach/grant 到指定 Runtime Session；每次调用重新走 7 步授权（AD-07）。
- **只观察、不执行**：Harness 自身工具的调用只记录为 `tool.observed`（`origin: harness-native`），框架绝不代为执行，也绝不伪造原生 `tool/call` 事件让 DSH 重复执行（AD-09）。
- **不接管原生身份**：ExternalAgent 不占用 `agents.setFactory` 单槽位；External Session 的原生恢复被两层 fail-closed 拦截——`agent/created` veto（插件在场）+ 未注册 preset 哨兵（`EXTERNAL_SESSION_AGENT_PRESET`，插件缺席时经 `presets.resolve` → `agent-preset/not-found` 失败关闭；AD-01/AD-02）。
- **诚实降级**：不支持的能力返回 `UNSUPPORTED`/稳定错误码，绝不静默降级或伪装支持（REQ-RT-03）。
- **凭据不落日志**：启动环境、token、会话密钥不进入日志、插件记录、Transcript、错误消息。

## 3. 信任边界逐条

### 3.1 Harness 进程边界

- 启动方式：`spawnAcpProcess`（`packages/adapter-acp/src/transport/acp-process.ts:75-87`）以 `detached` 进程组 spawn，POSIX 下 `close()` 对整个进程组 SIGTERM→SIGKILL（Windows `taskkill /T` 已实现未验证）。
- 环境：`buildLaunchEnv`（同文件）按 `launch.envPolicy` 构造（[ADR-0010](../decisions/ADR-0010-harness-environment-inheritance.md)）：
  - `minimal`（**默认**，含旧配置）：只传平台系统基础变量（`PATH`/`HOME`/`USER`/`SHELL`/`LANG`/`TMPDIR`/`XDG_*`/POSIX locale 等；Windows 为 `SystemRoot`/`ComSpec`/`USERPROFILE` 等）+ 定义显式声明的 `passEnv` 名称 + `launch.env`。Host 专属秘密（`DEEPSEEK_*`、`DSH_*`、桌面/Web 令牌、云凭据）**不进入** Harness 进程。
  - `inherit`（必须显式）：完整继承 Host 环境再叠加 `launch.env`。
  - 依赖 Host 环境凭据的 Harness 把变量名加入 `passEnv` 即可，值仍只从 Host 读取；Harness 自身的登录态文件（`HOME`）、钥匙串（系统 API）不受影响。
- 会话 cwd 经 ACP `session/new` 传递；进程自身 cwd 默认用户 home（`resolveProcessCwd`，可用 `runtimeOptions.processCwd` 覆盖）。
- **边界含义**：插件无法约束 Harness 进程的 OS 权限、文件系统、网络。这是显式非目标（§4）。插件能控制的只是：不启动（无定义）、启动后不额外授权工具、观察其协议事件、在关闭时终止其进程树。
- Remote `listAgents` 仅投影选择器元数据，排除整个 `launch`、`runtimeOptions` 等宿主配置。字段白名单由 `packages/adapter-dsh/test/unit/remote.spec.ts` 和真实 Host 的 `dsh-host-api.spec.ts` 验证。
- `launch.env` 来自用户自己的 Agent 定义（DSH profile 配置），与原生插件配置同级信任；其值不写入日志、插件记录或 Transcript（§3.5）。

### 3.2 MCP 端点边界（贡献工具暴露面）

实现：`packages/tool-bridge-mcp`（`createMcpToolExposure`）。

- **HTTP 端点**（Harness 通告 `mcpCapabilities.http` 时）：`127.0.0.1` 回环 Streamable HTTP、临时端口、每会话不可猜测路径 `/ear-mcp/<uuid>` + `Authorization: Bearer` token，常量时间比较；路径错或 token 错一律 401/404，不泄漏端点是否存在（`tool-authority.md` §4.1；`src/http-endpoint.ts`、`src/auth.ts`）。
- **stdio 端点**（否则）：本地 TCP socket + 一次性 auth 行（首行 JSON `{earMcpAuth: token}`，随后即 MCP 字节）；10 秒 pre-auth 超时销毁从不发 auth 行的 socket（`PRE_AUTH_TIMEOUT_MS`，`src/stdio-endpoint.ts`）。Harness 侧为包内 `bin/mcp-stdio-proxy.mjs`（随 tarball 分发、打进插件 bundle），经 `EAR_MCP_ENDPOINT=tcp://…` / `EAR_MCP_TOKEN` 回连；env 缺失或 scheme 非 `tcp://` 退出码 2。
- **代次号**：端点代次烘焙进端点状态；过期代次在 gateway 被拒（`stale-tool-generation`），端点关闭/会话终态后一切调用在传输层失败。
- **残余暴露**：回环 + 不可猜测路径 + Bearer token 使远程与本机随机进程攻击面极小；本机同用户进程理论上可读 Harness 进程环境拿到 token——与 Harness 自身凭据同级，属 §4 非目标。

### 3.3 工具调用授权边界

每次 `tools/call` 必经 `gateway.invoke`，按固定顺序（`tool-authority.md` §3）：

1. 端点代次与会话当前端点一致 → 否则 `stale-tool-generation`；
2. 会话 `idle`/`running` → 否则 `session-not-active`；
3. 工具名映射已知、未注销、贡献者未释放 → 否则 `unknown-tool`/`tool-disposed`/`contributor-disposed`；
4. 已注入该会话 → 否则 `not-attached`；
5. 有效 grant（未撤销/未过期/未耗尽）→ 否则 `no-grant`/`grant-revoked`/`grant-expired`/`grant-exhausted`；
6. 参数过 ajv schema（draft-07 与 2020-12）→ 否则 `invalid-arguments`；
7. handler 带 `AbortSignal` 执行；超时/取消/撤销/会话关闭/贡献者释放时中止。

拒绝以 MCP `isError` + 稳定原因码返回，不泄漏其他会话/贡献者信息；每次尝试写 `ToolAuditRecord`（`RuntimeServiceOptions.onAudit`）。grant 支持 `expiresAt`/`maxCalls`；detach、会话终态、贡献者 dispose 统一撤销。

### 3.4 审批桥接边界（权限请求）

`packages/adapter-dsh/src/agent/approvals.ts`：Harness 的 ACP `session/request_permission` → `permission.requested` 事件 → `ctx.approval.request({agent, toolName, reason, signal})` → 原生 ApprovalPanel → 决策映射回 ACP option：

- `allowed-once` → 仅选择 Harness 实际提供的 `allow-once` option；**绝不**选择 `allow-always`/`reject-always`（原生决策无"总是"语义）；
- `rejected` → `reject-once`；
- 所需 kind 未提供、审批服务缺席、无 open turn、被 abort → 一律 `cancelled`（fail closed，绝不自动允许）；
- turn 结束/会话失败关闭/dispose 时 abort 未决 ask；Harness 侧抢先 `permission.resolved` 时撤回 ask 并抑制迟到应答。

**语义声明**：路由到客户端的 Harness 权限请求受 Host 的 DSH 审批策略（含 auto-approve/never）治理；该治理**不约束** Harness 不经 ACP 权限请求、在自己进程内执行的原生工具权限——那部分属于 §4 非目标。`dsh-user-approval` 以 optional peer 挂载；非 web profile 无该服务时桥接 fail closed 为 `cancelled`。

### 3.5 凭据与日志边界

- ACP Transcript 钩子只捕获 JSON-RPC 消息本体；`launch.env`、进程环境不进 Transcript。
- `scripts/capture-acp-transcript.mjs` 落盘前强制脱敏：丢弃 `env`/`_meta` 键与一切匹配 `token|secret|passw|api-key|authoriz|credential|session-key|cookie` 的成员名，替换 token 形态值与 home/cwd/tmp 路径，并做 self-check（不过则拒绝写盘）。
- `tests/protocol-replay/transcript-sanitizer.spec.ts` 对**全部已入库** Transcript 与 `.events.json` 快照做第二道审计：token 形态、敏感成员名、真实用户家目录路径（POSIX 与 Windows 用户目录形态）、邮箱地址，任一命中即失败；`artifacts/` 已 gitignore 不在范围。
- 插件记录（`plugin:dsh-ear/*`）携带 `RuntimeEvent` 原文，其中 `tool.observed`/`message.delta` 等内容可能包含 Harness 读到的文件片段——与原生会话日志持久化对话内容同级敏感，属预期；记录为非权威提示，绑定真源是插件自己的 binding store。
- Remote API（`externalAgentRuntime` 命名空间）经 `/api` wire 暴露会话级操作（create/list/getBinding/config/close/respondToPermission），信任级别与原生 session controller API 相同；无跨会话提权路径（每个操作都以 sessionId/binding 解析作用域）。

### 3.6 持久化与并发边界

- Binding Store：乐观并发（revision），冲突返回稳定错误，不静默丢失（REQ-RT-02）；真实 Host 下经压力测试验证并发 create/close/prompt/cancel 不丢 revision。
- Session 持久化：DSH `SessionWriteLease`（POSIX `flock`/Win32 信号量）保证单写者；插件在 resume 事务中追加 `interruptedTurnClosers` 关闭崩溃残留的 turn。
- 会话日记里的插件记录为 `ignorable`，不参与权威状态；Host 重启后 binding 存储驱动冷恢复，ExternalAgent 懒重挂。

### 3.7 供应链与版本边界

- `@deepseek-ai/dsh*` 全部 exact peer pin，`SUPPORTED_DSH_RELEASES` allowlist 与 peers/devPin/已安装树一致性由 `pnpm compat:check` 强制；compat 门禁按**结构探测**（导出是否存在、返回是否 thenable）而非版本字符串。
- 第三方依赖 exact pin 且发布 >7 天（ADR-0008）；`pnpm pack:check` 校验 tarball 成员、exports 目标、patch 引用模块、零 `@dsh-ear` 引用残留；`pnpm smoke:packed` 在打包产物上重放组合冒烟。
- 上游耦合政策（ADR-0002）：只经包入口导入，禁 `pkg/src/*` 深导入；`pnpm arch:check` 强制包边界。

## 4. 显式非目标

以下不在本框架安全承诺内，属已知限制而非缺陷：

1. **无 OS 沙箱**：Harness 进程以用户权限运行，可读写用户可及的全部文件、发起任意网络连接；环境变量已按 [ADR-0010](../decisions/ADR-0010-harness-environment-inheritance.md) 收敛（默认 `minimal`，仅系统基础变量+显式 `passEnv`+定义 `env`；`inherit` 必须显式），但 Harness 仍可读用户文件、访问系统钥匙串等 OS 凭据。
2. **不控制 Harness 原生工具**：Harness 自己的文件/终端/搜索/子代理权限由 Harness 与用户配置决定；框架只观察其 ACP 事件。
3. **不代理 Harness 自有 MCP Server**：Harness 配置文件里直接声明的 MCP Server 不经过本框架的授权链（只有经 `mcpServers` 注入的会话端点受 §3.2/§3.3 约束）。
4. **不防恶意 Agent 定义**：`agents[]` 配置是用户信任域；恶意定义可启动任意命令（与原生 DSH 插件配置同级）。
5. **不承诺 Harness 内部行为**：模型输出、工具选择、权限请求内容由 Harness 决定；框架保证映射诚实、不伪造。
6. **Windows/Linux 未验证**：进程树终止、stdio 代理、持久化租约在 POSIX 上验证；Windows `taskkill` 路径已实现未实测（兼容矩阵明示）。

## 5. 强制回归门禁 → 测试映射

`docs/development/verification-strategy.md` §5 的 13 条强制门禁，逐条对应执行证据：

| #   | 门禁（原文）                                     | 执行测试 / 机制                                                                                                                                                                                                                                                                                            |
| --- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | External Agent 进入 DSH Native Agent Loop 或 PTC | `agent/created` veto（fail-closed，`dsh-upstream-seams.md` §8.2 VERIFIED）+ `packages/adapter-dsh` 生命周期单测 + `tests/integration/dsh-host-native-regression.spec.ts`（`agents.setFactory` 调用计数 = 0、原生会话面不变）+ `pnpm arch:check`（无 PTC/`run_code` 依赖，ADR-0006）                        |
| 2   | 默认注入任何 DSH 工具                            | `tests/security/tool-authority.spec.ts` 零注入用例 + `tests/security/tool-authority-mcp.spec.ts` + `tests/integration/dsh-host-tools.spec.ts` 零注入行 + 已入库 Transcript 显示 `mcpServers: []`（`tests/protocol-replay/fixtures/*.jsonl`）                                                               |
| 3   | 未授权工具执行                                   | `tool-authority.spec.ts`（unattached/ungranted/unknown-tool/not-attached/stale-generation/schema 错误）+ `tool-authority-mcp.spec.ts`（真实 MCP bridge 全链路）                                                                                                                                            |
| 4   | 跨会话越权                                       | `tool-authority.spec.ts` 跨会话隔离用例 + `tool-authority-mcp.spec.ts` 跨会话拒绝                                                                                                                                                                                                                          |
| 5   | 撤销后仍可执行                                   | `tool-authority.spec.ts` revoke + `tool-authority-mcp.spec.ts` 撤销后缓存定义调用被拒 + `dsh-host-tools.spec.ts` 撤销拒绝 + 贡献者 dispose 统一撤销                                                                                                                                                        |
| 6   | External Session 被恢复为 Native Agent           | adapter-dsh veto 单测 + preset 哨兵/scope 封锁单测 + `tests/integration/dsh-host.spec.ts` resume-veto 路径 + `tests/integration/dsh-host-plugin-absent.spec.ts`（plugin remove + 重启后原生 prompt fail-closed `agent-preset/not-found`，无原生 agent、无原生 turn）                                       |
| 7   | 外部工具被 DSH 重复执行                          | 投影只产 `tool.observed`（`origin: harness-native`），从不写原生 `tool/call`；`dsh-host-tools.spec.ts` 断言 handler 恰好执行一次；adapter-dsh 投影单测断言无伪造工具事件                                                                                                                                   |
| 8   | 虚构模型调用/推理步骤/工具执行记录               | 插件记录仅由真实 `RuntimeEvent` 驱动（`plugin-records.ts`）；客户端节点标注 "executed by \<harness\>"；`docs/architecture/event-projection.md` §4 记录→节点映射；replay 快照锁定事件序列                                                                                                                   |
| 9   | 把不支持的能力伪装为支持                         | core `UNSUPPORTED` 合同测试（`packages/core` specs）+ `model.select()` 拒绝（adapter-dsh `agent/model.ts` + host spec 原生模型选择被拒）+ Remote 错误码映射单测                                                                                                                                            |
| 10  | 未经授权修改外部 Agent 全局配置                  | 配置权威在外部 Runtime：`setConfigOption` 走 session 作用域 ACP `session/set_config_option`；`launch.env`/Agent 定义运行时不可变；凭据不落日志（§3.5 sanitizer + capture self-check）                                                                                                                      |
| 11  | Native Agent 行为非预期回归                      | `tests/integration/dsh-host-native-regression.spec.ts`：插件宿主与无插件宿主跑同一组原生会话断言（create/list/state/queue/prompt 全链路），结果一致；`setFactory` 计数 = 0                                                                                                                                 |
| 12  | 未记录的私有协议或实现依赖                       | `pnpm compat:check` + `pnpm arch:check` + ADR-0002 政策 + 接缝记录（`dsh-upstream-seams.md`、`dsh-client-ui-seams.md`）；Devin 私有 `_cognition.ai/*` 通知在 Transcript 中被观察但**未被依赖**（`packages/` 零引用，grep 可证）                                                                            |
| 13  | 进程、会话、MCP Server 或授权资源泄漏            | `tests/integration/dsh-host-stress.spec.ts`（并发 create/prompt/cancel/close + 进程句柄与 binding revision accounting）+ `dsh-host-crash.spec.ts`（SIGKILL→respawn）+ `dsh-host-lifecycle.spec.ts`（disable/unload/restart）+ tool-bridge-mcp close/dispose/pre-auth-timeout 单测 + adapter-acp 清理 specs |

## 6. 发现与残留风险

### 6.1 已修复的实现缺陷（本里程碑内）

- `tool-authority.ts` contributor() 投毒 facade（M4 修复，回归由 `tool-authority*.spec.ts` 覆盖）。
- `external-agent.ts` `awaitRuntimeTurnEnd` 在 dispose 期间的 steer 竞态（M5 修复）。
- `closeSession` 对冷 binding 静默返回导致 binding 卡 `active`（M5 Part A 修复，adapter-dsh 单测覆盖）。
- stdio 端点无 pre-auth 超时（M5 Part A 修复：`PRE_AUTH_TIMEOUT_MS = 10s` + 注入式超时测试）。

### 6.2 残留风险（接受并记录）

| 风险                                                                      | 等级  | 说明与缓解                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| agy（Antigravity）模型配额耗尽                                            | 中    | G4 工具调用与 G5 UI E2E 对 agy 标 `BLOCKED`/`NOT VERIFIED`；配额恢复后经 `scripts/validate-agent-tools.mjs` 与 host lane 自跳过逻辑复测；mcpServers 注入链路本身已验证                                                                                                                                                                                                                                                  |
| 原生模型选择器对 External Session 可见但必失败                            | 低    | 无公开 seam 按会话隐藏；选中后 `model.select()` → `UNSUPPORTED` → `session/model-unavailable`，不覆盖外部配置权威；UI 内已有指引（`using-external-agents.md`）                                                                                                                                                                                                                                                          |
| 启动时急切重挂全部 active binding                                         | 低    | 每个 binding 一次持久化写句柄 + 日志读取；attach 仍懒；会话量大时启动线性增长（`dsh-integration.md` §8 明示）                                                                                                                                                                                                                                                                                                           |
| plugin-absent 残余路径（`dsh plugin remove` 后、重启前）                  | 中→低 | preset 哨兵已覆盖 `resolve()` 系冷恢复（prompt/follow/selectModel/rename/updateQueue/fork-via-controller 均 `agent-preset/not-found` 失败关闭，host spec 实测）；残余：`session/create` claim/blank-reuse（UI 新建会话点击可命中 blank external session；cwd-only 刻意调用不要求 workspace 成员）、fork/subagent 直调路径、无 `agent-preset-registry` 的 profile（acp/sdk/default）。根治待上游提案 1（持久所有权标记） |
| Devin 私有 `_cognition.ai/*` 方法                                         | 低    | 仅出现在 Transcript（观察），适配器零依赖；上游变更只影响可观测性不影响正确性                                                                                                                                                                                                                                                                                                                                           |
| 本机同用户进程读 Harness 环境拿 MCP token                                 | 低    | 与 Harness 自身凭据同级暴露；端点仅回环+不可猜测路径+Bearer（§3.2）                                                                                                                                                                                                                                                                                                                                                     |
| 真实 Agent 的 UI E2E（devin/opencode/agy 浏览器级）                       | 低    | 渲染路径 agent 无关（fixture E2E 7/7 覆盖全部节点类型）；ACP 层各 Agent 已单独验证；矩阵如实标 `NOT VERIFIED`                                                                                                                                                                                                                                                                                                           |
| Windows `taskkill /T` 进程树终止                                          | 低    | 已实现未实测；POSIX 路径充分验证；矩阵 OS 列明示                                                                                                                                                                                                                                                                                                                                                                        |
| `appendPluginRecord` 的上游策略约束（README 限 `packages/experimental/`） | 低    | 运行时不强制；本项目为唯一调用方且集中于 `plugin-records.ts`；格式迁移仅 best-effort 保留——已记录于 ADR-0007                                                                                                                                                                                                                                                                                                            |

### 6.3 复测入口

- 安全单测：`pnpm vitest run tests/security`
- Transcript 审计：`pnpm vitest run tests/protocol-replay`（含 sanitizer 自检）
- 真实 Host 全链路：`pnpm test:host`（lifecycle / crash / stress / tools / native-regression / plugin-absent）
- 浏览器 E2E：`pnpm test:e2e`
- 打包产物：`pnpm pack:check && pnpm smoke:packed`
