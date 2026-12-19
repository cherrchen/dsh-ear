<div align="center">

# 用户指南

中文 | [English](./README.en.md)

</div>

面向使用者的指南：README 只写“怎么做”，这里补上“为什么”与“具体语义”，遇到非默认情形时查阅。

## 目录

- [支持矩阵为什么是精确版本清单](#支持矩阵为什么是精确版本清单)
- [组合里实际发生了什么](#组合里实际发生了什么)
- [各安装来源的差异](#各安装来源的差异)

外部 Agent 指南：

- [安装与配置](./installation.md)：`dsh plugin add` 安装、版本门禁、Harness 注册（GUI 或 `agents[]`）与安装后验证。
- [使用外部 Agent](./using-external-agents.md)：原生入口创建外部会话、模型/推理等级、原生审批、运行时配置项与已知限制。
- [工具贡献指南](./tool-contribution.md)：其他 cordis 插件如何向外部 Agent 会话贡献工具（register → attach → grant，经 MCP 端点调用）。
- [插件开发者指南](./plugin-developer.md)：消费 `ctx.externalAgentRuntime` / `ctx.externalAgentDsh`、Tool Contribution API、生命周期与错误码约定；可运行示例见 [`examples/tool-contributor/`](../../examples/tool-contributor/)。

## 支持矩阵为什么是精确版本清单

本插件的宿主半部与浏览器半部都要在上游**没有 semver 承诺**的接缝上工作：客户端槽位名、Connection 通道、组合行的挂载语义。所以 `peerDependencies` 只列真正跑过全套验证的版本，启动时也会再查一遍：宿主的版本不在清单上，或者若干个 `@deepseek-ai/dsh-*` 混装了不同版本，那么被门禁的服务行**不启动**，组合退化成“没装这个插件”，并打印一条说明。诊断办法见[故障排查](../troubleshooting/unsupported-dsh-release.md)，理由见 [ADR-0001](../decisions/ADR-0001-dsh-compat-contract.md)。

## 组合里实际发生了什么

`cordis.patch.yml` 只做一件事：在上游 bundle 的行列表里插入本插件的三行——兼容性门禁、宿主服务半部、以及挂在裸包名上的 client 图锚点。它**不禁用**任何上游行。三行的职责与“为什么裸包名行不可省”见 [DSH 插件 bundle 参考](../reference/dsh-plugin-bundle.md) 与[故障排查](../troubleshooting/client-bundle-not-in-boot-graph.md)。

## 各安装来源的差异

- **npm / tarball**：预构建产物，即装即用。
- **GitHub**：装的是源码，`add` 时由包内 `prepare` 脚本自动构建（直接打包 `src/`，不做类型检查），`allowBuilds` 需含本包；不带 ref 会跟随 `main` 分支的最新提交，写 `#vX.Y.Z` 这样的版本 ref 锁住内容。
- **从源码安装**：pnpm `link:` 链接本地 checkout，依赖在本仓库已装好，无需 `allowBuilds`；需要先 `pnpm build` 生成 `lib/`（未纳入 Git）。

用源码仓库跑 DSH 时 `dsh` 不在 PATH 里，把命令里的 `dsh` 换成 `pnpm dsh`。
