<div align="center">

# 故障排查（Troubleshooting）

中文 | [English](./README.en.md)

</div>

## 这里存放什么

已经验证、具有重复价值的问题处理经验，每条记录通常包括：

- Symptoms（症状）；
- Root Cause（根本原因）；
- Diagnostics（诊断方法）；
- Verified Solution（已验证的解决方案）。

## 不应该存放什么

不要把所有一次性报错都记录进来。

只有预期会复发、且排查成本较高的问题才值得记录。

## 当前状态

- [client bundle 不进 web 启动图：bundle patch 只挂子路径行](./client-bundle-not-in-boot-graph.md) — 浏览器半部静默不加载的根因与修复。
- [DSH 版本不在支持矩阵上](./unsupported-dsh-release.md) — `unsupported` / `mixed` / `incomplete` 三种判定、插件行不启动的原因，以及人工提升新版本的流程。
- [host 集成车道重启抖动：跨 boot 存活的进程级 fail-loud 处理器](./host-restart-flake-fail-loud-handlers.md) — Linux CI 上 restart 用例偶发失败的完整因果链与测试支撑层修复。
- [桌面端启用插件失败：ENOENT lstat `profiles/*/node_modules/.pnpm/...`](./desktop-plugin-enable-enoent-pnpm-path.md) — `link:` 安装让 workspace 的 pnpm 虚拟存储路径泄漏进桌面 profile；改用 packed tarball 安装。
- [新建会话失败：`dsh-scope: scope key is already bound to a parent`](./new-session-fails-scope-key-already-bound.md) — blank 外部会话被原生 New Session 当候选复用，preset-free 拒绝以裸 scope 错误逃逸；用 `agent-preset/locked` 转译修复。
- [插件重载后新建会话报错 `domain 'dsh_ear' is closed`](./new-session-closed-domain.md) — 旧的空白会话复用守卫仍在访问已关闭的绑定存储。

## 推荐命名

使用小写中划线命名，例如：

```text
<symptom-or-topic>.md
```
