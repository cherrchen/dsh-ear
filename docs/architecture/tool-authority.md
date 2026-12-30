# 工具贡献与授权模型

决策依据见 [ADR-0006](../decisions/ADR-0006-zero-injection-session-scoped-tool-authority.md)；类型真源为 `packages/contracts/src/tools.ts` 与 `packages/core/src/ports/tool-exposure.ts`。本文是 M4 实现与安全测试的规格。

## 1. 三类工具，严格区分（AD-09）

| 类别                                                | 谁执行             | 框架的角色                                                    |
| --------------------------------------------------- | ------------------ | ------------------------------------------------------------- |
| Harness 原生工具（文件、终端、搜索、子代理、PTC……） | 外部 Harness 自己  | 只观察（`tool.observed`，`origin: harness-native`），绝不执行 |
| 贡献工具（其他插件经 Tool Contribution API 提供）   | 贡献插件的 handler | 经 MCP 端点暴露；每次调用经 core 授权后执行                   |
| ACP 宿主能力（`fs/*`、`terminal/*`）                | Host               | 仅当 Agent 定义显式 opt-in 时才向 Harness 声明（默认关闭）    |

本项目从不桥接 DSH `run_code` 或 DSH PTC（AD-04），也不默认注入 DSH 原生工具、其他插件工具或本项目管理工具（AD-05）。

## 2. 生命周期

```text
register ──► attach(session) ──► grant(session) ──► execute（每次重新授权）
   │              │                    │
dispose        detach               revoke / expire / exhaust
   └──── 贡献者 dispose（插件卸载）、会话进入终态（close / failed）统一撤销 ────┘
```

- **register**：同一贡献者下名称唯一（冲突 → `CONFLICT`）；名称须匹配 `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`；schema 在注册时编译（无效 → `INVALID_INPUT`）。每次注册得到新的 `ContributedToolId`（含代次），注销后同名重新注册是新代次，旧代次调用被拒（`stale-tool-generation`）。
- **attach**：只能注入本贡献者的工具；返回诚实的 `ToolExposure`。
- **grant**：只能为已注入的工具授权；可设置 `expiresAt`、`maxCalls`。
- **execute**：见第 3 节。

## 3. 调用时授权（顺序固定，任一失败即拒绝并审计）

1. 端点代次与会话当前端点一致（否则 `stale-tool-generation`）；
2. 会话处于 `idle` / `running`（否则 `session-not-active`）；
3. 暴露名映射到已知工具（否则 `unknown-tool`）；工具未注销（`tool-disposed`）、贡献者未释放（`contributor-disposed`）；
4. 工具已注入该会话（`not-attached`）；
5. 存在有效 grant（`no-grant` / `grant-revoked` / `grant-expired` / `grant-exhausted`）；
6. 参数通过 schema 校验（`invalid-arguments`）；
7. 执行 handler：传入 `AbortSignal`，在超时、取消、撤销、会话关闭、贡献者释放时中止；handler 抛错 → `isError` 结果（`INTERNAL`），超时 → `TIMEOUT`。

拒绝以 MCP `isError: true` 结果返回给 Harness，带稳定的原因码，不泄漏其他会话或贡献者的信息。每次尝试写入 `ToolAuditRecord`，经 `RuntimeServiceOptions.onAudit` 回调输出；回调抛错只记日志，不影响调用结果。

## 4. 暴露（MCP Bridge）

贡献工具可通过 `sessionInstructions` 提供附加说明。只在建立端点且 Harness 支持 `systemPromptAppend` 时，按工具顺序去重并追加到原始会话指令之后。每次连接均从原始指令构造，不回写历史，也不把上次生成的说明当成新的前缀。MCP 服务名由会话 ID 的摘要生成，重连时保持稳定，端点地址、凭据与代次重新生成。MCP 传递当前工具集合，撤销时会移除相应工具，无法承诺 Harness 内部缓存命中。

