<div align="center">

# DSH External Agent Runtime (dsh-ear)

中文 | [English](./README.en.md)

</div>

## 项目简介

**DSH External Agent Runtime Framework**（外部智能体运行时框架）：一个六边形、协议无关的运行时，用于把 Codex、Claude Code、Devin、OpenCode 等外部智能体宿主经 ACP 接入 DeepSeek Harness（DSH）。M0–M6 已全部实现并通过真实 Host / 浏览器 E2E / 打包产物验证：Runtime Core（会话生命周期/输入调度/工具授权）、Generic ACP Adapter、DSH Integration Adapter、MCP 工具桥、原生 UI 投影与交付加固。真实 Agent 验证边界见[兼容矩阵](./docs/reference/agent-compatibility-matrix.md)；进度见[路线图总账](./docs/roadmap/README.md)。

- **workspace 拓扑**：`packages/contracts`（纯 TS 公共类型，零运行时依赖）、`packages/core`（领域/应用/端口，仅依赖 contracts）、`packages/testing`（测试替身）为私有包；`packages/adapter-acp`（Generic ACP Adapter）、`packages/adapter-dsh`（DSH Integration Adapter，仅依赖 contracts+core）、`packages/tool-bridge-mcp`（会话级 MCP 端点：回环 HTTP + stdio 代理）为内部包；`packages/plugin`（`dsh-ear`）是唯一可发布包——DSH 组合根；
- **宿主/浏览器分半构建**：tsdown 产出宿主 ESM 与浏览器闭包工厂，tsc 产出两套声明；
- **兼容性代码契约**：精确版本 allowlist（当前 `0.3.0` rc.1–rc.5）、`unsupported` / `mixed` / `incomplete` 判定、升级车道；
- **架构边界门禁**：`pnpm arch:check` 用 TypeScript 编译器 API 校验包间 import 规则与依赖声明；
- **完整验证链**：format、lint、typecheck、arch:check、build、test(+coverage)、组合冒烟、打包门禁、文档检查。

## 环境要求

**作为插件使用者**：下表中的 DSH 版本（精确匹配，不是范围）。`dsh plugin` 负责安装，无需本地 Node 工具链。

| DSH 系列 | 受支持的版本                                                         |
| -------- | -------------------------------------------------------------------- |
| `0.3.0`  | `0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.3.0-rc.5` |

**从源码开发**：Node.js `^24.22.3 || >=26.13.1`，pnpm `11.25.0`（建议经 corepack 启用）；开发 pin 的 DSH 为 `0.3.0-rc.5`。

## 快速开始

```sh
git clone https://github.com/cherrchen/dsh-ear.git
cd dsh-ear
export CI=true
pnpm install
pnpm verify:all
```

`pnpm verify:all` 会依次跑 lint、format:check、typecheck、arch:check、build、test:coverage、coverage:check、组合冒烟、打包门禁、打包冒烟与文档检查。首次运行需要能访问 npm registry。

## 仓库结构

```text
.
├── packages/
│   ├── contracts/    @dsh-ear/contracts — 纯 TS 公共类型，零运行时依赖
│   ├── core/         @dsh-ear/core — 领域/应用/端口，仅依赖 contracts
│   ├── testing/      @dsh-ear/testing — 测试替身
│   ├── adapter-acp/  @dsh-ear/adapter-acp — Generic ACP Adapter（ACP v1 传输/投影/会话）
│   ├── adapter-dsh/  @dsh-ear/adapter-dsh — DSH Integration Adapter（ExternalAgent、创建/恢复事务、fail-closed veto、审批桥、会话投影）
│   ├── tool-bridge-mcp/ @dsh-ear/tool-bridge-mcp — 会话级 MCP 端点（回环 HTTP + stdio 代理，Bearer 认证）
│   └── plugin/       dsh-ear — 唯一可发布包：DSH 组合根
│       ├── src/                  compat 门禁、宿主服务半部、client 图锚点、runtime 组合根
│       ├── test/                 兼容性判定、patch 不变量、client 制品形态、service 组合
│       ├── scripts/              冒烟、兼容性检查、打包门禁
│       └── cordis.patch.yml      组合 patch（compat / service / client 三行）
├── tests/architecture/            架构边界检查器的负向 fixture 与真实仓库正向测试
├── tests/integration/             真实 DSH Host 集成 lane（opt-in：pnpm test:host）
├── tests/e2e/                     浏览器 E2E lane（opt-in：pnpm test:e2e，Playwright + 真实 web profile）
├── tests/protocol-replay/         ACP 协议回放快照（脱敏录制 + 秘密扫描审计）
├── examples/tool-contributor/     第三方插件示例：经 Tool Contribution API 向外部会话贡献工具
├── scripts/                       arch:check、coverage:check、文档检查、版本/升级/发布脚本
└── docs/                          路线图、需求、架构、ADR、计划、开发流程、指南、参考与故障排查
```

内部包经 `workspace:*` 以 TS 源码形式被消费；`packages/plugin` 的 tsdown 把 `@dsh-ear/*` 内联进产物，`@deepseek-ai/*` 与 cordis 保持 external——发布 tarball 不出现 `@dsh-ear/*` 引用（`pack:check` 断言）。

## 安装与验证组合

安装进 DSH 运行时并检查组合：

```sh
dsh plugin --profile web add dsh-ear
dsh --profile web --dump-config | grep -A4 'dsh-ear'
```

预期输出：

```text
# == dsh-ear
- id: dsh-ear-compat
  name: 'dsh-ear/compat'
- id: dsh-ear-service
  name: 'dsh-ear/service'
- id: dsh-ear-client
  name: 'dsh-ear'
```

