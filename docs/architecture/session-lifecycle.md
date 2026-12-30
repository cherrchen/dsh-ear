# 会话生命周期与 Runtime Binding

本文定义 Runtime Core（`@dsh-ear/core`）的会话语义，是 M1 实现与合同测试的规格。类型定义见 `packages/contracts/src/session.ts` 与 `runtime-api.ts`。

## 1. 身份关系

| 身份                              | 所有者                  | 说明                                                                        |
| --------------------------------- | ----------------------- | --------------------------------------------------------------------------- |
| `RuntimeSessionId`                | Runtime Core            | 框架会话身份；DSH 接入时直接使用 DSH `SessionId` 的字符串值，使二者一一对应 |
| `ExternalSessionId`               | 外部 Harness            | 原生会话 id（ACP `sessionId`），只用于重新附着同一原生会话                  |
| `AgentDefinitionId` / `RuntimeId` | 配置 / Composition Root | 决定启动哪个 Harness、用哪个协议 Adapter                                    |
| `HostSessionLink`                 | 宿主                    | 可选的宿主侧引用（`{ kind: 'dsh', ref }`）                                  |

一个 DSH Session ⇔ 一个 Runtime Session ⇔ 一个原生 External Session。**不得**把 DSH 历史消息重放给新建的 Harness 会话来冒充原生恢复。

## 2. Runtime Binding

`RuntimeBinding` 经 Persistence Port（`BindingStore`）持久化，包含：`sessionId`、`runtimeId`、`agentDefinitionId`、`externalSessionId`、`cwd`、`resumeStrategy`、`host`、`status`（`active` / `closed` / `unrecoverable`）、`createdAt` / `updatedAt`、`revision`。

- 写入使用乐观并发：`revision` 每次 +1，`put(binding, expectedRevision)` 冲突时抛 `CONFLICT`。
- Binding 在原生会话创建成功之后写入；写入失败时关闭刚创建的原生会话并让创建失败。
- `status: unrecoverable` 是永久 fail-closed：之后任何恢复都返回 `RESUME_UNAVAILABLE`。

## 3. 状态机

```text
            create/resume(eager)                    submit/turn ends
  (none) ──────────────► starting ──► idle ◄──────────────────► running
                            ▲  │        │  ╲                       │
            re-attach on    │  │fail    │   ╲ connection lost      │ connection lost
            demand          │  ▼        ▼    ▼                     ▼
                         detached ◄─────────── detached ◄──────────┘
                            │
       RESUME_UNAVAILABLE   ▼
                          failed（终态，binding → unrecoverable）

  任意非终态 ──close()──► closing ──► closed（终态，binding → closed）
```

- `resumeSession(id, { attach: 'lazy' })` 校验 binding 后返回 `detached` 状态的句柄，不启动进程；首次 `submit` 或主动调用 `handle.attach(signal?)` 触发重新附着。宿主可在提交前检查新连接的配置。取消尚未完成的连接请求会释放本次资源并保留可重试的绑定。
- 同一会话的并发恢复共享句柄，要求立即连接的调用方等待附着完成。DSH 适配层对同一 id 只执行一次在途恢复事务，避免重复发布 Agent。
- 连接意外关闭：运行中的 Turn 以 `failed`（`RUNTIME_EXITED`）结束；未决权限请求以 `cancelled` 结算；状态转为 `detached`；binding 保持 `active`；队列保留。之后的 `submit` 触发重新附着并继续排空队列。
- 连接丢失或取消超时时，`turn.ended` 订阅者同步提交的输入也会触发重新附着。若没有新提交，原先排队的输入会保留，等待下次提交。
- 重新附着失败：
  - `RESUME_UNAVAILABLE` / Harness 报告原生会话不存在 → `failed`，binding 标记 `unrecoverable`，清空无法继续处理的队列并释放 `whenIdle()` 等待者，未开始的输入不产生 Turn；
  - `AUTH_REQUIRED`、`RUNTIME_START_FAILED` 等可恢复错误 → 保持 `detached`，binding 不变，触发该次附着的 Turn 以 `failed` 结束并携带原错误码。
