<div align="center">

# 技术参考（Reference）

中文 | [English](./README.en.md)

</div>

## 这里存放什么

稳定的参考资料，例如：

- configuration reference；
- API reference；
- schemas；
- protocols；
- file formats。

## 不应该存放什么

- Proposal 或 Target Design；
- brainstorming 与临时讨论；
- 开发计划；
- 尚未确定的设想。

这里只放已经确定、相对稳定的事实性参考内容。

## 当前状态

- [dsh-plugin-bundle.md](./dsh-plugin-bundle.md) — out-of-tree DSH 插件从包清单、三行 patch、client 图发现、浏览器制品形态到兼容性门禁与构建产物的机制参考。
- [dsh-upstream-seams.md](./dsh-upstream-seams.md) — DSH 上游接缝调查记录（Agent/Session/Controller/持久化/UI 扩展点）；M0 原始调查基线 `0.2.2-rc.5`，2026-12-20 按 `0.3.0-rc.4` 再调查（§9）。
- [dsh-integration-api.md](./dsh-integration-api.md) — 集成 API 事实备忘（2026-12-20 按 `0.3.0-rc.4` 全量重核）：Agent 合同、AgentLoop create/resume 事务、AgentRegistry、Session/持久化、Session Controller、插件存储与冷恢复的精确 API 事实与可行性结论。
- [dsh-client-ui-seams.md](./dsh-client-ui-seams.md) — 客户端 UI 接缝参考（2026-12-20 按 `0.3.0-rc.4` 全量重核）：Web 客户端时间线投影管线、plugin record 流向、ConversationNodeDefinition/chat keyed slot/Session Projection/approval waterfall 等扩展接缝的精确事实、可行性分类与已落地设计。
- [agent-compatibility-matrix.md](./agent-compatibility-matrix.md) — 外部 Agent 运行时的真实 Agent 兼容矩阵（ACP 探测/创建/提示/取消/恢复/关闭逐项验证状态）。
- [public-api.md](./public-api.md) — 公共 API 参考：包 exports、`ctx.externalAgentRuntime` / `ctx.externalAgentDsh` 服务、`externalAgentRuntime` Remote namespace、关键契约类型与错误码全表（手写维护，与源码冲突时以源码为准）。
- [upstream-proposals.md](./upstream-proposals.md) — 已识别 DSH 上游缺口的最小改进提案草案（持久所有权标记、ignorable 事件声明），是否提交由维护者决定。

## 推荐命名

使用小写中划线命名，例如：

```text
<topic>.md
```