`dsh-ear-compat` 是启动门禁（提供 `externalAgentRuntimeCompat` 服务），`dsh-ear-service` 是宿主服务半部（它 inject 该服务，门禁不过即不启动），`dsh-ear-client` 挂在裸包名上，是 web 客户端图读取 `dsh.client` 声明的唯一锚点。

装好之后可在 Settings →「外部 Harness」注册或自动识别外部 Harness（也可以在 service 行的 `config.agents` 里由部署固定声明），然后用原生「新建聊天」+ 原生模型选择器选择 `<harness>/<model>` 创建会话——完整步骤、各 Agent 的实测配置示例与验证清单见[安装与配置](./docs/guide/installation.md) 与[使用外部 Agent](./docs/guide/using-external-agents.md)。

> [!TIP]
> `dsh` 不在 PATH 里时（例如用源码仓库跑 DSH），把命令里的 `dsh` 换成 `pnpm dsh`。

## 开发命令

```sh
pnpm compat:check       # allowlist / peers / 开发 pin / 已安装树四者一致
pnpm lint               # oxlint
pnpm format:check       # prettier --check（pnpm format 一键格式化）
pnpm typecheck          # 全部 workspace 包 + tests/ + scripts/
pnpm arch:check         # 包间 import 边界、依赖声明与环检测
pnpm build              # 声明 + tsdown bundle（host ESM + browser client）
pnpm test               # vitest projects：各包 test/ + tests/architecture/ + tests/protocol-replay/
pnpm test:host          # 真实 DSH Host 集成 lane（opt-in；先 pnpm build）
pnpm test:e2e           # 浏览器 E2E lane（opt-in；Playwright + 真实 web profile）
pnpm test:coverage      # 同上并出 coverage/coverage-summary.json
pnpm coverage:check     # 对照 coverage-baseline.json 的非回归门禁
pnpm smoke              # smoke:compose，真实 dsh plugin add + --dump-config
pnpm pack:check         # tarball 成员、exports 目标、patch 引用模块、@dsh-ear 零引用
pnpm smoke:packed       # 对打包产物复跑组合冒烟
pnpm docs:check         # 文档结构检查
pnpm verify:all         # 上面除 compat:check 外的完整链
```

`pnpm test` 必须在 `pnpm build` 之后：`packages/plugin/test/client-bundle.spec.ts` 断言的是**构建产物** `lib/client.js`；`lib/` 不进 Git，干净检出上没有可断言的字节。

## 贡献指南

1. 先读 [`AGENTS.md`](./AGENTS.md)（仓库级规则）与[开发工作流](./docs/development/plugin-development-workflow.md)。
2. 从 `main` 拉分支；提交信息遵循 conventional commits。
3. PR 前本地必须全部通过：`pnpm verify:all`、`pnpm compat:check`、`pnpm docs:check`。
4. 影响行为的变更需同批更新 `docs/` 下对应文档；README 保持中英双语同步；有取舍的工程决策请新增 ADR。
5. 硬约束：**不修改上游仓库（deepseek-harness）任何包**。

## 已知限制

- 插件未加载（卸载或兼容门禁拒绝）时，原生 factory 可 resume external Session——已知上游缺口，提案草案见 [upstream-proposals.md](./docs/reference/upstream-proposals.md)；安全审计与残余风险见 [security-audit.md](./docs/development/security-audit.md)。
- 外部会话的原生模型选择器不再恒拒绝：选择普通模型会承接一个同工作区的新原生会话并导航过去，选择另一个 Harness 的模型会承接该 Harness 的新外部会话；当前外部会话保留在历史里，虚拟模型不会成为部署默认模型。模型与推理等级由 Harness 发现并在原生 picker 内选择，Harness 仍是其内部模型/模式配置的权威。
- 真实 Agent 验证仅覆盖 macOS arm64：Devin / OpenCode 在 ACP 层与 G4 工具调用 VERIFIED，Antigravity 启动/会话 VERIFIED（G4 时模型额度耗尽 BLOCKED）；Codex / Claude Code / ZCode / Kimi / MiniMax / Gemini 未安装未验证，Windows / Linux 全部 `NOT VERIFIED`——逐项状态见[兼容矩阵](./docs/reference/agent-compatibility-matrix.md)。
- 支持矩阵是精确版本 allowlist：宿主版本不在清单上、或核心包混装了不同版本时，被门禁的服务行**不启动**，组合退化为"没装这个插件"（[ADR-0001](./docs/decisions/ADR-0001-dsh-compat-contract.md)）。
- 上游接缝没有 semver 承诺：升级车道只提供候选版本的证据，提升支持矩阵是人工决策。

## 文档

- [版本变更记录（CHANGELOG）](./CHANGELOG.md)
- [路线图与进度总账](./docs/roadmap/README.md)
- [用户指南](./docs/guide/README.md)（[安装与配置](./docs/guide/installation.md) · [使用外部 Agent](./docs/guide/using-external-agents.md) · [工具贡献](./docs/guide/tool-contribution.md) · [插件开发者](./docs/guide/plugin-developer.md)）
- [公共 API 参考](./docs/reference/public-api.md) · [Agent 兼容矩阵](./docs/reference/agent-compatibility-matrix.md) · [安全审计](./docs/development/security-audit.md)
- [产品定义](./docs/requirements/product-definition.md)
- [DSH 插件 bundle 参考](./docs/reference/dsh-plugin-bundle.md)
- [决策记录（ADR）](./docs/decisions/README.md)
- [计划](./docs/plans/README.md)
- [开发工作流](./docs/development/plugin-development-workflow.md)
- [常见问题排查](./docs/troubleshooting/README.md)

Coding Agent 的仓库级规则定义于 [`AGENTS.md`](./AGENTS.md)。

## 许可证

[MIT](./LICENSE)