- `resumeStrategy: 'none'` 的 binding 冷恢复直接 fail closed（`RESUME_UNAVAILABLE`）。

## 4. 输入调度（Input Dispatcher）

- `submit(content, { mode })`：
  - 状态为 `closing` / `closed` / `failed` → `INVALID_STATE`；
  - 已附着时校验内容类型与 `capabilities.input`，不支持 → `UNSUPPORTED`（未附着时在附着后、Turn 开始前校验，失败则该 Turn 以 `failed` 结束且不产生原生 prompt）；
  - `queue`：入队；空闲时立即开始 Turn（回执 `started`），否则 `queued`；
  - `steer`：运行中且支持 steering → 送入当前 Turn（`steered`）；运行中但不支持 → `UNSUPPORTED`，**不**转为排队；空闲时等同开始一个新 Turn（`started`）。
- 每个排队输入单独构成一个 Turn（与 DSH `followup` 语义一致）。
- `withdraw(inputId)` 只移除尚未开始的输入。
- 并发：会话内 Turn 严格串行；生命周期操作（附着、分离、关闭）按会话串行化；同一 id 的并发 `resumeSession` 去重为一次；同一 id 的并发 `createSession` 第二个返回 `CONFLICT`。

## 5. 取消语义

- `cancel()` 空闲时为 no-op（`clearQueue` 仍清空队列）。
- 运行中：若 `capabilities.session.cancel` 不支持 → `UNSUPPORTED`；否则中止 `NativeTurn.signal`，由 Adapter 发送原生取消，并等待 Harness 报告的结局（通常 `cancelled`）。
- 收敛超时（可配置）后 core 强制关闭连接：Turn 以 `cancelled` 结束，会话进入 `detached`。
- 取消时所有未决权限请求以 `cancelled` 结算。

## 6. 事件

- 每个会话的 envelope `seq` 从 0 开始稠密递增；`at` 为接收时间；Harness 回放历史标记 `replay`。
- core 自身产生 `session.state`、`turn.started`、`turn.ended`、`permission.requested` / `permission.resolved`、`config.updated`（设置成功后）；其余事件由 Adapter 观察产生。
- `createSession` 的可选同步钩子 `prepareEvents(subscribe)` 在临时会话登记后、`prepareTools` 和首次附着前调用。调用方通过 `subscribe(listener)` 提前监听事件，负责在交接或创建失败时调用返回的取消订阅函数。钩子本身抛错会中止创建。此时 `getSession` 仍看不到临时句柄，普通订阅仍从订阅时刻开始。
- 替换空白会话时，候选连接的事件按到达顺序暂存，最多 1,024 条。切换连接后按原顺序和 `replay` 标记交付，随后直接转发新事件。候选连接的权限请求按 `cancelled` 回答。提交绑定前若缓冲溢出、原会话出现子会话或配置回读不符，放弃替换并丢弃候选事件。
- 订阅者抛错被隔离并记录日志，不影响其他订阅者与会话。

## 7. 关闭与资源释放

