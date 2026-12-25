# Runtime 兼容、原生切换与 Bridge

基线 `7477b5b`；保留六边形边界和既有服务。先 characterization，再红绿测试、集成与独立审查。不修改上游，不发布，不触发付费调用。

| 工作包      | 已有与缺口                                                | 验收门槛                                                                            | 初始状态 |
| ----------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------- |
| WP1         | rc.1–4 精确门禁，rc.5 尚未验证                            | 候选树差分、Host、正式门禁及旧版回归                                                | NOT_RUN  |
| WP2         | blank 提升和跨 Harness 新会话导航，不是原地迁移           | 真实 Host 浏览器前后对照、草稿、并发和失败回滚，禁止伪造历史                        | NOT_RUN  |
| WP3         | 已有预设与 PATH，缺本地发行入口                           | 可选包解析、打包隔离、逐平台启动与能力证据                                          | NOT_RUN  |
| WP4         | 已有 RuntimeService、授权和事件，缺协商式指令和创建前组合 | ACP append、恢复版本、撤权、取消确认及未知边界                                      | NOT_RUN  |
| WP5（关键） | 有贡献插件但缺统一消费闭环                                | 独立消费者经真实子进程 ACP/MCP 完成首轮工具、事件、取消、下一轮、重启恢复与撤权拒绝 | NOT_RUN  |

真实厂商、脚本化协议、浏览器及 CI 证据分别记录；未实际运行的组合不得推断通过。

## 结果记录（2026-12-24，macOS 单机实测）

