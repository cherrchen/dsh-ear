# DSH 0.3.0 适配：基线迁移 rc.5 → 0.3.0 rc.1–rc.4

## 背景

上游 `0.3.0` 候选系列（rc.1 2026-12-12 → rc.4 2026-12-17）重设计了 Session 生命周期，npm `latest`/`next` 均已指向 `0.3.0-rc.4`。在 rc.4 的探测显示插件完全无法加载（`SessionPreparation` 等导出搬迁、`sessions.prepare` 签名变更、持久化接缝内收进 `sessionData`）。维护者决策（ADR-0013）：支持矩阵精确替换为 `0.3.0-rc.1`–`rc.4`，`0.2.2-rc.5` 经审查移出，不维护双形状事务。

## 目标与验收

| 项            | 验收标准                                                                                                                       | 结果 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---- |
| A1 编译与门禁 | rc.4 树上 `compat:check` / `lint` / `format:check` / `typecheck` / `arch:check` / `build` 全绿；`lib/service.js` 可导入        | 通过 |
| A2 单元测试   | `pnpm test` 全绿；`pnpm coverage:check` 不低于 baseline                                                                        | 通过 |
| A3 真实 Host  | rc.4 上 `pnpm test:host` 全绿（native/external 共存、prompt/cancel/updateQueue、崩溃恢复、重启恢复、虚拟模型路由、跨边界承接） | 通过 |
| A4 冒烟       | `pnpm smoke` / `pnpm pack:check` / `pnpm smoke:packed` 全绿                                                                    | 通过 |
| A5 版本矩阵   | rc.1 / rc.2 / rc.3 每个精确版本跑 lint/format/typecheck/arch/build/test/test:host/smoke 全绿                                   | 通过 |
| A6 文档       | ADR-0013、接缝调查、架构、README、roadmap、agent note 同批更新；`pnpm docs:check` 绿                                           | 通过 |

## 适配点（0.2.2-rc.5 → 0.3.0 的上游变化与本地处理）

1. **导出搬迁**：`SessionPreparation` / `appendPluginRecord` / `pluginRecordOf` 移入 `@deepseek-ai/dsh-session-store`；受限依赖登记不变，仅改导入来源。`dsh-session-store` 与 `dsh-session-data` 进入 `REQUIRED_CORE_PACKAGES` / peers / devDependencies。
2. **生命周期事务重写**（`lifecycle/transactions.ts`）：create = `sessionData.create(id, meta)` → `sessions.prepare(data, {mode:'create'})`；resume = `sessionData.open(id, {mode:'write'})`（读取/崩溃修复/修复落库全在上游内部，删除插件自有的 `interruptedTurnClosers` 调用）→ `prepare(data, {mode:'restore'})` → `data.flush()`。`data.flush()` 必须在 `sessions.enter` 前；dispose 顺序改为 agent → scope → `data.close()` → registries。
3. **inbox 投影重写**（`agent/inbox.ts`）：0.3.0 的 inbox 语义中队列 claim 在 `step/start` 结算。ExternalAgent 每次 Harness 提交写一对 `step/start`/`step/end`；崩溃修复关闭的未开 step 的 claim 经 `restoreInterruptedClaims()` 恢复，否则输入被吞/重复驱动。投影 state 从裸队列变为 `{queues, claim}` 并带 wire schema。
4. **cancel 时序**：submit 解析前到达的 cancel 在 submit 成功后重放（attach 期 cancel 是 no-op）。
5. **Remote shadow context**：Typert 远程方法内 `this.ctx` 可能是调用方 shadow；`DshIntegrationService` / `ExternalAgentRuntimeRemoteService` / `ExternalAgentNativeService` 改为构造期捕获 `hostCtx`。修复症状为 `createExternalSession` 在真实 Host 内 `gateway/internal`。
6. **inject 调整**：`sessionPersistence` → `sessionData`；新增 `tools` / `systemPrompt`（与原生 loop 一致的挂载/卸载顺序）。可选持久化后端的拆除顺序经 `dsh-ear/session-persistence-teardown` 子插件声明，`shutdownLiveAgents` 幂等汇合两条拆除路径。
7. **声明面**：`SUPPORTED_DSH_RELEASES` 四项精确版本；peers 逐项 `0.3.0-rc.1 || … || 0.3.0-rc.4`；cordis peer `~4.2.0`、dev pin `4.2.1`；`engines.node` = `^24.22.3 || >=26.13.1`；dev pin `0.3.0-rc.4`。
8. **测试重写**：`fakes.ts` 的 `FakeSessionData` 取代 `FakePersistenceHandle`；integration specs 的版本串与 `modelController.catalog()` 面更新；断言 rc.5 事务机制的用例改写为 0.3.0 等价语义。