- `AgentSessionPort.close()`（关闭原生会话）只在两种情况下调用：显式 `close()`，以及原生会话刚创建即被丢弃（如 binding 写入失败）。`detach()`、连接意外关闭、取消收敛超时、附着失败与 `dispose()` 都只释放 `RuntimeConnection`——连接关闭负责释放其持有的全部本地资源（含各原生会话的本地句柄），但不调用原生会话的 `close()`，保证 binding 保持 `active` 时之后可以重新附着。
- 断线和取消超时先结算 Turn，再异步释放连接与工具端点。`cancel()` 返回时清理可能仍在进行，后续附着、分离、关闭和服务销毁都会等待清理完成。旧连接迟到的事件和配置结果不会写入新会话，旧连接的权限请求直接以 `cancelled` 返回。
- `detach()`：释放连接，原生会话保留（不关闭），binding 保持 `active`，状态 `detached`。仅有旧排队输入时保持分离。若释放连接期间收到新的 `submit`，待释放完成后重新附着，按原队列顺序处理旧输入和新输入。
- `close()`：取消运行中 Turn 并等待收敛 → 丢弃队列 → 关闭原生会话（支持时）与连接 → 关闭工具端点并使该会话所有授权失效 → binding 标记 `closed` → 状态 `closed`。幂等。
- `RuntimeService.dispose()`：分离所有会话（不关闭 binding、不关闭原生会话），关闭所有连接与端点；关闭开始后拒绝新工作。若 `prepareTools` 此时才完成，创建以 `INVALID_STATE` 失败，不再建立连接。
- 实现决策：每个 Runtime Session 独占一个 `RuntimeConnection`（简单、隔离、崩溃 containment）；连接池化留作后续优化，`AgentRuntimePort` 接口不变。
- 合同测试断言：任何路径结束后，Test Adapter 记录的存活连接数与原生会话句柄数归零。

## 8. DSH 侧映射（M3，已实现）

见 [ADR-0004](../decisions/ADR-0004-dsh-integration-plugin-owned-external-agent.md) 与 [DSH Integration](./dsh-integration.md)。实现事实：

- DSH `SessionId` 与 `RuntimeSessionId` 同值（`external-<uuid>`）；`RuntimeBinding.host = { kind: 'dsh', ref: sessionId }`。
- `followup` / `send` → DSH inbox `next-turn` 入队 + 唤醒；driver 每次至多认领一条，`submit(content, { mode: 'queue' })`——runtime 队列不超过在飞 Turn。`steer` → `submit(…, { mode: 'steer' })`（runtime 未协商 steering 时 `UNSUPPORTED`）；普通 `inject` 不支持；已登记原生子 Agent 的消息和结算通知仅进入账本。
- 重连、取消和永久失败时的 inbox 处理见 [ExternalAgent 与回合驱动](./dsh-integration.md#3-externalagent-与回合驱动)。
- 每个被认领 Turn 写原生 `turn/start` + `user/message`（`surfaceOp:'append'`），结局映射为 `turn/end`（`outcomes.ts`）；精确 runtime outcome 存 `plugin:…/turn` 记录。
- 原生 Factory 对 External Session 的恢复被 serial `agent/created` veto fail-closed 拒绝（包括未登记的外部父会话派生和 Harness 子会话接管；见 [veto 合同](./dsh-integration.md#5-冷恢复与-fail-closed-veto)）；插件启动时对 `active && host.kind==='dsh'` 的 binding 做 `attach:'lazy'` 懒恢复——首次提交前不启动 Harness 进程。
- 显式关闭：`externalAgentDsh.closeSession` → `runtime.close()`（binding → `closed`）；宿主/插件卸载走 `detach()`（binding 保持 `active`）。

### 8.1 受控承接的边界（2026-12-24 增补）

blank 原生会话提升与外部会话承接都经同一条重定向效果实现；实际限制如下：

- 草稿承接只发生在 `sessions.using` 引用就绪、目标 `open`、且源输入为 `plain`（无引用块、无附件）时；否则通知「草稿留在源会话」并保留源会话，绝不自动归档。承接成功后只归档 blank 原生源；外部源永不归档。
- 目标绑定失败（未 open / 找不到源）时不导航不归档，只通知失败；中止的尝试不阻止下一次重试。
- 提升事务在真正提交前复查所选会话未被取代、caller 未中止、会话仍 open 且仍 blank；任一不满足即关闭已创建的目标会话（`externalAgentDsh.closeSession`）且不写提升标记——被拒绝的目标不残留。
- 在途提升期间用户的新选择先记账，事务收尾后重新驱动最新选择；只有客户端离开源视图并确认最新未结算目标后才写回真实选择。重开源视图只补确认，不重复导航。虚拟选择从不写入部署默认值。