撤销最后一条工具说明后，重新附着时恢复原始会话指令。如果会话只有工具说明，Runtime 在绑定中记录可选标记 `toolGuidanceSent`，不保存说明正文。首次通过恢复请求追加工具说明时，在发送前持久化标记，避免响应丢失或宿主重启后漏清理。替换空白会话时按新会话重新计算标记。已标记且仍支持追加的会话在没有说明时显式请求清空，未使用过说明的会话继续省略该字段。协议处理见 [ACP 适配器](./acp-adapter.md#4-会话session)。

- 会话没有任何已注入工具时，不向 Harness 传 MCP Server（零注入）。
- 创建/恢复原生会话时，若已注入工具，ACP Adapter 在 `session/new` / `session/resume` / `session/load` 的 `mcpServers` 中附带该会话专属端点：
  - Harness 支持 HTTP MCP → 本地回环 Streamable HTTP 端点，不可猜测路径 + Bearer token；
  - 否则 → stdio 代理进程，经带一次性 token 的本地连接回到 Host。
- 运行中注入：已有端点则更新工具列表并发送 `tools/list_changed`（`refresh-unverified`）；没有端点且 Harness 不支持运行中更新 MCP → `pending`。
- 端点关闭或会话进入终态（`closed` / `failed`）后，端点上的一切调用失败。

### 4.1 实现注记（M4 落地形态）

实现位于 `packages/tool-bridge-mcp`（`createMcpToolExposure`），由组合根以 `toolExposure` 注入 core；类型契约见 `packages/core/src/ports/tool-exposure.ts`。

- **传输选择**：`open()` 在会话通告的 transports 中含 `http` 时优先建 HTTP 端点，否则建 stdio；`sse` 不提供——只通告 `sse` 的会话得到 `unavailable`。实测（`artifacts/real-agents/2026-12-11/tools-*.json`）：Devin、Antigravity、OpenCode 1.18.32 均通告 `mcpCapabilities.http` → HTTP；stdio 路径由 fixture-agent（`FIXTURE_MCP_NO_HTTP=1`）与 `tool-bridge-mcp` 集成测试覆盖。
- **HTTP 端点**：回环（`127.0.0.1`）Streamable HTTP，临时端口，每会话不可猜测路径 `/ear-mcp/<uuid>` + `Authorization: Bearer` token（常量时间比较）；路径错误或 token 错误一律 401/404。代次号烘焙进端点状态，过期代次由 gateway 拒绝（`stale-tool-generation`）。
- **stdio 端点**：本地 TCP socket + 一次性 auth 行（首行 JSON `{earMcpAuth: token}`，随后即 MCP 字节）；Harness 侧是包内 `bin/mcp-stdio-proxy.mjs`（随 tarball 分发、打进插件 bundle），经 `EAR_MCP_ENDPOINT=tcp://…` / `EAR_MCP_TOKEN` 环境变量回连，stdio JSON-RPC 原样中继；环境变量缺失或 scheme 非 `tcp://` 时退出码 2。
- **工具列表**：`setTools` 整体替换并向已连接客户端发 `notifications/tools/list_changed`；`close()` 幂等拆除 server/路由/socket，关闭后一切调用在传输层失败（不再到达 gateway）。
- **调用路径**：每个 `tools/call` 必经 `gateway.invoke`（绝不直接执行 handler）；客户端断开/abort 传播为 handler 的 `AbortSignal`；schema 校验用插件侧 ajv validator（draft-07 与 2020-12）。
- **注入时机（ACP 实测）**：ACP v1 只在 `session/new` / `session/resume` / `session/load` 接受 `mcpServers`，无运行中更新——adapter 通告 `injection: 'session-start'`。会话运行中 attach 的工具要到下一次会话调用才可见（`pending`）；零 attach 时 `mcpServers: []` 或不传（零注入）。

### 4.2 内置贡献者：DSH 原生子 Agent 委派

插件自己是一个贡献者（`dsh-ear.native-subagents`），走同一套注册、注入、授权与调用检查，没有旁路。默认不注入；启用条件见 [ADR-0015](../decisions/ADR-0015-native-subagent-delegation.md)。

## 5. 安全边界

Session 作用域工具授权只约束贡献工具。它**不**约束外部 Harness 自身的文件、终端、网络权限，**不**替代 OS Sandbox，也不能阻止 Harness 调用其自身配置的 MCP Server。

## 6. 必须覆盖的测试（M4，正反向）

默认零注入；注册未授权不可调用；跨会话隔离；插件卸载后撤销；重复注册与名称冲突；过期授权与旧会话调用；撤销后缓存定义调用被拒；并发执行、取消、超时；参数 schema 校验与错误处理。