## 验证证据

矩阵日志留存于 `/tmp/dsh030-matrix/<version>/`（逐命令 `.log` + `status.txt`），最终 rc.4 全量门禁在 `/tmp/dsh030-final/suite.log`。矩阵运行期间未使用 `DSH_EAR_COMPAT=warn`。

| 命令                    | 0.3.0-rc.1 | 0.3.0-rc.2 | 0.3.0-rc.3 | 0.3.0-rc.4（开发 pin） |
| ----------------------- | ---------- | ---------- | ---------- | ---------------------- |
| lint                    | 通过       | 通过       | 通过       | 通过                   |
| format:check            | 通过¹      | 通过¹      | 通过       | 通过                   |
| typecheck               | 通过       | 通过       | 通过       | 通过                   |
| arch:check              | 通过       | 通过       | 通过       | 通过                   |
| build                   | 通过       | 通过       | 通过       | 通过                   |
| test                    | 通过       | 通过       | 通过       | 通过                   |
| test:host               | 通过       | 通过       | 通过       | 通过                   |
| smoke                   | 通过       | 通过       | 通过       | 通过                   |
| compat:check            | —²         | —²         | —²         | 通过                   |
| coverage:check          | —          | —          | —          | 通过                   |
| pack:check/smoke:packed | —          | —          | —          | 通过                   |

¹ rc.1/rc.2 的 format:check 红灯仅由 9 个文档文件的 prettier 格式引起（与版本无关，矩阵运行中途修复后 rc.3 起转绿），不涉及任何源代码。
² `compat:check` 校验 allowlist/peers/dev pin/安装树一致，非 pin 版本上按设计不运行（`verify:all` 同样将其排除）。

统一测试证据（每个 rc 相同）：单元/工作区 `pnpm test` 59/59 文件、819 passed + 1 skipped；真实 Host `pnpm test:host` 12/12 文件、49 passed + 1 skipped（覆盖 native/external 共存、prompt/cancel/updateQueue、崩溃恢复、重启恢复、虚拟模型路由、跨边界承接、工具桥接）；`pnpm smoke` 17 passed。cordis 解析：rc.1/rc.2 → `4.2.0`，rc.3/rc.4 → `4.2.1`（与各自上游声明一致）。coverage 终态：`adapter-dsh` 行 97.33% / 分支 91.91% / 函数 92.45%，均高于 baseline floor。

跨 rc 上游差异调查（`artifact-source-diff-summary.txt` 等）：rc.1→rc.4 间插件直接消费的 adapter 面（session/inbox/projection/runtime 包）源码无实质变化；差异集中在 app-boot 的 CUA 迁移、tool-registry-native 的 allow 过滤、user-questions 超时、tool-bash 描述可选化等与本插件接缝无关的区域——四版本共享同一份代码、无版本分支的决策（ADR-0013 第 6 条）由该调查支撑。

## 残余与未覆盖

- `docs/reference/dsh-integration-api.md` 与 `docs/reference/dsh-client-ui-seams.md` 保留为定格 `0.2.2-rc.5` 的历史调查记录，文首已加版本警示并指向现行接缝参考；未按 0.3.0 逐行重核重写（现行事实以 `dsh-upstream-seams.md` 为准）。
- `SESSION_FORMAT_VERSION` 在 0.2.2 与 0.3.0 均为 4，已持久化的外部会话日志跨升级原样可恢复（installation 指南已写迁移说明）；未做 0.2.2 时代真实持久化日志的跨版本恢复实测。
- 矩阵按 ADR-0013 覆盖四个精确 rc；后续 0.3.x 新 rc 或 0.4.x 仍走升级车道"探测 → 矩阵 → 人工提升"流程。
