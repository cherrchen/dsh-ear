# 发版流程（Release Workflow）

本文档描述从版本号变更到 npm 发布与 GitHub Release 的完整流程。构建、测试与冒烟的细节见 [plugin-development-workflow.md](./plugin-development-workflow.md)，本文不重复。

## 发版模型

**手动打 tag 触发**：准备（同步发布状态文档 + 写 CHANGELOG）→ 版本号由 `scripts/bump-version.mjs` 写入 `package.json` → 打上 `v<version>` 标签并推送 → GitHub Actions 完成其余一切：

```text
# ① 准备：改文档与 CHANGELOG，提交
pnpm release patch --tag   # ② 改版本号 → commit → tag v<version>
git push origin main
# 等待该提交的 CI 全部通过，再推送标签
git push origin vX.Y.Z
        ↓ 触发 .github/workflows/release.yml
verify（push：标签=main 顶端且该提交 CI 通过；recovery：标签∈main 祖先且该提交 CI 成功）
  → publish（scripts/release-plan.mjs 按 npm/GitHub 现状补全缺失制品）
```

## 发版前的准备

发版由 tag 触发，所以一切准备都发生在打 tag **之前**，先推送版本提交，确认 CI 通过后再推送标签：

1. **同步发布状态文档**。发布状态的唯一真源是[路线图 §进度总账](../roadmap/README.md#进度总账)，先把那里从"未发版"改成"随 `vX.Y.Z` 发版"；README 的支持版本说明与 `docs/` 下各 README 的版本句随之对齐。发版后**不要**再回头补这些句子，否则 tag 指向的树与它自己的文档不一致。
2. **写 CHANGELOG 条目**。在 [`CHANGELOG.md`](../../CHANGELOG.md)（英文对应 [`CHANGELOG.en.md`](../../CHANGELOG.en.md)）中新增 `## [X.Y.Z] - YYYY-MM-DD`，按 Added / Changed / Fixed 归类**使用者可见**的变更，不兼容变更单独成段写在最前；末尾的比较链接要指向新 tag。中英两份必须同批更新——它们是同一份逻辑文档，中文为准。
3. **本地跑一遍与 CI 相同的完整门禁**（见文末「验证」），全绿之后才进入 bump。

CHANGELOG 与 GitHub Release 正文的分工是刻意的，不要用其中一个替代另一个：CHANGELOG 是人工整理、跨版本累积的对外变更记录，随仓库与 npm 包一起发布；Release 正文由 `scripts/release-notes.mjs` 从 commit 历史生成，是同一版本的原始清单。

## 一次性配置

- **包名可用**：发布包是**无 scope** 的 `dsh-ear`（`packages/plugin/package.json`）。npm 上该名字必须未被占用，且你有发布权限；scope 注册一节不再适用。
- **Trusted publishing（OIDC）**：包在 npm 上存在后，在其 Publish settings → Trusted publisher 中登记本仓库与 `release.yml`。此后发布凭 GitHub Actions 的 OIDC 身份完成（`id-token: write` 权限），仓库不保存任何 npm 凭证，也无需配置 Secret。若在 npm 侧登记了 environment 名，还需给 publish job 声明同名 `environment:`。

## 版本号变更：`scripts/bump-version.mjs`

通过 `pnpm release` 调用（等价于 `node scripts/bump-version.mjs`）：

```sh
pnpm release patch                 # 0.1.0 -> 0.1.1
pnpm release minor                 # 0.1.0 -> 0.2.0
pnpm release major                 # 1.0.0
pnpm release 1.2.3                 # 直接指定版本
pnpm release prerelease --pre rc   # 0.2.0 -> 0.2.0-rc.1（再跑一次 rc.2、rc.3…）
```

行为：

- 默认只改写 `package.json` 的 `version`（保持文件其余部分逐字节不变），打印 `旧版本 -> 新版本`；
- `--tag`：改完后把 `package.json` 单独提交（`chore(release): v<version>`）并打 annotated tag `v<version>`。改写前若有任何已跟踪文件改动（包括插件 manifest）或该 tag 已存在，脚本拒绝执行——发版提交不允许夹带无关变更。

## Release Note：`scripts/release-notes.mjs`

```sh
node scripts/release-notes.mjs v0.1.0   # 本地预览，输出 markdown
```

读取 `git log <上一tag>..<当前tag>`，按 conventional commits 分类（Features / Bug Fixes / Improvements / Documentation / Other Changes），每条附 commit 链接；首个版本无上一 tag 时输出全部历史。发版 tag 必须在本地存在（`--tag` 打出的 tag 天然满足）。workflow 内的 GitHub Release 正文即由该脚本生成。

## Tag 规范与版本一致性

- tag 形如 `v0.1.0`，必须等于 `v` + **`packages/plugin/package.json`** 的 `version`（`scripts/bump-version.mjs` 只改这一个 manifest）。`release.yml` 在 publish 前强制校验，不一致直接失败——tag 与包内容永不错位。
- 先推送 main，等版本提交的 CI 通过后，再单独推送标签。

## `release.yml` 流程

`release.yml` 有两种触发方式：推送 `v*` 标签（正常发版，`push` 模式）与 `workflow_dispatch` 指定一个已存在的标签（恢复发版，`recovery` 模式）。两种模式共用同一条 verify → publish 流水线，差异只在准入条件与 publish 的补全策略；同一标签的发布串行执行。

1. **verify** 输出 `sha`（标签指向的提交，annotated tag 会被剥壳）与 `mode`：
   - `push`：标签提交、工作流提交和 `main` 顶端必须一致；只接受同仓库、同一 SHA、`main` 分支、`push` 事件的 `ci.yml` 运行，仍在执行则等待（上限约 3 小时）。分支前进、无匹配运行或结论不是 `success` 都会阻止发布。CI 的 `gate` 要求全部验证与宿主测试成功。
   - `recovery`：标签必须存在且形如 `vX.Y.Z`；其提交必须是当前 `main` 的祖先或相同提交（`compare` 状态为 `ahead`/`identical`）；该提交在 `main` 上的 `ci.yml` push 运行必须已完成且成功（通常早已结束，短轮询确认，上限约 30 分钟）。
2. **publish**（`needs: verify`，ubuntu-latest）先检出**标签提交**——恢复模式不会检出 dispatch 的 ref——再校验 tag 与 **`packages/plugin/package.json`** 的 `version` 一致（发布版本的唯一载体；根 `package.json` 是私有 workspace 根，不参与发版）。随后 `scripts/release-plan.mjs` 读取 npm 与 GitHub 的现状，输出动作计划，workflow 按计划执行：
   - `npm=publish`（仅 push 且 npm 尚无该版本）：`pnpm install --frozen-lockfile && pnpm build`（`lib/` 不进 git，tarball 必须现构建；client 制品须在 pack 前就绪），`pnpm --filter dsh-ear pack --pack-destination "$GITHUB_WORKSPACE/dist"` 生成唯一 tarball（插件的 prepack 从根目录同步双语 CHANGELOG，自动转换仓库文档链接，生成副本不提交），`node packages/plugin/scripts/check-pack.mjs "$tarball"` 校验包名、版本、必备文件、exports、patch 行和共享 chunk，然后 `npm publish "$TARBALL" --access public --provenance` 用 npm trusted publishing 发布同一文件；
   - `npm=reuse`（npm 已有该版本，push 重跑与 recovery 都走这里）：不再构建、不再发布，从 `registry.npmjs.org` 下载 `dsh-ear-<version>.tgz`，用 `npm view` 读到的注册表 `dist.integrity` 做 SHA-512 校验，再跑同一个 `check-pack.mjs`；
   - `release=create|upload-asset|none`：GitHub Release 缺失则 `gh release create`（附 tarball 与 `scripts/release-notes.mjs` 生成的说明，该脚本读 `git log <上一tag>..<当前tag>` 按 conventional commits 分类），存在但缺 tarball 资产则 `gh release upload`，已完整则跳过。
   - 计划不可行时直接失败：recovery 模式下 npm 尚无该版本（即从未成功发布过）会报错；此时不要重打或移动 tag，应回到最初 tag push 触发的 release 运行，重新运行失败的 publish job，让 workflow 保持 push 模式完成首次发布。

## 恢复发布

先按 npm 状态区分两类失败：

- **首次 npm publish 尚未成功**（npm 无该版本；典型如 OIDC 配置、权限或 pack 阶段失败）：不能用 `workflow_dispatch` recovery。回到最初 tag push 触发的 release run，用 GitHub Actions 的 **Re-run failed jobs** 或 `gh run rerun <run-id> --failed` 重新运行失败 job。重跑保留原 push 事件与 push 模式，因此 `release-plan.mjs` 会允许首次发布；不要删除、重打或移动 tag。
- **npm 已有该版本，但 GitHub Release 或 tarball 资产缺失**（runner 被取消、Release 创建失败、资产上传中断等）：用 `workflow_dispatch` 对同一标签重跑，补全剩余制品：

```sh
gh workflow run release.yml -f tag=vX.Y.Z
```

保证：

- **不移动标签**：verify 只读校验，标签提交必须仍是 `main` 祖先（或相同提交）且其 main CI 已成功；publish 检出的是标签提交本身，与 dispatch 时的分支无关；
- **不重复发布**：npm 已有该版本时一律复用注册表归档——`dist.integrity` 校验加 `check-pack.mjs` 复检——`npm publish` 只在 push 模式且 npm 缺版本时执行；
- **只补缺失部分**：GitHub Release 缺失才创建、缺 tarball 资产才上传、两边都齐了整个运行就是 no-op；
- **失败即停**：npm 尚无该版本的 recovery 直接失败，不会把恢复变成首次发布。

首发 `0.0.1` 即按此路径恢复：npm 归档已存在（其来源证明指向首次运行的工作流提交）而 GitHub Release 缺失，`gh workflow run release.yml -f tag=v0.0.1` 会下载注册表 tarball、校验完整性、创建 Release 并附上资产。[可信发布者](https://docs.npmjs.com/trusted-publishers/)由包维护者在 npm 侧登记，工作流只使用 OIDC，无静态令牌回退。

## 验证

- 本地执行 `pnpm compat:check && pnpm verify:all`，另跑 `pnpm test`、`pnpm test:host` 与 `pnpm test:e2e`。跨平台结果以 CI 为准。
- 打 tag 前确认：`package.json` 的 `version`、CHANGELOG 的新条目（中英两份）与即将打出的 tag 三者指的是同一个版本。
- 发版完成后到 [npmjs 包页面](https://www.npmjs.com/package/dsh-ear) 与 GitHub Releases 页面确认版本、附件与 Release Note。
