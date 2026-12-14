# 外部 Harness 设置页与模型选择改造 — 交接 / 执行计划

**状态（2026-12-14）**：实现、测试、文档与全部门禁已完成且为绿（`pnpm verify:all`、`pnpm test:host`）；工作树未提交（等待维护者验收与提交授权）。UI 切片由子代理 ui-settings 完成并已回报（task-1 completed）。

## 一、目标与已对齐的决策

用户目标：把「外部 Harness」设置页（旧版自绘卡片）重做成 DSH 原生「模型」设置页（ModelsSection）的视觉与交互；模型不再手填声明，改由外部 Harness 发现（含推理等级）；同时修好“选了外部 Harness 模型后再选普通模型会报错”的行为。

当天与用户对齐的决策：

1. **Q1 = A（跨边界切换语义）**：外部会话里在原生模型选择器选普通模型（或另一个 Harness 的模型）不再报错，而是由 Host 打开一个新会话并让浏览器跳转：普通模型 → 同工作区的新原生会话；另一个 Harness → 该 Harness 的新外部会话；当前外部会话原样保留在历史中，不归档、不重写。虚拟模型（标签）绝不能成为部署默认模型。
2. **Q2 = 推理等级**：用户反馈“选中外部 Harness 的虚拟模型时没有推理等级选项”。已实现：从 ACP `thought_level` 配置项发现推理等级，经虚拟 LLM Adapter 暴露为 `reasoning`，原生选择器出现 Effort 行；选择后写入 Harness 的 `thought_level`（模型切换后写，兼容 Harness 重新通告 per-model effort）。
3. **Q3 = 预设默认值（暂定）**：内置 6 个已知 Harness 预设，含默认 id/显示名/命令/参数/flavor（当前均未设 flavor）与该 Harness 常见凭据变量名：Devin / opencode / Antigravity 无（走自身登录），Gemini CLI → `GEMINI_API_KEY`，Claude Code → `ANTHROPIC_API_KEY`，Codex → `OPENAI_API_KEY`。用户标注“暂定这几个”，后续可校正。
4. **Q4 = 模型发现时机**：编辑卡片提供「获取模型」按钮；未保存草稿用 `discoverDraftModels`（不需要先落库），已保存条目用 `discoverRuntimeModels`；两者都**只返回结果不落库**，保存时由 UI 把 `models` + `reasoning` 放进 create/update 载荷。拉不到时允许保存，卡片提示原因。
5. **环境变量设置**：环境变量策略改用原生 `<select>`；`envPolicy` / `passEnv` / `KEY=VALUE` 全部收进「高级设置」折叠；列表行只保留 启用开关 / 编辑 / 删除。
6. **OpenCode 结论（实测 2026-12-13）**：本机 `opencode 1.18.32` 的 ACP 会话只通告 `model` + `mode`，没有 `thought_level`/推理等级通道，因此 OpenCode 的虚拟模型天然没有 Effort 行，界面显示“该 Harness 未报告推理等级”。Devin/Antigravity 有 `thought_level`；本机 agy 实测值为 low/medium/high/xhigh（current=high）。

## 二、已完成

### 2.1 数据面（Host）

