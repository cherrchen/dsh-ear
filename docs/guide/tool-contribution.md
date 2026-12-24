# 工具贡献指南

本指南面向**另一个 cordis 插件的作者**：如何把自己的工具贡献给外部 Agent（ACP Harness）会话。模型与边界规格见 [工具贡献与授权模型](../architecture/tool-authority.md)；类型真源是 `packages/contracts/src/tools.ts` 的 `ToolContributionApi`。

## 这个 API 做什么

外部 Agent 会话默认**不携带任何工具**（零注入）。你的插件可以注册工具、把它注入指定会话、并授权该会话执行它；Harness 通过会话专属的 MCP 端点看到并调用这些工具。每一次 `tools/call` 都重新经过 core 的授权判定（代次、会话状态、attach、grant 有效期/次数、参数 schema），通过后才执行你的 handler。

四个动作互不隐含：

1. **register** —— 声明工具名、描述、JSON Schema 与 handler；
2. **attach** —— 把已注册的工具注入某个会话（不授权）；
3. **grant** —— 授权某会话执行该工具（可设 `expiresAt`、`maxCalls`）；
4. **execute** —— 由 Harness 经 MCP 发起，core 每次调用时重新校验。

`revoke`（撤销单个 grant）、`detach`（移出会话）、`dispose`（注销工具 / 释放整个贡献者）随时可以让后续调用失败——即使 Harness 还缓存着旧的工具定义。

## 接入方式

你的插件是一个普通 cordis 插件。patch 行声明对 `externalAgentRuntime` 服务的依赖（该服务由本插件提供，宿主缺失时你的行同样不会启动）：

```yaml
- insert:
    - id: my-tool-contributor
      name: my-tool-contributor
      inject:
        - externalAgentRuntime
```

`apply` 里取服务并注册工具：

```js
export const name = 'my-tool-contributor'

export function apply(ctx) {
  const contributor = ctx.externalAgentRuntime.tools.contributor('my.tools')

  const registration = contributor.register(
    {
      name: 'lookup', // ^[a-zA-Z][a-zA-Z0-9_-]{0,63}$，贡献者内唯一
      description: 'Look up a record by id',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string' } },
        additionalProperties: false,
      },
    },
    async (args, exec) => {
      // args 已通过 schema 校验；exec.signal 在超时/取消/撤销/会话关闭时中止
      const record = await lookup(args.id, { signal: exec.signal })
      return { content: [{ type: 'text', text: JSON.stringify(record) }] }
    },
  )

  // 之后：对选中的会话 attach + grant（见下文「会话从哪来」）
  // contributor.attach(sessionId, registration.toolId)
  // contributor.grant(sessionId, registration.toolId, { expiresAt, maxCalls })

  // 卸载语义：dispose 撤销该贡献者的全部 grant、detach 全部注入、
  // 注销全部注册——之后任何调用都被拒。
  ctx.effect(
    async () => async () => {
      await contributor.dispose()
    },
    'my-tool-contributor dispose',
  )
}
```

参考实现：`tests/fixtures/tool-contributor-plugin/`（注册 `echo`/`add`，G4 真机 lane 的实际使用者）。

## 暴露名

Harness 看到的工具名是 `<贡献者id净化>__<工具名>`：贡献者 id 中的非 `[a-zA-Z0-9_-]` 字符替换为 `_`，整体截断到 64 字符；同一会话内重名冲突时追加 `_2`、`_3`…（见 `packages/core/src/domain/tool-names.ts`）。例如贡献者 `my.tools` 的 `lookup` 暴露为 `my_tools__lookup`。

## attach 的返回值是诚实的

`attach` 返回 `ToolExposure`，如实报告工具当前如何到达 Harness：

| state                | 含义                                                                |
| -------------------- | ------------------------------------------------------------------- |
| `exposed`            | 会话端点的工具列表里现在就有它                                      |
| `pending`            | 下次原生会话创建/恢复时注入（ACP 只在 `session/new                  | resume | load`接受`mcpServers`） |
| `refresh-unverified` | 已加入活动端点并发出 `tools/list_changed`，Harness 是否重读不可观测 |
| `unavailable`        | 该会话拿不到（`reason` 给出原因，如无可用传输）                     |

不要把 `pending` 当成「已可用」；需要立即可用时在会话下一次 attach/resume 后再确认。

## 会话从哪来

`attach`/`grant` 的 `sessionId` 是 **DSH 会话 id**（字符串）。贡献者自行决定注入策略，例如：

- 只对自己创建的外部会话注入（创建路径上你能拿到 sessionId）；
- 监听会话创建事件，对满足条件的会话批量 attach+grant；
- 对全部外部会话统一授权（注意 blast radius——grant 是逐会话的）。

会话进入终态（`closed` / `failed`）或宿主卸载时，相关 grant 与注入自动失效。

### 创建前组合：`prepareTools`

`createSession` 接受 `prepareTools?: (sessionId) => Promise<void>`——在 provisional 会话注册后、native 会话 RPC 之前运行，是「工具必须随会话创建一起暴露」的挂载点（session-start 注入的 Harness 只在这一个时机接受 `mcpServers`）：

```js
const session = await ctx.externalAgentRuntime.createSession({
  agentId,
  cwd,
  prepareTools: async (sessionId) => {
    await contributor.attach(sessionId, toolId)
    contributor.grant(sessionId, toolId)
  },
})
```

`prepareTools` 抛错（或宿主 abort）时整个 create 失败：provisional 会话被移除、attach/grant 一并作废，native 会话与连接不留残留。提交前 `resumeSession`/`getSession` 看不到这个会话。

冷恢复对应「detached lazy resume 冷授权」：`resumeSession(id, { attach: 'lazy' })` 返回 detached 句柄后即可对它 attach+grant（detached 状态允许），首次输入触发真正重挂时这些工具随 `session/resume|load` 一起注入。

取消确认期间（`execution === 'cancel-requested'`）新的工具调用一律以 `session-cancelling` 拒绝，已在执行中的调用被 abort——取消不是「边跑边收」的协商，而是先封口的边界。

## 安全边界（必须理解）

- Session 作用域授权**只约束贡献工具**。它不限制 Harness 自身的文件、终端、网络权限，也不替代 OS sandbox，更不能阻止 Harness 调用它自己配置的 MCP Server。
- 工具 handler 在**宿主进程内**执行——你的插件代码与 DSH 同权限。schema 校验只管参数形状，不构成对 handler 逻辑的安全审查。
- 拒绝对 Harness 呈现为 MCP `isError` 结果与稳定原因码（`no-grant`、`grant-revoked` 等），不泄漏其他会话或贡献者的信息。

## 排障

- 工具没出现在 Harness 里：先看 `attach` 返回的 `ToolExposure.state`；`pending` 说明要等会话下次 resume；`unavailable` 看 `reason`。
- 调用被拒：查 grant 是否 `revoke`/过期/次数耗尽，工具是否仍 attach，贡献者是否已 dispose。
- 端到端验证：`pnpm test:host` 的 `tests/integration/dsh-host-tools.spec.ts` 用真实 DSH host + 真实 MCP 客户端跑通了完整链路；`scripts/validate-agent-tools.mjs` 可对单个真实 ACP Agent 做同样验证（`EAR_REAL_AGENTS=<name>`）。
