# 新建会话失败：`dsh-scope: scope key is already bound to a parent`

## 症状

切换到本插件管理的外部 Harness 会话后，在任意 Workspace 里点「New Session / 新建会话」会弹出：

```text
新建会话失败: gateway/internal: failed to create session:
Error: dsh-scope: scope key is already bound to a parent;
re-linking requires the binding returned by the original bind
```

只要该外部会话**还没有发过第一条消息**（处于 blank 状态），每次新建都会复现；发过消息的会话不受影响。

## 根本原因

原生「新建会话」会优先**复用当前 workspace 里的 blank 会话**（`dsh-client-ui-workspace` 的 `createInWorkspace` → `session/create` 带 `sessionId`）。外部 Harness 会话在创建时为了能输入第一条 prompt 会立即 attach 进 workspace，因此在首条消息前也是 blank-reuse 候选。

Host 侧 `api-session-controller` 的 `reuseLive` 在复用一个 blank 会话前会调用 `agentPresets.select` 切换到请求方 preset，并且只把 **`agent-preset/locked`** 当作「这个 blank 不可复用，另建一个新会话」的可恢复结果。

本插件的 `ExternalAgent` 按契约是 preset-free 的：构造时用 `bindScopeParent` 把自己的 scope key 预绑定到私有父级，使 registry 的 `select`/`recompose` 必然失败（防止 `agent-preset/selected` 覆写未注册哨兵）。这个失败是**裸的 `dsh-scope` 错误**，不是 `agent-preset/locked`，于是被 `session/create` 当成内部错误直接抛出——「新建会话」整体失败。

## 诊断

1. 确认报错文本包含 `scope key is already bound to a parent`（而不是 `agent-preset/locked` 或 `Unknown agent preset`）。
2. 确认宿主里存在一个**未发过消息**的外部会话（侧边栏有它，但没有任何 turn）；归档它后新建会话即可成功，可作为旁证。
3. Host 侧临时 instrument `agentPresets.select`：堆栈为 `select → recompose → mount → bind → join → bindScopeParent`，`agent.id` 正是那个 blank 外部会话。

## 修复

`packages/adapter-dsh/src/lifecycle/preset-guard.ts` 在 `DshIntegrationService.start()` 安装 `installPresetSelectGuard`：当 `agentPresets.select` 的目标是 `ExternalAgent` 时，直接抛出会话控制器认识的结构化 `RemoteError('agent-preset/locked', …)`；其余 agent 原样委托，disposer 恢复原方法。控制器据此把 blank 外部会话判为「不可复用」，正常新建原生会话，不再把 dsh-scope 内部错误暴露给用户。

修复后行为：

- blank 外部会话仍是 workspace 成员、仍可正常输入第一条 prompt；
- 点「New Session」得到一个新的原生 blank 会话，不报错、不接管外部会话；
- 已开始的会话不参与 blank-reuse，行为不变。

回归测试：`tests/e2e/external-session.spec.ts` 的「a blank external session is declined by the Native New Session probe」；单元测试 `packages/adapter-dsh/test/unit/preset-guard.spec.ts`。

## 相关

- [DSH 集成 §5 preset 哨兵与 blank-reuse 残余](../architecture/dsh-integration.md)
- [ADR-0004](../decisions/ADR-0004-dsh-integration-plugin-owned-external-agent.md)
