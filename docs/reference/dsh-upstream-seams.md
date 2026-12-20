# DSH 上游接缝调查（M0 基线）

本文记录对 DeepSeek Harness（DSH）上游接缝的调查结果，是 DSH Integration Adapter（`packages/adapter-dsh`，M3 起）设计的事实依据。

**版本口径（2026-12-20）**：当前支持基线为 `0.3.0` rc.1–rc.4（[ADR-0013](../decisions/ADR-0013-dsh-baseline-0-3-0.md)）。§1–§8 是 `0.2.2-rc.5` 时代（M0 基线，[ADR-0005](../decisions/ADR-0005-dsh-baseline-0-2-2-rc-5.md)，已 Superseded）的原始调查记录，**其中被 0.3.0 改变的事实以 [§9](#9-030-接缝再调查2026-12-20tag-dsh-v030-rc4) 的再调查为准**；各节内联标注了失效条目。

**证据等级约定**：

- **静态源码**：在上游仓库对应 tag 上读取源码/生成文档得到，尚未在真实 Host 中运行验证；
- **真实 Host**：已在真实 DSH Host 中验证（M3 起补充）。

本文所有结论在 M0 时均为**静态源码**等级，除非另行标注。

## 1. 版本现状

**2026-12-20 再调查**（当前有效）：

| 项目                           | 事实                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------- |
| npm `latest` / `next` dist-tag | `0.3.0-rc.4`（2026-12-17 发布）                                              |
| npm `alpha` dist-tag           | `0.3.0-alpha.1`                                                              |
| 非预发行版本                   | 不存在（全部 0.x 版本均为 alpha/rc）                                         |
| `0.3.0` rc 系列的 Node 下限    | `^24.22.3 \|\| >=26.13.1`                                                    |
| `0.3.0` rc.1/rc.2 的 cordis    | `~4.2.0`                                                                     |
| `0.3.0` rc.3/rc.4 的 cordis    | `~4.2.1`                                                                     |
| 上游源码 tag                   | `dsh-v0.3.0-rc.1` … `dsh-v0.3.0-rc.4`                                        |
| 本仓库支持矩阵                 | `0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`（精确版本，ADR-0013） |

<details>
<summary>2026-12-11 原始调查（历史记录，已过期）</summary>

| 项目                           | 事实                                    |
| ------------------------------ | --------------------------------------- |
| npm `latest` / `next` dist-tag | `0.2.2-rc.5`（2026-11-18 发布）         |
| npm `alpha` dist-tag           | `0.2.3-alpha.4`（2026-12-05 发布）      |
| `0.2.2-rc.5` 的 Node 下限      | `>=24.9.0`                              |
| `0.2.2-rc.5` 的 cordis         | `~4.1.0`                                |
| 上游源码 tag                   | `dsh-v0.2.2-rc.5`、`dsh-v0.2.3-alpha.4` |

</details>

## 2. Agent 创建与注册

来源：`packages/core/agent/src/index.ts`、`packages/core/agent-loop/src/index.ts`、`docs/subsystems/core.md`（tag `dsh-v0.2.2-rc.5`）。

- `ctx.agents`（`AgentRegistry`，包 `@deepseek-ai/dsh-agent`）跟踪所有存活 Agent。
- **单 Factory Slot**：`ctx.agents.setFactory(factory)` 只允许一个 Factory，已存在时抛错。原生 `AgentLoop`（`@deepseek-ai/dsh-agent-loop`）在初始化时占用该 slot。`ctx.agents.create()` / `ctx.agents.resume()` 只会委托给这个 Factory。
- **插件拥有的独立入口（公开 API）**：
  - `ctx.agents.register(agent)`：登记一个已构造的 Agent（source `startup`）；
  - `ctx.agents.enter(agent)` + `ctx.agents.announce(agent, source, signal)`：原生 Factory 自己使用的有序生命周期原语（先进入、完成 setup、再公告）。
    这两组 API 都不需要占用 Factory Slot，因此插件可以独立构造并登记一个实现公开 `Agent` 合同的 ExternalAgent，而不替换原生 Factory。
- `agent/created` 是 **serial** 事件：监听器依序执行并被 await；**监听器抛错会使创建/恢复失败并回滚**。这是公开的扩展点，可用于对 External Session 的错误原生恢复执行 fail-closed 拦截。

### 公开 `Agent` 合同（rc.5）

`Agent` 需要提供：`id`、`options`、`session`、`model`（`current()` / `select()`）、`inbox`（`nextTurn` / `nextStep` / `clear` / `append` / `prepend` / `replace` / `remove` / `splice`）、`status`（`idle` | `running`）、`ctx`（Agent 作用域 Context）、`cancel()`、`whenIdle()`、`runMaintenance()`、`send()`、`followup()`、`steer()`、`inject()`。

`packages/api/session-controller` 实际调用的 Agent 成员（rc.5 源码统计）：`session`（含 `header` / `seq` / `append` / `isOwnSeq`）、`id`、`followup`、`steer`、`cancel`、`status`、`whenIdle`、`runMaintenance`、`inbox.nextTurn` / `nextStep` / `remove` / `replace`、`model.current` / `select`、`ctx`。全部属于公开合同。

## 3. Session Controller 的创建与恢复路径

来源：`packages/api/session-controller/src/agent.ts`（rc.5）。

- `resolve(sessionId)`：**先查 `ctx.agents.get(sessionId)`**，存在即直接使用该存活 Agent；否则走 `resume()` → `ctx.agents.resume()`（原生 Factory）。
- `resume` 失败后会再次检查 `liveAgent(sessionId)`，用于并发竞态。
- `createSession()`：总是调用 `ctx.agents.create()`（原生 Factory），会根据 agent preset 执行 `presets.mount()`。
- 原生 UI 的 Prompt、Cancel、队列修改、`selectModel` 等远程方法都先经 `resolveAgent()` 取得 Agent，再调用公开 `Agent` 方法。

**推论**：

1. 只要 ExternalAgent 已登记在 `ctx.agents` 中，原生 Prompt / Stop / Inbox / 状态路径会直接作用于 ExternalAgent，无需替换 Factory。
2. 原生「新建会话」入口只会创建原生 Agent；Runtime-aware 的会话创建需要插件自己的入口（插件 Remote API + 客户端入口），创建后由原生 Session 视图接管展示。
3. **冷恢复风险（已双层缓解）**：Host 重启后，若 External Session 尚未被插件重新登记，原生 controller 会走原生 `resume()`——但 external session header 携带未注册 preset 哨兵（`EXTERNAL_SESSION_AGENT_PRESET`），`resumeObserved`→`composeAgent`→`agentPresets.resolve` 以 `agent-preset/not-found` 在 factory 介入前失败关闭；插件在场时 `agent/created` veto 仍是第一道防线（哨兵之前创建的旧会话只有 veto）。残余：`session/create` claim/reuse、fork/subagent 直调、无 preset registry 的 profile——见 `docs/architecture/dsh-integration.md` §5 与 upstream-proposals 提案 1。插件仍需在启动时主动重新登记 ExternalAgent（eager lazy re-registration）。

## 4. Session 与持久化

> **0.3.0 失效警告**：本节描述的 `sessionPersistence` 写句柄事务形状已被 `ctx.sessionData`（`dsh-session-data`）+ `sessions.prepare(data, { mode })`（`dsh-session-store`）取代；读取/崩溃修复内收进 `sessionData.open`。当前形状见 [§9](#9-030-接缝再调查2026-12-20tag-dsh-v030-rc4)。`appendPluginRecord` 已移入 `dsh-session-store`。

来源：`docs/subsystems/session.md`、`packages/core/session/src/index.ts`、`packages/core/agent-loop/src/index.ts`（rc.5）。

- `ctx.sessions`（`SessionStore`）是内存存储；**持久化不在其中实现**。原生 Factory 自己调用 `ctx.sessionPersistence.create(header, …)` / 恢复时 `open`，持有写句柄（write handle）；已挂载的持久化后端按 session id 把公告过的 live 事件写入该句柄。
- 公开的有序发布原语：`ctx.sessions.prepare(id, { meta, seed })` → `enter(session)` → `announce(session)`；Session 只有在 `session/created` 完成后才能 `append`。
- **结论**：插件可以复刻原生 Factory 的「Session 准备 → 获取持久化写句柄 → 进入/公告 → Agent 进入/公告」事务，而不运行原生 Agent Loop。
- `turn/start`、`user/message`、`turn/end`（`completed` / `aborted` / `error` / …）、`agent/inbox/spliced` 等是已知事件类型（`KNOWN_SESSION_EVENT_TYPES`）。

### 插件自定义事件的上游限制（关键）

- 持久化读路径拒绝解释包含 `KNOWN_SESSION_EVENT_TYPES` 之外、且未带 `ignorable: true` 信封标记的事件的日志（`validateStoredEvents`）。`KNOWN_SESSION_EVENT_TYPES` 是上游仓库生成的静态集合，**树外插件无法登记**。
- `session.append(type, …)` 不会给事件加 `ignorable`。因此树外插件用 `SessionEventMap` 声明合并追加的自定义事件，在重启后会使整个 Session **无法被任何读者恢复**。
- 唯一写 `ignorable` 记录的公开函数是 `appendPluginRecord(session, 'plugin:<owner>/<record>', data)`（`@deepseek-ai/dsh-session`，`0.2.3-alpha.4` 移至 `@deepseek-ai/dsh-session-store`）。其 README 明确规定：**仅 `packages/experimental/` 可调用，仓库外插件也不得调用**（策略约束，运行时不强制）；格式迁移时仅 best-effort 保留。
- 社区插件 `dsh-acp-adapter` 实际使用了 `appendPluginRecord`。

该限制的处理是一个 Architecture Alignment 事项，见 [ADR-0007](../decisions/ADR-0007-event-projection-and-durable-records.md)。

## 5. Web Conversation 扩展

来源：`docs/subsystems/conversation.md`（rc.5）。

- `ui-conversation` 支持业务插件注册 Event Definition（按稳定 `(kind, id)` 关联事件、折叠状态、产出 Chat Node）、View Definition 与 Group Definition；Chat 节点由插件自有 renderer 渲染。
- 这是「不可等价映射的事件使用明确扩展事件及对应 UI Renderer」的公开接缝，但其输入是 Session 事件窗口，因此依赖第 4 节的持久化事件能力。

## 6. 模型选择

- `Agent.model` 的 `select()` 会记录 `model/selection` 事件；原生 `selectModel` 远程方法会调用它。
- **结论**：ExternalAgent 的 `model.select()` 必须拒绝（Unsupported），配置权威属于外部 Runtime；外部配置通过插件自有的配置面（Runtime Config Options）呈现。

## 7. 参考项目的集成方式（对照）

| 项目                                      | 集成方式                                                                                                                          | 与本项目 AD 的关系                                                                         |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `dsh-acp-adapter`（MIT，2026-12-10 活跃） | 以 `ctx.llm.registerAdapter` 把 ACP Agent 注册为 LLM 路由；向 Agent 注入 DSH 工具（含 PTC `run_code`）；使用 `appendPluginRecord` | 违反 AD-01（降级为 LLM Provider）、AD-04、AD-05；仅作为协议细节与 Agent 兼容经验参考       |
| `dsh-loop-dock`（MIT）                    | 替换单 Factory Slot，内含 vendored 修改版 agent-loop                                                                              | 违反 AD-02（替换 Native AgentFactory、Fork Agent Loop）；仅参考其 Session binding 记录方式 |
| T3 Code / Orca / ACPX（MIT）              | 独立应用的 Provider/ACP 层                                                                                                        | 参考 Provider Adapter、Capability Model、Transcript 测试方式                               |

## 8. 真实 Host 验证结果（M3，`tests/integration/dsh-host.spec.ts`，`pnpm test:host`）

> **2026-12-20 更新**：同一 lane 已在 `0.3.0-rc.4` 上重跑通过（12 文件 / 49 通过 / 1 跳过），覆盖下方全部等价路径（崩溃修复语义改由上游 `sessionData.open` 拥有，见 §9）。

以下假设均已在真实 DSH `0.2.2-rc.5` web profile 中验证（VERIFIED），证据为 `tests/integration/dsh-host.spec.ts` 的 11 个用例与 lane 日志：

1. **VERIFIED** 插件经 `sessions.prepare/enter/announce` + `sessionPersistence.create` + `agents.enter/announce` 创建的 ExternalAgent 被原生 Web profile 会话列表正常展示（native/external 共存用例），原生 `session.prompt`/`session.cancel`/`session.updateQueue` 直接作用于 ExternalAgent。
2. **VERIFIED** serial `agent/created` 监听器抛错阻止原生 `resume()` 接管 External Session（两条路径均已验证：binding 未登记时的原生恢复被拒且已存储事件仍可读；`session/fork` 产生的原生子 agent 同样被 veto 拒绝），事务逆序回滚、不破坏持久层。
3. **VERIFIED** 原生 controller 在 ExternalAgent 存活时只调用 `ctx.agents.get` 命中的公共 `Agent` 方法（prompt/cancel/updateQueue/selectModel 均如此），不会触发原生 Factory。
4. **VERIFIED** 非原生 Loop 写入的 `turn/start` / `user/message` / `turn/end` + `agent/inbox/spliced` 与 `plugin:dsh-ear/*` ignorable 记录在原生会话列表、历史读取（`session.events` 分页）、状态显示下全部正常。

## 9. 0.3.0 接缝再调查（2026-12-20，tag `dsh-v0.3.0-rc.4`）

配合 ADR-0013 的基线迁移逐条重核。除标注外，事实等级为**静态源码**；标注「真实 Host」的条目由本次适配的 `pnpm test:host`（12 文件 / 49 通过 / 1 跳过）在 `0.3.0-rc.4` web profile 验证。精确签名与行号见 [dsh-integration-api.md](./dsh-integration-api.md)（同批重核）。

### 9.1 Session 生命周期重设计（最大变化）

- **新包 `dsh-session-store`**：`ctx.sessions` 的提供者。`SessionPreparation`、`appendPluginRecord`、`pluginRecordOf`、`validateSessionLog` 从 `dsh-session` 移入；`dsh-session` 只剩类型/常量/校验。`appendPluginRecord` 现在**返回 `SessionSeq`**；`ignorable` 强制、类型文法、`experimental/` 调用限制（`verify-plugin-record-callers`）、fork/resume 原样携带均不变。
- **新包 `dsh-session-data`**：抽象服务 `ctx.sessionData`（`create(id, meta?, options?)` / `open(id, { mode: 'write' | 'read' })`；持久化实现 `dsh-session-data-persisted` 在背后仍解析可选的 `sessionPersistence` 后端）。**写所有权、持久日志读取、interrupted turn 崩溃修复与修复落库全部内收进 `open(write)`**——消费者不再自己 `read` + `interruptedTurnClosers`。
- **`sessions.prepare` 新签名** `prepare(data, { mode: 'create' | 'restore' })`（augment 声明在 `dsh-session-data`）；旧的 `(id, { seed, meta, inheritedEventCount, eventState })` 形状**不存在了**。`enter` / `announce` 语义不变（announce 同步 `session/created` veto + 逆序回滚）。
- **`data.flush()` 时序约束**：构造期 seed/恢复标记必须在 `sessions.enter` 之前 flush；enter 之后持久化后端的 `session/event` 监听直接写 live 事件，再 flush 会把同一批事件写第二遍。
- 原生 agent-loop 事务（对齐目标）：create = `sessionData.create` → `prepare(create)`；resume = `sessionData.open(write)` → `prepare(restore)` → flush → initialize；teardown 以 `data.close()` 收尾（drain 已路由事件）。
- 派生新接缝：`agents.createFromData(data, { mode })`（fork/接管的数据交接入口）、`agents.turnBoundaryOf(session)`、`SessionStateRegistry`（`sessionData.register` 的 per-key 状态折叠，`sessionProjections` 的底层）。

### 9.2 inbox claim 语义

- 0.3.0 的 inbox 投影不再只是裸队列：claim 随 splice 记录，在 `step/start` 结算；新增生命周期事件 `agent/inbox/inserted` / `claimed` / `discarded`。**只写 `turn/start` 不写 `step/start` 的 agent，崩溃修复后队列输入会被重复驱动**；被修复关闭的未开 step 的 claim 需显式恢复。本插件因此对每次 Harness 提交写一对 `step/start`/`step/end` 并维护 `{queues, claim}` 形状的 inbox 投影（真实 Host 验证：SIGKILL 中断恢复与重启中断恢复用例通过）。
- `Agent` 合同新增 `options` / `send` / `inject`；inbox 增加 `clear` / `append` / `prepend` / `splice`。§2 列举的原有成员全部保留。

### 9.3 Agent 注册与 veto（不变项）

- 单 Factory Slot（`setFactory`）、`agents.register/enter/announce` 插件自有入口、`agent/created` serial veto（监听器抛错使创建/恢复失败并回滚）在 rc.4 全部**保持不变**（静态源码 + 真实 Host）。
- `agents.resume` 的选项字段名为 `resumeSessionId`（rc.5 文档误作 `sessionId`，以 rc.4 源码为准）。

### 9.4 Session Controller 与 preset 哨兵

- `prompt` / `cancel` / `updateQueue` / `selectModel` 保留且签名兼容（`cancel` 以 `{ kind: 'user' }, { keepInbox: true }` 调用 agent）。`updateQueue` 现在还会检查 durable subagent 投影。
- **`sessionController.modelCatalog` 移除**：全局模型目录改由 `ModelController`（`dsh-api-settings-controller`，namespace `models`）暴露，客户端 `remote.models.catalog()`。`selectModel` 仍在 session namespace，经目录校验 + 后台保存默认。
- **preset fail-closed 管道搬家，语义保持**：`agentPresets.resolve` 仍在未注册 id 上抛 `agent-preset/not-found`，但调用点从 agent-loop 移入 `api-session-controller` 的 `composeAgent`（`resumeObserved` 路径）；外部调用者看到的拒绝被错误映射包成 `gateway/internal`（不是裸的 `agent-preset/not-found`）。哨兵第二层防御依然成立（真实 Host 验证：插件缺席时 external session 的原生恢复仍失败关闭、日志可读）。
- blank-reuse / fork / cwd-only 直调等残余路径的分析不变（§5 与 upstream-proposals 提案 1 仍适用）。

### 9.5 持久化读取限制（不变项）

`KNOWN_SESSION_EVENT_TYPES` 之外且未带 `ignorable` 的事件仍使持久化读路径 fail-closed（实现移至 `dsh-session-persistence` 的 `storage-contract.ts`）。树外插件写自定义事件的唯一公开通道仍是 `appendPluginRecord`（现位于 `dsh-session-store`），ADR-0007 的策略结论不变。

### 9.6 其他环境事实

- cordis `~4.2.x`；Node `^24.22.3 || >=26.13.1`。cordis 4.2 中 `ctx.root` 写法改为 `ctx[Context.root]`（上游内部适配，不影响插件公开用法）。
- **Typert Remote 阴影 context（真实 Host 确认的行为）**：远程方法被调用时 `this.ctx` 可能是调用方派生的 shadow，注入面在其上解析不到宿主服务，症状为 `gateway/internal`。需要访问宿主服务的 Remote/Service 实现必须持有**构造期** context。上游注释在 rc.5 已写明 shadow 语义，0.3.0 组合下真实触发——属于被新版本暴露的潜在 bug 而非行为变更。
- Remote 服务发现机制变化：Host 不再经 `ctx.typert.mount('remote.<ns>')`，改为扫描 `ctx.reflect.props` 上的 `TypertRemoteService` 绑定（详见 integration-api 备忘）。
