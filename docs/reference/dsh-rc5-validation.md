# DSH 0.3.0-rc.5 候选验证

基线 `7477b5b024f36c134e589df2694297048bf7e2b1`，Node `24.22.3`、pnpm `11.25.0`。本文只记录验证证据，支持范围仍以[兼容性契约](../decisions/ADR-0001-dsh-compat-contract.md)为准。

## 发布物接缝

用 `pnpm view @deepseek-ai/<包名>@<版本> exports --json` 分别查询 `0.3.0-rc.4` 与 `0.3.0-rc.5`。以下六包的 `exports` 映射逐包相同，根入口均指向 `./lib/index.js` 和 `./lib/types/index.d.ts`：

- `dsh-agent` 保留 `./types`；`dsh-session-data` 和 `dsh-session-store` 保留根入口。
- `dsh-api-session-controller` 保留 `./client`、`./remote`、`./typert` 和 `./remote-events`。
- `dsh-tools` 保留 `./pipeline`；`dsh-client-ui-chat` 保留 `./client`。

`pnpm view @deepseek-ai/dsh@<版本> dependencies --json` 显示两版均要求 `@deepseek-ai/cordis` 为 `~4.2.1`。以上仅证明清单层面的入口和范围，不能证明类型签名、实现或运行时行为相同。

## 验证结果（2026-12-24，实测）

隔离树内按下方脚本复现，结论如下：

- **解析树差分**：逐一比较全部直接解析的 `@deepseek-ai/dsh*` 包的 `lib/**/*.js` 与 `.d.ts`（rc.4 vs rc.5），唯一差异是 sidebar 的 `localBuildVersion`：`0.3.0-rc.4-63fc956` → `0.3.0-rc.5-2166715`。
- **候选 rc.5**（隔离副本，`DSH_EAR_COMPAT=warn` 仅用于该车道）：`pnpm verify:all` **820 passed / 1 skipped**；`pnpm test:host` **46 passed / 4 skipped**——均在正式提升（加入 `SUPPORTED_DSH_RELEASES`）之前取得。
- **升级脚本修正**：早期 `scripts/upgrade-dsh.mjs` 只改 plugin 包的 dev pin，不改私有 adapter 包的 dev pin，会造成混合类型版本；现脚本对已私有化的 adapter dev pin 一并重指，peer 范围保持不变。

**验证边界**：以上为 macOS 单机证据；未覆盖 Windows/Linux、CI、付费调用，也不包含整体 UI 连续性的推断。

## 隔离复现

在上述基线的仓库根目录执行，且**当前树的源码须已提交**——`git archive HEAD` 只取已跟踪的提交内容，未提交改动不会进入隔离树。按[升级工作流](../../.github/workflows/upgrade.yml)`DSH_EAR_COMPAT=warn` 只用于**尚未提升的历史候选**车道（rc.5 已正式提升，不再需要 warn）。根包的 `verify:all` 不含 Host 或 E2E，须另跑；先备好 Playwright Chromium。使用隔离 PATH（只含 node、pnpm 与系统目录），并用下方守卫确认 `devin`/`agy`/`opencode` 等真实 Agent 二进制不可见；环境不得含真实 Agent 凭据。

```bash
set -eo pipefail
mkdir -p artifacts
root=$(mktemp -d "$PWD/artifacts/wp1.XXXXXX")
# 隔离 PATH：只含 node、pnpm 与系统目录，不带任何真实 Agent 二进制。
export PATH="$(dirname "$(which node)"):$(dirname "$(which pnpm)"):/usr/bin:/bin:/usr/sbin:/sbin"
for cmd in devin agy opencode; do
  if command -v "$cmd"; then
    echo "real agent binary visible: $cmd" >&2
    exit 1
  fi
done
for rc in 5 1 2 3 4; do
  tree="$root/rc$rc"
  mkdir "$tree"
  git archive HEAD | tar -xf - -C "$tree"
  (
    cd "$tree"
    git init -q # oxlint 等工具按 git 根解析
    unset DSH_EAR_COMPAT DEEPSEEK_API_KEY DEEPSEEK_KEY DSH_DEEPSEEK_API_KEY
    export CI=true FORCE_COLOR=0 TERM=dumb DSH_TELEMETRY_DISABLED=1
    export DSH_HOME="$root/home$rc"
    mkdir "$DSH_HOME"
    node scripts/upgrade-dsh.mjs "0.3.0-rc.$rc"
    echo 'minimumReleaseAge: 0' >> pnpm-workspace.yaml
    pnpm install --no-frozen-lockfile
    node scripts/upgrade-dsh.mjs --print-installed
    pnpm compat:check
    if [ "$rc" = 5 ]; then
      pnpm verify:all
      pnpm test:host
      pnpm test:e2e
    else
      pnpm build
      pnpm exec vitest run packages/plugin/test/compat.spec.ts packages/adapter-dsh/test/unit/native-service.spec.ts
      pnpm exec vitest run --config vitest.host.config.ts tests/integration/dsh-host-{native-model,lifecycle,tools,api}.spec.ts tests/integration/runtime-consumer.spec.ts
    fi
  ) 2>&1 | tee "$root/rc$rc.log"
done
```
