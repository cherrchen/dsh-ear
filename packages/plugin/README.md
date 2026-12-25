<div align="center">

# dsh-ear

中文 | [English](./README.en.md)

</div>

`dsh-ear` 是 DSH External Agent Runtime Framework 的**可发布组合根包**：它把协议无关的运行时核心（`@dsh-ear/core`）装配进 DeepSeek Harness（DSH），并通过 `cordis.patch.yml` 挂载三行——兼容性门禁、宿主服务、浏览器 client 锚点。

## 这是什么

- **兼容性门禁**：`SUPPORTED_DSH_RELEASES` 精确版本 allowlist（当前 `0.3.0` rc.1–rc.5）。安装的 DSH 发行版不在名单内时，门禁行拒绝启动，所有注入 `externalAgentRuntimeCompat` 的行都不会挂载——插件退化为"未安装"，而不是在未验证的上游形状上运行。
- **宿主服务**提供 `ctx.externalAgentRuntime`。浏览器通过 `/api` 调用 `externalAgentRuntime` 命名空间。
- **浏览器 client**：`lib/client.js` 以闭包工厂形态交给 Web client-module 装载器；裸包名 loader 行是它被发现的唯一途径。

## 支持的 DSH 版本

| DSH 系列 | 受支持的版本                                                         |
| -------- | -------------------------------------------------------------------- |
| `0.3.0`  | `0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.3.0-rc.5` |

`pnpm compat:check` 校验 peer 依赖与 allowlist 一致。

## 仓库布局

构建时内联运行时、适配器和工具桥，测试替身仅供仓库内使用。版本变化见[更新日志](https://github.com/cherrchen/dsh-ear/blob/main/CHANGELOG.md)。
