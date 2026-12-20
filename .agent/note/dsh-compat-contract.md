<div align="center">

# Agent Note：DSH 兼容性契约

中文 | [English](./dsh-compat-contract.en.md)

</div>

本仓库把“本插件支持哪些上游版本”做成了代码契约。后续 Agent 在本仓库工作时，这份笔记记下最容易踩的几个坑。

## 唯一真源

`packages/plugin/src/compat/dsh-version.ts` 的 `SUPPORTED_DSH_RELEASES`。它、每个 `@deepseek-ai/dsh*` 的 `peerDependencies`（`a || b` 精确或）、`devDependencies` 的开发 pin、以及 `node_modules` 实际安装的树，**四处必须一致**；`pnpm compat:check`（`packages/plugin/scripts/check-dsh-compat.mjs`）在漂移时失败，CI 把它放在 lint 之前。

## 门禁对测试的影响

`dsh-ear-compat` 行在 `packages/plugin/cordis.patch.yml` 中排第一；`dsh-ear-service` 行 `inject: ['externalAgentRuntimeCompat']`。cordis 不启动 injected service 缺失的行——所以判定失败时服务行不存在，组合退化为“未安装本插件”。在测试里 mount 被门禁的行之前，必须先 `await mountCompat(ctx)`（`packages/plugin/test/support/compat.ts`），否则会得到 `ctx.get('…')` 为 `undefined` 的误导性报错——那是门禁在工作，不是 bug。

## 适配层规则

- 版本差异只放 `packages/plugin/src/compat/`；业务代码不做版本判断。
- 探测**结构**不比版本字符串：哪个导出存在、返回值是否 thenable、方法名是什么。
- 可选包分两类：`RUNTIME_OPTIONAL_PACKAGES`（本插件运行时真正 `import()` 的，checkout 私有树内副本也作证）与 `HOST_SERVICE_PACKAGES`（只作宿主服务/类型消费的，只有落在本仓库私有树之外的副本才作证——workspace 下 dev 副本解析到根 `node_modules/.pnpm`，边界按 `pnpm-workspace.yaml` 向上找到的仓库根判定）。把宿主服务包误判成作证源，会让 `link:` 安装把宿主版本判成 `mixed`（本仓库自己的 devDependencies 被误读成宿主的版本）。
- 可选 peer 只能动态 `import()`，不能静态值导入；“包没装”与“包装了但求值失败”是两个诊断，不可合一。

## 0.3.0 迁移教训（2026-12-20，ADR-0013）