- 预设目录扩展：[known-harnesses.ts](../../../packages/plugin/src/known-harnesses.ts) 增加 `flavor?` 与 `envKeys?`（凭据变量名），检测结果 `DetectedHarness` 原样携带；[harness-detection.ts](../../../packages/adapter-dsh/src/native/harness-detection.ts) 同步类型。
- 注册表持久化推理等级：[runtime-config.ts](../../../packages/adapter-dsh/src/native/runtime-config.ts) 新增 `RuntimeReasoning`（efforts + defaultEffort）schema、校验与归一化；旧记录可解码；`setEnabled`/局部更新保留 reasoning。
- 发现结果带推理等级：[plugin/src/service.ts](../../../packages/plugin/src/service.ts) 的 `createAcpModelDiscovery` 现在读 `model` + `thought_level`，对“模型列表异步填充”做短暂轮询（仅当 model 选项存在但值为空），返回 `{ models, reasoning?, notes }`。
- 发现不再落库：[native/service.ts](../../../packages/adapter-dsh/src/native/service.ts) 的 `discoverRuntimeModels` 只报告；新增 `discoverDraftModels(launch)` 供未保存草稿探测；`RuntimeConfigView` 暴露 `reasoning`；配置声明型 `agents[]` 新增可选 `reasoning`（需要时可在 cordis.yml 声明，供原生 Effort 行使用）。
- 虚拟模型暴露推理等级：[virtual-models.ts](../../../packages/adapter-dsh/src/native/virtual-models.ts) 的 `resolveModel` 返回 `reasoning`（branded `ReasoningEffortId`），原生 catalog/Effort 行由此获得元数据。
- 模型/强度应用到 Harness：新增 [harness-selection.ts](../../../packages/adapter-dsh/src/agent/harness-selection.ts)，创建外部会话事务与同 Harness 模型切换都调用它（模型优先、再写 thought_level；探测为空视为 unavailable，等 attach 后再重试）；[transactions.ts](../../../packages/adapter-dsh/src/lifecycle/transactions.ts) 在创建时应用用户选择；[external-agent.ts](../../../packages/adapter-dsh/src/agent/external-agent.ts) 增加 `selectionApplyPending`，在下一次 submit 前补写。
- Remote/契约：[remote.ts](../../../packages/adapter-dsh/src/remote.ts) 新增 `discoverDraftModels`；[wire.ts](../../../packages/plugin/src/client/wire.ts) 增加 `HarnessReasoning`/`DraftRuntimeLaunch`/`reasoning` 字段与投影 `handoffSessionId`/`handoffError`；[rpc.ts](../../../packages/plugin/src/client/rpc.ts) 同步客户端方法。
- 环境值局部更新（UI 收尾报告发现）：`updateRuntime` 的 `env` 由“整表替换”改为按 key 合并（`{ ...current.env, ...input.env }`），避免只填一个新变量时抹掉未回传的已保存值；已加单测。

### 2.2 Bug 修复（Q1=A 跨边界承接）

- 事件记录：[plugin-records.ts](../../../packages/adapter-dsh/src/persistence/plugin-records.ts) 新增 `plugin:dsh-ear/handoff` 记录与 `SessionRecordWriter.writeHandoff`；投影 [external-runtime.ts](../../../packages/adapter-dsh/src/projection/external-runtime.ts) 折叠出 `handoffSessionId` / `handoffError`；契约 [projection.ts](../../../packages/contracts/src/projection.ts) 同步。
- Host 承接：[adapter-dsh/src/service.ts](../../../packages/adapter-dsh/src/service.ts) 新增 `handoff(selection, cwd)`：目标为已路由虚拟 provider → 新建该 Harness 的外部会话；否则新建同工作区原生会话（`ctx.agents.create` + `installModelSelection` + workspace attach + 补写 `model/selection`）。虚拟目标还会在控制器后台保存默认模型后，用多延迟任务把部署默认恢复为上一条真实默认（`realDefault()` 由 [native/service.ts](../../../packages/adapter-dsh/src/native/service.ts) 提供）。
- 模型面：[model.ts](../../../packages/adapter-dsh/src/agent/model.ts) 对跨 provider 选择改为调用 handoff（无 hook 时才 `UNSUPPORTED`）；对“完全未通告 options 的 detached runtime”改为记录选择并延后应用，真正“有 options 但无 model 项”仍 fail closed。
- 客户端导航：[surfaces.tsx](../../../packages/plugin/src/client/surfaces.tsx) 的 dock 新增 `useHandoffRedirect`：投影出现 `handoffSessionId` 时 `workspace.openSession`（不归档当前外部会话）；`handoffError` 显示在 dock 文本里。

### 2.3 设置页 UI（子代理 ui-settings 完成，task-1 completed）

