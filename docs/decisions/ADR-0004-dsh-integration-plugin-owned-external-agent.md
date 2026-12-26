# ADR-0004: 以插件拥有的 ExternalAgent 接入 DSH，不替换原生 Factory

## Status

Accepted（M3 已在真实 DSH `0.2.2-rc.5` web profile 中验证：`pnpm test:host` → `tests/integration/dsh-host.spec.ts` 11/11；证据与限制见 [DSH Integration](../architecture/dsh-integration.md) §7–§8）

> 决策 4 的 veto 由 [ADR-0015](./ADR-0015-native-subagent-delegation.md) 增加受信委派路径，由 [ADR-0016](./ADR-0016-harness-owned-child-sessions.md) 增加子会话拒绝规则。

## Date

2026-12-11

## Context

DSH `0.2.2-rc.5` 的 `ctx.agents` 只有一个 Factory Slot，由原生 `AgentLoop` 占用；`ctx.agents.create()` / `resume()` 只委托给它。原生 Session Controller 解析会话时先查 `ctx.agents.get()`，命中即使用存活 Agent。详见 [DSH 上游接缝调查](../reference/dsh-upstream-seams.md)。

AD-02 要求 Native Agent 与 External Agent 在同一 Host 共存、最大限度复用原生 Session/Composer/Conversation，且不得默认替换 Native AgentFactory、不得 Fork Agent Loop、不得 Monkey Patch。

## Decision

1. **ExternalAgent Facade**：`adapter-dsh` 实现公开 `Agent` 合同的 ExternalAgent，内部委托给 Runtime Core 的 `RuntimeSessionHandle`。它不运行任何模型循环。
2. **独立创建事务**：复刻原生 Factory 的公开事务步骤——`ctx.sessions.prepare()` → `ctx.sessionPersistence.create()/open()` 获取写句柄 → `sessions.enter/announce` → `agents.enter/announce`；释放时逆序清理。不调用 `setFactory`。
3. **Runtime-aware 创建入口**：插件提供自己的 Remote API 与客户端入口创建 External Session；创建完成后由原生 Session 视图展示，原生 Prompt/Stop/Inbox 通过 `ctx.agents.get()` 命中 ExternalAgent。
4. **Fail-closed 冷恢复**：插件注册 `agent/created`（serial）监听器；当原生 Factory 正在恢复的 Session 带有本插件的 Runtime Binding 时抛错，使原生恢复回滚。External Session 只能由插件重新登记 ExternalAgent 后恢复；插件无法恢复时返回 `RESUME_UNAVAILABLE`，绝不交给原生 Loop。
5. **模型选择隔离**：ExternalAgent 的 `model.select()` 拒绝原生模型选择；外部配置通过 Runtime Config Options 呈现（M5）。

> 2026-12-13 修订：Phase B 原生会话接入把虚拟模型作为路由标签引入原生选择器，并允许同 Runtime 的模型切换映射到 harness 配置（外部 Runtime 仍是模型权威，虚拟 provider 永不推理）。详见 [ADR-0009](./ADR-0009-native-session-integration.md)「对既有决策的修订」。

6. 若真实 Host 验证发现公开接缝不足，按「正式公开接口 → 可证明安全的插件独立入口 → 最小上游改进提案 → 明确阻塞」的顺序处理，并更新本 ADR。

## Alternatives Considered

- **替换/包装原生 Factory（dsh-loop-dock 方式）**：违反 AD-02，且与其他占用 Factory 的插件互斥。
- **注册为 LLM Provider（dsh-acp-adapter 方式）**：把完整 Harness 降级为 LLM 路由，违反 AD-01。
- **Agent Preset mount 中拦截**：只覆盖经 preset 的路径，且 preset 在原生 Agent 已构造后才运行，不能阻止原生 Loop 接管。

## Consequences

- 原生 Agent 与 ExternalAgent 可共存，互不占用 Factory Slot。
- 插件需自行维护 Session 持久化句柄的生命周期，需与上游持久化语义保持一致；该耦合集中在 `adapter-dsh`，并纳入兼容矩阵测试。

### 补充（M6 后续：fail-closed 双层防线）

决策 4 的 veto 依赖插件在场；为覆盖插件缺席窗口，external session header 额外写入**刻意未注册的 preset 哨兵** `agentPreset: 'dsh-ear'`（初版为 `dsh-ear/external`；因原生 header 会原样展示该 id，已改为裸名，语义不变）（`EXTERNAL_SESSION_AGENT_PRESET`），使原生 `resolve()` 系冷恢复在 `composeAgent` → `presets.resolve` 处以 `agent-preset/not-found` 失败关闭——不依赖任何插件代码。配套：`ExternalAgent` 构造时把自身 scope key 预绑定到私有父级，封锁 `agentPresets.select`/`recompose` 对哨兵的覆写；`installPresetSelectGuard` 把该拒绝翻译成 `agent-preset/locked`，使原生 blank-reuse 探测能干净地拒绝复用（而非以 dsh-scope 内部错误让「新建会话」失败）。残余：`session/create` 的 `claim`/`reuseLive`/`reuseSetup` blank-reuse（workspace 新建会话点击与 cwd-only 刻意调用）不读 header 哨兵、插件缺席时仍可接管；fork/subagent 直调、无 preset registry 的 profile 同理。记录在 [dsh-integration.md](../architecture/dsh-integration.md) §5 与 [upstream-proposals.md](../reference/upstream-proposals.md) 提案 1，根治仍待上游持久所有权标记。（曾评估过「workspace attach 延迟到首个 turn」以移出 blank-reuse 候选池——blank 会话脱离 `sessionIds` 后 hero composer 无 workspace chip 恒为 inert、无法发出第一条 prompt，已实测否决，见 dsh-integration §5。）

- 冷恢复体验依赖插件在用户打开会话时主动重新登记；竞态窗口内的原生恢复会被拒绝（fail closed），而不是被错误接管。

## Related Documents

- [DSH 上游接缝调查](../reference/dsh-upstream-seams.md)
- [会话生命周期与 Runtime Binding](../architecture/session-lifecycle.md)
- [ADR-0007 事件投影与持久化记录](./ADR-0007-event-projection-and-durable-records.md)