- **WP1**：rc.5 候选对照——全部直接解析 DSH 包 `lib/**/*.js`/`.d.ts` 差分仅 sidebar `localBuildVersion`（`rc.4-63fc956` → `rc.5-2166715`）；候选 `verify:all` 820/1、Host 46/4（详见 `docs/reference/dsh-rc5-validation.md`）。rc.5 经审查后提升入 `SUPPORTED_DSH_RELEASES`，开发 pin 升至 rc.5；`upgrade-dsh.mjs` 现一并重指私有 adapter dev pin。rc.1–4 独立车道各 `compat:check` 通过、单测 49/1、Host 集成 26/3（`artifacts/rc{1..4}.log`）。
- **WP2**：统一 `useSessionRedirect`——草稿在 `sessions.using` 打开目标绑定后、`workspace.openSession` 之前承接；非 plain 输入保留源会话并通知，目标失败不导航不归档，外部源永不归档，blank 原生源仅承接成功时归档。发现并修复真实宿主缺陷：Session 绑定 ctx 不注入 `conversation`，现由客户端模块注入。真实宿主 e2e：`tests/e2e/native-switch.spec.ts` 通过（`artifacts/e2e/2026-12-24/native-switch.json`）。GUI 前后对照（**帧计数指标，非 DOM 连续性证明**）：改造前基线 promotion `{frames:35, replacements:1, draft:empty}`、total `{frames:168, replacements:2, draft:empty}`、blank/duplicate 均 0；改造后 promotion `{frames:27, blank:0, duplicate:0, replacements:1, draft:'unsent'}`、total `{frames:135, replacements:2, draft:'unsent'}`。提升事务提交点复查取代/中止/open/blank，被拒绝目标经 `closeSession` 关闭且无 `promoted` 标记；在途虚拟选择收尾后重驱动。
- **WP3**：本地发行入口——可选包 `@agentclientprotocol/codex-acp@2.18.0`、`claude-agent-acp@0.119.2` 经 `optionalDependencies` 精确引入，经 bin 契约校验后解析，不执行探测。catalog 回落为稳定 `command`/`args`（不再持久化 `process.execPath` 与 `node_modules` 路径），`path` 仅展示用，启动时由 `resolveHarnessLaunch` 重解析。`dsh-ear/contracts` 新增 type-only export；独立消费者编译验证通过（`skipLibCheck: false`）。初始化探针（macOS 隔离环境，仅 `initialize`，详见 `docs/reference/agent-compatibility-matrix.md` §6）：codex-acp 2.18.0 与 claude-agent-acp 0.119.2 均 initialize PASS，通告 `sessionCapabilities.systemPrompt`；按 SDK v1 类型 `mode.override` 是基线 append 之外的附加模式。两个厂商均未实际验证注入行为；Claude 的 `override` 模式从未被使用。全部其余操作与其余平台 `NOT_RUN`。已知限制：本批证据限 macOS；Windows/Linux 未验证。
- **WP4**：协商式 instructions（`systemPrompt: {mode:'append'}`，仅协商到 `systemPrompt` 时发送，仅持久化版本、live 私有副本比对，冷挂错版本 `CONFLICT`）、`prepareTools` 窗口（失败清理 provisional + `sessionEnded`，无 exposure port 时 `UNSUPPORTED`）、`requestCancel`/`cancel` 分离与执行边界（`idle`/`running`/`cancel-requested`/`confirmed`/`unknown`，force-close/掉线 `unknown`、真实 ack `confirmed`）、`usageReporting` 仅在实际 `usage.reported` 后声明、`manageCache` 恒 `UNSUPPORTED`。
- **WP5**：独立消费者经脚本化子进程 `packages/adapter-acp/test/fixtures/fixture-agent.mjs`（**真实 ACP stdio** + 回环 HTTP MCP 端点，默认 `http:true`）跑通首轮工具调用、事件、取消、下一轮、重启恢复与撤权拒绝：`tests/integration/runtime-consumer.spec.ts` 4/4（`vitest.host.config.ts`）。**这不是真实厂商 Codex**：重启恢复场景冷启动的是 RuntimeService（共享 `InMemoryBindingStore` + 磁盘持久 fixture 会话），非完整宿主重启。限制：脚本化协议车道仅覆盖所列场景；付费调用未触发；CI 证据无。
- **主门禁**：`pnpm install --frozen-lockfile` ✓、`compat:check`（rc.1–5 一致，pin rc.5）✓、`verify:all` 全绿（lint/format/typecheck/arch/build、coverage 861 passed/1 skipped、smoke 17/0、pack:check 46 成员、`smoke:packed`、docs:check）、`test:host` **50 passed/4 skipped**、`test:e2e` **12 passed**（native-switch promotion `{frames:27, blank:0, duplicate:0, replacements:1, draft:'unsent'}`、total `{frames:135, replacements:2, draft:'unsent'}`）。
- **修复记录**：提交前复查暴露两处回归——(a) `pendingCreates` 隐藏 provisional create 后，tool-authority 泄漏测试的 `getSession` 等待失效，改为在 create 请求上挂 `prepareTools` 钩子（provisional 注册后、native connect 前由服务调用）确定性 attach；(b) drain 循环无条件回放被吞 kick 会让 `detach()` 期间的队列自动重挂（`starting`），改为按外部结算序号区分「结算前吞的 kick（过期，等下一次 submit）」与「结算后到达的 kick（真实需求，回放）」——`session.spec.ts`/`session-resume.spec.ts`/`tool-authority.spec.ts` 全绿。

## PR #2 回归与发行验证

- [首次 CI](https://github.com/cherrchen/dsh-ear/actions/runs/51601832608) 的 rc.1–5 版本矩阵及 macOS 宿主和浏览器测试通过。Ubuntu 在优雅重启后的第二轮等待 idle 超时，未进入浏览器测试。原测试只等宿主 running，无法证明 ACP 已处理首轮输入。改为等待实时 `message.delta` 并确认仍在运行后关机，保留原超时和恢复断言。macOS 生命周期测试 6/6 通过，Ubuntu 结果以新提交的 CI 为准。
- WP3 的[初始化探针](../../reference/agent-compatibility-matrix.md)已接入独立的三平台 CI 任务。macOS arm64 本地复测 2/2 通过。探针只覆盖初始化，Codex 和 Claude 的真实会话仍未执行。
- 本次 macOS 宿主回归 54/54，原有测试因 PATH 内存在 Devin、agy 和 OpenCode 自动执行了四个真实用例，费用未知。宿主测试现沿用验证脚本的 `EAR_REAL_AGENTS` [显式名单](../../development/verification-strategy.md)，默认跳过真实调用。
