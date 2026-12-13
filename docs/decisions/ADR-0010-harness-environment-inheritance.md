# ADR-0010: Harness 进程环境变量继承策略

## Status

Accepted（2026-12-13 维护者批准；采用修订后的方案 C：默认 `minimal`，旧配置同样按 `minimal` 处理，不保留隐式 `inherit`）

## Date

2026-12-13

## Context

`packages/adapter-acp/src/transport/acp-process.ts` 的 `buildLaunchEnv` 曾以 `{ ...process.env, ...definition.launch.env }` 启动 Harness：外部 Agent 进程继承 **DSH Host 进程的完整环境**，再叠加定义里的 `env`。

- 继承是多数 Harness 正常工作的前提：`PATH`、`HOME`、`USER`、`SHELL`、`LANG`、`TMPDIR`、`XDG_*`，以及 Harness 自身凭据的查找路径（例如读取 `~/.config`、系统钥匙串、`ANTHROPIC_API_KEY`/`OPENAI_API_KEY` 等用户已在登录 Shell 中导出的变量）。
- 风险：Host 环境中只属于 DSH 的秘密（如 `DEEPSEEK_API_KEY`、Desktop/Web 认证令牌、云凭据）同样会传给第三方 Harness 及其派生进程。EAR 的「零工具注入 / 会话级授权」承诺（[ADR-0006](./ADR-0006-zero-injection-session-scoped-tool-authority.md)）不覆盖进程环境这一侧信道。
- Phase B 引入 GUI Runtime 配置后，用户会在界面上新增 Runtime；默认值直接决定新 Runtime 能看到什么。

## Decision

采用方案 **C（安全默认）**，并按维护者要求收紧旧配置处理：

- `AgentLaunchSpec` 增加 `envPolicy?: 'inherit' | 'minimal'` 与 `passEnv?: readonly string[]`。
- **默认 `minimal`**：Harness 进程只得到
  1. 平台系统基础变量（POSIX：`PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`TERM`、`TMPDIR`、`TZ`、`LC_*`、`XDG_*`、`DISPLAY`、`WAYLAND_DISPLAY`；Windows：`PATH`、`PATHEXT`、`SystemRoot`、`ComSpec`、`USERPROFILE`、`APPDATA` 等）；
  2. 该 Runtime 显式声明的 `passEnv`（只按**变量名**从 Host 环境透传）；
  3. 定义里的 `env`（显式值，最后覆盖）。
- **旧配置同样按 `minimal` 处理**：`envPolicy` 缺失时不做隐式 `inherit`；持久化记录解码时补默认值 `minimal`。依赖 Host 环境凭据的旧 Runtime 必须显式改配置（`envPolicy: inherit` 或 `passEnv: [...]`）才能恢复旧行为，迁移写入本 ADR 与用户指南。
- `inherit` 只能显式请求：`envPolicy: 'inherit'` 时完整继承 Host 环境，再叠加 `env`。
- `passEnv` 与 `env` 的**值**始终只存在于 Host，Remote 只返回键名（既有契约不变）。
- 方案 D（拒绝清单）不采用：第三方秘密无法枚举，容易给出虚假的安全保证。

| 方案          | 内容                                               | 兼容性                                    | 安全性 |
| ------------- | -------------------------------------------------- | ----------------------------------------- | ------ |
| A             | 维持完整继承，仅文档明示                           | 无变化                                    | 最弱   |
| B             | 增加策略字段但默认 `inherit`                       | 无变化                                    | 可选强 |
| **C（采纳）** | 默认 `minimal`；旧配置也 `minimal`；`inherit` 显式 | 依赖 Host 环境凭据的旧 Runtime 需显式迁移 | 强     |
| D             | 继承但剔除拒绝清单                                 | 清单不完整                                | 中     |

环境变量的**值**只保存在 Host（不经 Remote 返回浏览器，见 [公共 API](../reference/public-api.md)），这一点与本决策无关、已经成立。

## Alternatives Considered

见上表。方案 D 不建议：拒绝清单无法枚举第三方秘密，容易被误读为安全边界。方案 A/B 保留「新 Runtime 默认拿到 Host 秘密」的路径，与「零工具注入」的安全叙事不一致，因此不采纳。

## Consequences

- `buildLaunchEnv`（`packages/adapter-acp/src/transport/acp-process.ts`）按策略构造环境；`minimal` 是缺省值。单测覆盖「Host 秘密不可见 / `passEnv` 只透传命名变量 / `inherit` 显式生效 / `env` 最后覆盖」。
- 配置面同步：cordis `agents[]`（`envPolicy`、`passEnv`）、GUI 运行时注册表（持久化字段 + 视图 + 设置页控件 + 校验）、Remote 视图（`envPolicy`、`passEnv` 仅名字）。
- 迁移：旧 Runtime 的 `envPolicy` 缺省为 `minimal`；若它原本依赖 Host 环境里的模型凭据，需要显式 `inherit` 或把变量名加入 `passEnv`，否则 Harness 会以「未认证」失败。用户指南与疑难排查给出该说明。
- Harness 自身的凭据管理（登录态文件、系统钥匙串）不受影响：`HOME`、`PATH`、`XDG_*` 仍在 `minimal` 基础变量内（AD-05：凭据属于 Harness）。
- 这关闭了「Host 秘密经进程环境侧信道流入第三方 Harness / 其派生进程」的主要通道；OS 权限、文件系统与网络仍是显式非目标（§4）。

## Related Documents

- [ADR-0006 零注入与会话级工具授权](./ADR-0006-zero-injection-session-scoped-tool-authority.md)
- [安全审计：Harness 进程边界](../development/security-audit.md)
- [用户指南：外部 Agent 的环境变量](../guide/using-external-agents.md)
- [原生会话接入实施计划](../plans/completed/2026-12-13-native-session-integration.md)
