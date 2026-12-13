# host 集成车道重启抖动：跨 boot 存活的进程级 fail-loud 处理器

## 症状

- `pnpm test:host`（真实 DSH host 集成车道）在 Linux CI（ubuntu-latest）上偶发失败，macOS 本地稳定通过。
- 失败日志依次出现两行：
  - `dsh: fatal uncaught exception: Error: process.exit unexpectedly called with "0"`，栈顶指向 `@deepseek-ai/dsh/lib/profile-boot-*.js:50`（一个 `Timeout` 回调内）；
  - `dsh: fatal load failure: Error: process.exit unexpectedly called with "1"`；
- 随后 `tests/integration/dsh-host.spec.ts` 的 `restart: lazy re-registration, same-session resume, and fail-closed veto` 在第二个 host 启动后抛 `TypeError: Cannot read properties of undefined (reading 'get')`（`agents(ctx).get(...)` 处）——第二个 host 的 ctx 已被销毁。

## 根本原因

每次 `runProfile`（`@deepseek-ai/dsh` 的 `lib/profile-boot-*.js`）都会在**进程全局**注册一次性钩子，且从不卸载：

1. `createProcessShutdown(dispose)`（`PROCESS_SHUTDOWN_TIMEOUT_MS = 5e3`）在 `shutdown(code)` 时布防一个 5 秒强退定时器；超时未 dispose 完就调用 `process.exit(code)`（约 22–58 行）。
2. `process.on("SIGTERM"/"SIGINT")` 与 `installFailLoud(NAME, process, release)`（约 291–299 行）注册 `uncaughtException`/`unhandledRejection` 处理器；`installFailLoud` 返回的 `uninstall` 没有被调用方使用（`@deepseek-ai/dsh-app-boot` `lib/index.js` 约 4983–5020 行），处理器随 host 一直存活，多个 boot 逐次叠加。
3. fail-loud 的 `release` 钩子执行 `app.current?.fiber.dispose()`，其中 `app` 是**每次 `runProfile` 各自持有**的对象（约 270、314、324 行）——也就是说，最后一次 boot 注册的处理器销毁的是**最新 host 自己**的 ctx。

在 vitest worker 里 `process.exit` 被打桩为抛 `Error: process.exit unexpectedly called with "<code>"`。于是因果链是：

1. restart 用例 `await hosts[0].shutdown.shutdown(0)`；host1 的 dispose 超过 5 秒（Linux 负载下的 ubuntu-latest 容易跨过该阈值，macOS 通常不会）→ 强退定时器触发 `process.exit(0)` → 打桩抛错 → Timer 回调内变成 `uncaughtException`。
2. host1 的 `onException` 打出 `fatal uncaught exception ... "0"` 并进入 release；`proc.exit(1)` 再次被打桩抛错 → 该 async IIFE 产生 `unhandledRejection`。
3. 若此刻 host2 的 `installFailLoud` 已注册（dispose 完成后 `shutdown` 的 await 才返回，随即 `bootHost()` 进入 `runProfile`），host2 的 `onRejection` 以 `fatal load failure` 名义接管，release 钩子 dispose 掉 `app2.current.fiber`——**正在启动中的 host2 的 ctx 被销毁**，`agents(ctx)` 随之变成 undefined。
4. `shutdown.shutdown(0)` 的 `pending` 在 dispose 完成后正常 resolve（`forceExited` 已置位，`completeOnce` 早退），测试继续走 `bootHost()`，但 ctx 已死 → `TypeError`。

Linux 专属的原因是：只有 dispose 时长超过 5 秒宽限期，强退定时器才会开火；而且 stray rejection 还必须落在 host2 处理器已注册的窗口内——两个条件同时满足的概率很低，所以是典型的偶发抖动。

## 诊断方法

1. CI 失败日志里 `dsh: fatal uncaught exception ... called with "0"` 与 `dsh: fatal load failure ... called with "1"` 成对出现，且栈顶在 `profile-boot-*.js` 的 Timeout 回调——即"强退定时器的 `process.exit` 被 vitest 打桩抛出"的指纹。
2. 读 `@deepseek-ai/dsh` `lib/profile-boot-*.js`：确认 `PROCESS_SHUTDOWN_TIMEOUT_MS`、`createProcessShutdown` 的定时器、`installFailLoud` 调用点与 `app.current` 赋值点；读 `@deepseek-ai/dsh-app-boot` `lib/index.js` 的 `installFailLoud` 确认处理器注册/卸载语义。
3. 注意 `installFailLoud` 返回的 uninstall 在宿主侧无人调用——这是上游设计（真实 CLI 进程退出即清理），进程内复用 `runProfile` 的车道必须自己清理。

## 已验证的解决方案

修复在本仓测试支撑层 `tests/integration/support/host.ts`（不改上游）：

1. `bootWebHost` 在 `runProfile` 前快照 `uncaughtException`/`unhandledRejection`/`SIGTERM`/`SIGINT` 四个事件的现有监听，boot 落定后（`finally`）精确移除本次 boot 新增的监听——进程级钩子只在该 host 自己的启动窗口内有效，不再跨 host 存活；vitest 自身的处理器不受影响，真实未捕获异常会照常被报告而不是被悄悄 dispose 掉 ctx。
2. 返回的 `shutdown.shutdown(code)` 在 await 期间把 `process.exit` 替换为记录器：5 秒强退定时器的 `process.exit(0)` 被记录而不抛出 → 不再产生 `uncaughtException` → 不再触发 fail-loud 级联；dispose 仍跑完，await 正常返回（真正的 quiescence），若记录到强退则打 `[host-it]` 警告（说明 dispose 超过了 5 秒宽限，值得关注但不是抖动）。

效果：restart 场景等待的是 dispose promise 的真实完成，而不是依赖"定时器碰巧没开火"；断言未削弱、未加重试。验证：`pnpm test:host` 两轮全绿（10 文件 / 36 用例），`tests/integration/dsh-host.spec.ts` 整文件连跑 5 次全绿（11/11，含 restart 用例）。
