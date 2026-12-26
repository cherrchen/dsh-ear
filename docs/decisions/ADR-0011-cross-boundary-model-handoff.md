# ADR-0011: 跨边界模型选择承接与 Harness 推理等级

## Status

Accepted（2026-12-13 与维护者对 Align：Q1=A、Q2=推理等级、Q3=预设默认值暂定、Q4=发现不落库）

> 默认模型恢复与源会话回退的时机由 [ADR-0014](./ADR-0014-model-selection-settlement.md) 修订。

## Date

2026-12-13

## Context

Phase B 把外部会话建模为「虚拟模型路由标签 + blank 原生会话提升」（[ADR-0009](./ADR-0009-native-session-integration.md)）：原生 picker 可以选 `<runtime>/<model>` 创建外部会话，但外部会话内再选其他模型一律 fail closed，原生 picker 对普通模型返回 `session/model-unavailable`。实际使用中这带来两个问题：

1. **用户无法从外部会话回到普通模型**：选择普通模型（或另一个 Harness 的模型）时报错；会话的驱动是 Harness，中途无法原地换回原生 agent loop，但“报错且无出路”不是可接受的产品行为。
2. **虚拟模型没有推理等级**：Harness 通过 ACP `thought_level` 通告的推理等级没有进入原生 catalog，用户选中虚拟模型时看不到 Effort 行，选中后也无法写入 Harness。
3. **模型只能手输**：注册表要求用户手填逗号分隔的模型列表；而 Harness 已经通过 ACP `session/new` 的 config options 报出模型（与推理等级），重复手填既容易出错，也让“发现模型”停留在一次性提示上。

上游接缝事实（`tests/integration/dsh-host-native-seams.probe.spec.ts` P1–P5，DSH `0.2.2-rc.5`）：模型选择器没有“按会话隐藏/改写选项”的接缝；`agent.model.select` 是同步调用；控制器在 `selectModel` 返回后会在后台把选择保存为部署默认模型；虚拟 `LlmAdapter` 可以返回 `resolveModel` 的 `reasoning` 元数据并被 catalog 采用。

## Decision

1. **跨边界选择 = 承接新会话，而不是原地切换**：外部会话的 `agent.model.select` 收到非本 Harness 的选择时不再抛错，而是由集成服务打开目标会话并记录导航标记：普通模型 → 同工作区的新原生会话（带所选模型/推理等级，补写 `model/selection`）；另一个已路由 Harness 的模型 → 该 Harness 的新外部会话；当前外部会话原样保留在历史中，不归档、不重写。一个新的原生会话仍遵守原有限制（只有 blank 原生会话能提升为外部会话）。
2. **虚拟标签不得成为部署默认模型**：承接外部 Harness 时，控制器随后保存的虚拟选择会被多延迟任务（`[0,150,600]ms`）恢复为上一个真实默认；缺少该恢复会让新聊天以虚拟标签为默认并触发 `NO_ADAPTER`。
3. **推理等级来自 Harness**：发现探针读取 ACP `thought_level` 的 values/currentValue，随注册表持久化（GUI）或由 `agents[]` 的 `reasoning` 声明（cordis 配置）；虚拟 adapter 以 `LlmResolvedModelInfo.reasoning` 暴露给原生 catalog，picker 的 Effort 行与 `resolveCallConfig` 的校验共用同一份列表。Harness 未报告时（OpenCode 1.18.32 实测只有 `model`/`mode`）Effort 行隐藏，不伪造等级。
4. **模型列表来自发现，不落库**：`discoverRuntimeModels`/`discoverDraftModels` 只返回 `{ models, reasoning?, notes }`；注册表单把结果保存在草稿里，保存时随 create/update 载荷写入，避免探测覆盖用户已保存配置。配置声明型 runtime 的发现结果只报告，由 cordis 配置决定是否持久化。
5. **把选择写入 Harness 是 best-effort**：创建外部会话与同 Harness 切换时先写 `model`、再写 `thought_level`（部分 Harness 换模型后会重新通告 effort 列表）；写失败不阻断会话创建/切换，切换失败回退 durable `model/selection`；尚未 attach、通告不到选项时选择先记账，在下一次 submit 前补写。
6. **无承接 hook 的合成组合仍 fail closed**：`createExternalModel` 没有 handoff hook 时保持 `UNSUPPORTED`（测试替身/自定义组装不被隐式改变）。

## Alternatives Considered

- **在外部会话内原地转回原生 agent loop**：不可行。会话的驱动在创建时确定，原生 loop 与外部 Harness 没有可回放的双向历史桥；强行替换会伪造原生模型事件，违反“不虚构”原则。
- **在原生 picker 中按会话隐藏普通模型**：上游没有按会话改写 picker 目录的接缝；插件只能在 catalog 全局层面取舍，会误伤其他会话。
- **只把报错改成明确提示，不自动跳转**：用户仍需手动新建聊天并期望“选模型”生效；与原生 picker 的直觉冲突，且默认模型恢复与导航逻辑仍需实现。
- **让虚拟模型成为部署默认并依赖 NO_ADAPTER 报错**：会把每次新聊天变成一次失败回合，明确不采纳。

## Consequences

- 新增 `plugin:dsh-ear/handoff` 记录与投影字段 `handoffSessionId`/`handoffError`；客户端 dock 在外部会话内导航到承接目标，不归档源会话。
- 新增 `packages/adapter-dsh/src/agent/harness-selection.ts`（模型 + 推理等级写入）与 `ExternalAgent` 的延迟补写；集成服务新增 `handoff()`。
- 注册表新增 `reasoning` 字段与视图；发现探针返回推理等级；`agents[]` 新增可选 `reasoning`；虚拟 adapter 暴露 reasoning。
- 设置页改为原生样式：预设默认值（含凭据变量名）、“获取模型”、推理等级只读展示、环境变量策略下拉且环境设置收进高级设置。
- 两处“延迟恢复部署默认”的实现（原生集成服务与集成服务 handoff）暂时重复，稳定后可抽成共享 helper。
- OpenCode 的 Effort 行保持隐藏；需要推理等级的 Harness 必须在 ACP 中通告 `thought_level`。

## Related

- [ADR-0004](./ADR-0004-dsh-integration-plugin-owned-external-agent.md)（插件拥有的 ExternalAgent；本 ADR 修订其决策 5 中“跨边界恒拒绝”的部分）
- [ADR-0009](./ADR-0009-native-session-integration.md)（虚拟模型路由与 blank 会话提升；其 ExternalAgent 模型面由本 ADR 修订）
- [ADR-0010](./ADR-0010-harness-environment-inheritance.md)（环境变量设置进入设置页高级设置）

## Addendum（2026-12-24）：受控承接的实测边界

实现收敛后补充的限制（均为实测行为，非推断）：

- 草稿承接只在源输入为 plain（无引用块/附件）时发生；带作用域数据的草稿留在源会话并通知用户，不自动转移、不归档。承接成功时只归档 blank 原生源；外部源会话永不归档。
- 承接在打开目标绑定（`sessions.using`）**之后、导航之前**读源草稿；目标未 open 或绑定失败时不导航，只通知失败，中止的尝试不阻止重试。
- 提升事务在提交点复查选择未被取代、caller 未中止、会话仍 open/blank；任一不满足则关闭已创建目标且不写 `promoted` 标记。在途提升期间到达的新虚拟选择先记账，收尾后重驱动。
- 外部会话承接（handoff）仍不做历史迁移：源会话保留在历史中，目标从空开始；跨进程历史桥不存在，不会伪造。