- 重写 [runtime-settings.tsx](../../../packages/plugin/src/client/runtime-settings.tsx)：原生卡片/inset 编辑卡、行内仅 启用/编辑/删除、预设自动填充、凭据变量字段、模型/推理等级只读展示、「获取模型」、高级设置折叠（ID/显示名/命令/参数/flavor/环境策略 select/透传变量/KEY=VALUE/连接检测）、取消/保存。
- 样式 [surfaces.module.css](../../../packages/plugin/src/client/surfaces.module.css) 对齐原生 `--dsw-alias-*` token（顺手修正 `.error` 引用不存在的 `--dsw-alias-state-danger-primary` → `state-error-primary`）；文案 [locales.ts](../../../packages/plugin/src/client/locales.ts) zh+en 同步（59 个 runtimes 键）、旧 key 清理。
- DOM 测试 [client-runtime-settings.dom.spec.tsx](../../../packages/plugin/test/client-runtime-settings.dom.spec.tsx) 重写为 13 例并通过；ui-primitives-stub 未改（新 UI 不再用 SettingsForm/SegmentedControl）。

### 2.4 测试同步（已完成部分）

- 新增 [harness-selection.spec.ts](../../../packages/adapter-dsh/test/unit/harness-selection.spec.ts)；更新 virtual-models / runtime-config / native-service / model / external-agent / plugin-records / projection / remote / service（含 handoff 与默认恢复、teardown 清理）等单测；插件侧 service 发现测试与 surfaces dock handoff DOM 测试已更新。
- 集成 lane 已按新行为改写并跑通：[dsh-host.spec.ts](../../../tests/integration/dsh-host.spec.ts)（外部会话选另一个 Harness 的模型 → 新外部会话 + handoff 记录 + 关闭/清理）、[dsh-host-native-model.spec.ts](../../../tests/integration/dsh-host-native-model.spec.ts)（catalog 推理等级、创建时应用 model+effort、同 Harness 切换、跨 Harness handoff、非 blank 仍 fail closed）、[dsh-host-native-seams.probe.spec.ts](../../../tests/integration/dsh-host-native-seams.probe.spec.ts)（P3 改为 handoff）。

### 2.5 用户反馈修复（2026-12-14）

- **模型目录上限导致保存失败**：真实 Devin 通告 185 个 model values，而注册表校验把“数量 > 100”与“id 非法”合并成同一条 `runtime model ids must be 1-120 safe characters`，于是“获取模型 → 保存”必然失败。现在数量上限提升到 1000（`MAX_RUNTIME_MODELS`，数量超限使用独立错误信息），id 字符集不变；新增“185 条接受 / 1001 条拒绝”单测，并用真实 Devin 的 185 个 id 验证 `normalizeRuntimeInput` 通过。
- **删除 Harness 被历史会话阻塞**：移除 `deleteRuntime` 的活动绑定守卫（原返回 `CONFLICT`）；删除只移除启动定义与虚拟 provider 路由，已有会话与 durable binding 原样保留，Host 重启后这些会话不可恢复（历史仍可查看）。语义记录见 [ADR-0012](../../decisions/ADR-0012-deleting-harness-not-blocked-by-sessions.md)；单测改为断言“存在活动绑定时也能删除、虚拟路由消失、绑定保留”。
- **设置页 e2e + 视觉自检**：新增 [external-harness-settings.spec.ts](../../../tests/e2e/external-harness-settings.spec.ts)（真实 web profile + Chromium），覆盖打开 Settings → Harnesses、只读配置行、注册自定义命令 Harness、高级设置折叠、获取 150 个模型（fixture 新增 `config-many` 场景）、保存后编辑回读目录、通过 Remote 绑定一个会话后删除并断言 roster 不再包含该条目；每步截图落盘。根据截图把模型芯片列表限制为 132px 可滚动区（185 个模型不再把编辑卡撑出视口），并先截取原生 Models 页作视觉参照。

## 三、当前验证状态（实际跑过）