- **Session 生命周期接缝整体搬迁**：`SessionPreparation` / `appendPluginRecord` / `pluginRecordOf` 在 `@deepseek-ai/dsh-session-store`；`sessions.prepare` 签名变为 `prepare(data, { mode })`，`data` 来自 `@deepseek-ai/dsh-session-data` 的 `ctx.sessionData.create/open`。写所有权、持久日志读取、崩溃修复（interrupted closers 追加）全部内收进 `sessionData.open(write)`——不要再自己调用 `interruptedTurnClosers`；`data.flush()` 必须在 `sessions.enter` 之前（enter 之后持久化后端直接收 live 事件，flush 会写重）。
- **inbox claim 在 `step/start` 才结算**：只写 `turn/start` 不写 `step/start` 的会话，崩溃恢复后队列输入会被重复驱动；被修复关闭的未开 step 的 claim 要显式恢复（`restoreInterruptedClaims`），否则输入被吞。改 inbox/turn 逻辑时对照上游 `dsh-agent` 的 inbox 投影语义。
- **Remote 方法里的 `this.ctx` 可能是调用方 shadow**：Typert 远程调用派生的 Context 会遮蔽注入面（上游注释一直如此，0.3.0 组合下真实触发 `gateway/internal`）。需要访问宿主服务的方法必须用**构造期捕获**的 context（本仓库模式：`private readonly hostCtx`），不要用 `this.ctx`。
- **`dsh-session-store` / `dsh-session-data` 是 0.3.0 起的必需包**（`REQUIRED_CORE_PACKAGES`）：缺失判 `incomplete`，升级矩阵时二者必须同步进 peer/dev pin。
- **持久化后端反向降为可选**：0.3.0 起服务 inject `sessionData` 而非 `sessionPersistence`——无后端组合是合法 memory-only 模式（创建可用、resume fail-closed），`dsh-session-persistence` 因此从 `REQUIRED_CORE_PACKAGES` 移入 optional/host-service。判断某包归属时看**消费方式**（inject/get 宿主服务 vs 结构必需），不要沿用旧分类。
- **冷读 list 的投影值是缓存背书、容忍陈旧**：`sessionQuery.list` 的零 I/O 冷读直接服务 `session-projection-cache` 最后落盘的检查点行——所有写路径（含创建、`turn/end`、dispose 三个强制写点）都是 fail-soft，行缺失时 `blank` 回落 `?? false`。同一份日志在不同主机时序下冷读 list 的 `blank` 可以是 true 也可以是 false，这不是回归。测试要断言投影语义必须走**精确读路径**（`sc.projections` / observation，折叠日志本身、缓存只当 fold 捷径），不能断言冷读 list 行；live 会话的 list 行走内存精确折叠，不受此限。
- **浏览器 launch-token 入口改为 `webserver/entry-url` 收集器**：`connection.authenticatedUrl` 在 0.3.0 退役；launch URL 由 `dsh-host-authentication-token` 通过该事件贡献（label `dsh web`），浏览器打开 `<origin>/?token=…` 后 index 路由把 token 换成签名会话 cookie 并重定向。任何需要"像浏览器一样"进入 web 应用的测试/脚本都必须经此收集器铸 URL（参照 `tests/e2e/support.ts` 的 `appUrl`），不要再找 `connection` 服务。
- **`turn.ended` 只对"已开始的 turn"有保证**：排队但从未启动的输入——lazy re-attach 窗口里 driver 在 attach 完成前 submit，core runtime 返回 `disposition: 'queued'`（无 `turnId`），等 attach 完成后才 drain——在 dispose 时被 `cancel({ clearQueue: true })` 直接丢弃，**永远不会产生 `turn.ended`**；dispose 路径对它无条件等待就是把 teardown 锁死（host 进程不退出、e2e 600s 超时力杀）。正确切分：receipt 带 `turnId`（已开始）或 runtime state 为 `running` 时等待——上游 `finishTurn` 是所有已开始 turn 的唯一发射点，取消/完成/失败/进程退出全覆盖——否则以 `cancelled` 逃逸，把 submit 时乐观写入的幻影 `turn/start` 如实闭合为 aborted（输入确实没跑成）。配套语义：runtime state `starting` 是 **attach 进行中**（session 级），不是 turn 启动中，不要按字面想当然；turn 的 abort cause 属于宿主 turn，host turn 开放即应记录，不要拿 runtime state 当门槛。测试侧配套教训：重开的历史已渲染过同样的文本时，`.last()` 立即命中旧节点、断言空转，shutdown 必然和 lazy re-attach 抢跑——要等确切属于新 turn 的第 N 份渲染（`.nth(1)`）。已知残余边例（未修）：非 dispose 的用户 cancel 落在同一 attach 窗口且清掉了 runtime 队列时，driver 等待的 turn end 同样永远不会来——修复方向相同（逃逸 + cancel 须覆盖所有非终态），但改 cancel 语义面广，留给独立跟进。

## 升级车道

`upgrade.yml` 按周在候选版本上跑完整矩阵，环境变量 `DSH_EAR_COMPAT=warn`：

- **唯一合法调用者是升级车道**。生产部署、用户文档、让红灯变绿的捷径——都不是。
- warn 只放宽 `unsupported`；`mixed` / `incomplete` 依旧 fail-closed。
- 绿灯是“该候选可以被支持”的证据，不是授权。提升 = 人工改 `SUPPORTED_DSH_RELEASES` + `peerDependencies` + 评审提交。

本地复现：`node scripts/upgrade-dsh.mjs <版本>`（改 pin）→ `pnpm install --no-frozen-lockfile --config.minimumReleaseAge=0` → `DSH_EAR_COMPAT=warn pnpm verify:all` → `git checkout -- package.json pnpm-workspace.yaml pnpm-lock.yaml` 恢复。**注意**：恢复命令把那三个文件整体回滚到 HEAD——在跑升级探测之前先 commit 或 stash 未提交的 manifest 改动。

## 容易踩的安静坑

- **`pnpm verify:all` 不含 `compat:check`**：故意的，升级车道要在未列入的版本上跑完整矩阵。CI 把它单独放在 lint 之前；本机验证契约完整性时单独跑 `pnpm compat:check`。
- **`pnpm test` 依赖 `pnpm build`**：`packages/plugin/test/client-bundle.spec.ts` 断言的是 `packages/plugin/lib/client.js` 制品字节；`lib/` 不进 git，干净检出必须先 build。
- **cordis 版本跟着 dsh 走**：`upgrade-dsh.mjs` 会把 cordis 开发 pin 同步重指到候选 `dsh` 声明的范围下限——树里留两份 cordis 会让模块局部 Symbol 对不上，工具调度静默失效。
- **client 锚点行必须挂裸包名**：`dsh-ear-client` 的 `name` 是 `dsh-ear`（不是子路径），上游 client 图只从裸包名行读 `dsh.client`。机制见[故障排查](../../docs/troubleshooting/client-bundle-not-in-boot-graph.md)。
- **受限依赖单独登记**：上游公开导出但使用策略受限的符号（当前仅 `appendPluginRecord`，见 ADR-0007/ADR-0002 受限依赖清单）只允许在登记的单一模块内调用；升级 smoke 必须覆盖该路径，退回方案写在清单里。