- 单元/类型：`pnpm typecheck`（全部 workspace + tests/scripts/examples）通过；`pnpm vitest run packages/adapter-dsh` 19 文件 / 324 用例通过；`pnpm vitest run packages/plugin` 15 文件 / 158 通过 + 1 跳过。
- 覆盖率：`pnpm test:coverage` 通过；`pnpm coverage:check` 输出 `coverage holds at or above every baseline floor`。
- 构建/产物：`pnpm build` 通过；`pnpm smoke`（组合冒烟 17 passed）、`pnpm pack:check`（打包完整）、`pnpm smoke:packed`（打包组合冒烟）全部通过。
- 静态门禁：`pnpm lint`、`pnpm format:check`、`pnpm arch:check`、`pnpm compat:check`、`pnpm docs:check` 全部通过。
- 全量门禁：`pnpm verify:all` 通过（见提交前最后一条记录）。
- 真实 Host 集成 lane（先 build）：`pnpm test:host` 12 文件 / 49 通过 + 1 跳过，全绿；其中 `dsh-host-native-model` 8/8（catalog 推理等级、创建时写入 model=smart/effort=high、同 Harness 切到 fast/low、跨 Harness handoff、非 blank 回退、restart resume），`dsh-host.spec` 新增的跨 Harness 承接用例通过。注意：该 lane 启动真实 Devin/opencode 时需要一次性 danger-full-access 提权（真实 Harness 要写各自数据目录）；默认沙箱下仅这两个真实 Agent 用例会因文件权限失败，fixture 用例不受影响。
- 真实 Harness 探针：agy 在沙箱内即可探到 `thought_level`（low/medium/high/xhigh，current=high）；Devin/opencode 的直连探针在沙箱内被数据目录写入拦截，真实工具链由上面的提权 host lane 覆盖。
- 用户反馈修复后的复验（2026-12-14 下午）：`pnpm verify:all` 再次全绿（EXIT=0）；单元 34 文件 / 483 通过 + 1 跳过；`pnpm typecheck` 通过；`pnpm test:e2e` 11/11 通过（含新增设置页场景，整条 lane 55s）；`pnpm test:host` 在隔离 PATH（剔除 Devin/opencode，令真实 Agent 用例跳过）下 12 文件 / 46 通过 + 4 跳过。真实 Agent 全量 host lane 在本轮两处修复之前已跑过 49 通过 + 1 跳过，且本轮改动（模型目录上限、删除守卫、fixture 场景、CSS）不触及真实 Agent 会话路径。
- 真实 Devin 目录验证：用提权脚本通过真实 ACP 会话读取 Devin 通告，得到 185 个 model values 与 5 个 `thought_level`（low/medium/high/xhigh/max）；修复后的 `normalizeRuntimeInput` 接受该目录。

## 四、待办（建议顺序）

1. **UI 视觉人工确认（建议）**：设置页 e2e 已自动截图（页/编辑器/获取模型/已保存/编辑/删除 + 原生 Models 参照页，落在 `artifacts/e2e/<date>/`），可再人工过一眼；未逐像素比对。
2. **提交**：按仓库规则 commit（未获维护者授权前不要 commit/push/tag/发版）。`CHANGELOG` 只在发版时更新，本次未发布不写入。
3. **本地 GUI 复测（用户侧）**：桌面 profile 的插件是仓库 `packages/plugin` 的符号链接，重新 `pnpm build` 后重启 DSH 桌面应用即可加载修复；随后可复测“获取模型 → 保存 Devin”和“删除 Devin”。
4. **e2e lane**：设置页场景已加入 `tests/e2e/external-harness-settings.spec.ts` 并单独跑通；整条 `pnpm test:e2e`（含既有 external-session / packed-install 场景）在最终门禁时复跑。
5. 可选清理：`adapter-dsh/src/service.ts` 与 `native/service.ts` 各有一份“延迟恢复默认模型”的实现，稳定后可抽成共享 helper；`artifacts/probe-config-options.mjs`、`artifacts/coverage-uncovered.mjs` 若不再需要可删（artifacts/ 已 gitignore）。

## 五、关键设计说明（接手必读）

- **发现 vs 保存**：发现结果不落库是刻意设计（探测不能覆盖用户已保存配置）；UI 草稿持有 `models`/`reasoning` 并在保存时提交；配置声明型 runtime 的发现只报告（不能从 GUI 持久化）。
- **推理等级映射**：`thought_level` 的 value 直接作为 `ReasoningEffortId`；默认值取 option 的 currentValue；不报告则 Effort 行隐藏。`resolveCallConfig` 会按 adapter 返回的 reasoning 校验，因此虚拟 adapter 必须暴露与存储一致的努力列表。
- **应用顺序**：先写 model，再写 thought_level（部分 Harness 换模型后会重新通告 effort 列表）；写失败由调用方回退 durable `model/selection`。
- **handoff 与默认模型**：控制器在 `selectModel` 返回后会在后台把选择保存为部署默认；虚拟目标路径必须恢复上一条真实默认（多延迟 [0,150,600]ms，防竞态），否则新聊天会以虚拟标签为默认并触发 `NO_ADAPTER`。
- **客户端导航**：handoff 只写记录、不迁移历史；浏览器跳转由 dock 的 `useHandoffRedirect` 完成，当前外部会话不归档（与 promotion 的“归档 blank 原生壳”不同）。
- **兼容性**：宿主仍锁定 `0.2.2-rc.5`，未新增 peer 依赖；新用到的上游导出：`installModelSelection`（@deepseek-ai/dsh-agent）、`ReasoningEffortId`（@deepseek-ai/dsh-llm）。

## 六、风险与已知缺口

- UI 只通过 DOM 测试与静态预览验证，尚未在真实浏览器里与原生 Models 页逐像素比对；间距/字号/折叠态可能仍需一轮人工微调。
- 真实 Host 集成 lane 与真实 Harness 冒烟未跑；handoff 在真实 Host 的时序（控制器后台保存默认、dock 导航）有待验证。
- 本机沙箱无法启动 Devin/opencode 探针（写各自数据目录被拒），相关结论基于已有录制 artifacts（2026-12-11）与 agy 实测。
- reasoning 无法通过 patch 清除（省略即保留旧值，UI 无清除入口）；未实现，暂不影响。
- `docs/plans/README.md` 的“当前状态”已更新为本计划（active）；归档时移到 completed/。

## 七、恢复步骤

```sh
cd /Volumes/西数2T/Chen/deepseek-harness/dsh-external-agent-runtime
git status --short                     # 确认工作树文件与本文“变更清单”一致
pnpm vitest run packages/adapter-dsh packages/plugin   # 快速确认仍为绿
pnpm exec tsc -p tsconfig.tests.json --noEmit
# 然后按“四、待办”从第 1 步开始
```

## 八、变更文件清单（工作树，未提交）

宿主/适配层：`packages/adapter-dsh/src/{index,remote,service}.ts`、`src/agent/{external-agent,model,harness-selection}.ts`、`src/lifecycle/transactions.ts`、`src/native/{harness-detection,runtime-config,service,virtual-models}.ts`、`src/persistence/plugin-records.ts`、`src/projection/external-runtime.ts`。

契约与插件：`packages/contracts/src/projection.ts`、`packages/plugin/src/{known-harnesses,service}.ts`、`packages/plugin/src/client/{locales,rpc,runtime-settings,surfaces,wire}.tsx|.ts`、`packages/plugin/src/client/surfaces.module.css`。

测试：`packages/adapter-dsh/test/unit/*`（11 个 spec + 新增 harness-selection.spec.ts、fakes.ts）、`packages/plugin/test/{service,client-surfaces.dom,client-runtime-settings.dom}.spec.tsx|.ts`、`tests/integration/{dsh-host,dsh-host-native-model,dsh-host-native-seams.probe}.spec.ts`。
