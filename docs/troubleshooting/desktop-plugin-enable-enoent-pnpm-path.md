# 桌面端启用插件失败：ENOENT lstat `profiles/*/node_modules/.pnpm/...`

## 症状

在 DeepSeek Harness 桌面应用里启用本插件（Settings → 插件 → dsh-ear）时，界面提示：

```text
启用失败：dsh: warning: 3 entries did not activate
  dsh-ear-compat (dsh-ear/compat): failed to import: Error: ENOENT: no such file or directory,
  lstat '/Users/<user>/.dsh/profiles/desktop/node_modules/.pnpm/@deepseek-ai+cordis@4.1.0_<peer后缀>'
  …（dsh-ear/service、dsh-ear 同样报错）
```

三个失败行都指向同一个**不存在的 pnpm 虚拟存储目录**（`.pnpm/<包名>@<版本>_<peer后缀>`），而不是「找不到模块」或版本不兼容。

## 根本原因

**安装形态与 profile 的 pnpm 布局不匹配**：桌面 profile 把插件注册成 pnpm `link:` 依赖，指向本仓库的 workspace 包（`packages/plugin`）。

已核实的事实：

1. `~/.dsh/profiles/desktop/pnpm-workspace.yaml` 是 `nodeLinker: hoisted` + `autoInstallPeers: false`，profile 的 `node_modules/.pnpm/` 里**只有 `lock.yaml`**（hoisted 布局不会生成虚拟存储目录）。
2. profile 的 `package.json` 里是 `"dsh-ear": "link:/…/packages/plugin"`；pnpm 安装日志明确警告：
   `The linked in dependency will not resolve the peer dependencies from the target node_modules.`
3. 报错路径中的虚拟目录名（`@deepseek-ai+cordis@4.1.0_…`）**只存在于本仓库根 `node_modules/.pnpm/`**，是 workspace 内 pnpm 隔离布局的产物；桌面 profile 从来没有这个目录。
4. 把 profile 复制到临时 `$DSH_HOME`、把 `dsh-ear` 加回 bundles，再用**应用自带的 dsh runtime**（`DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`）冷启动：**插件三个行都能正常加载**，无 ENOENT。说明插件产物本身没问题，问题出在**桌面应用「启用」时的安装/解析状态**。

机制：插件对 host 包（`@deepseek-ai/cordis`、`@deepseek-ai/dsh-*`）只有 **peerDependency**。`link:` 安装不会为 profile 安装这些 peer，桌面 Host 的 profile resolver 在处理「链接到 profile 外部的包」时，把链接包里 pnpm 虚拟存储的相对路径当成了 profile 侧的路径（`profiles/desktop/node_modules/.pnpm/<virtual>`）去 `realpath`；该目录不存在，于是导入 `dsh-ear/compat`（静态 import `@deepseek-ai/cordis`）直接失败。`link:` 是唯一已知会触发这种「workspace 私有布局泄漏到 profile」的安装形态。

## 诊断

1. 看 profile 安装形态：

```bash
cat ~/.dsh/profiles/desktop/package.json        # 是否 "dsh-ear": "link:..."
cat ~/.dsh/profiles/desktop/pnpm-workspace.yaml # nodeLinker: hoisted
ls ~/.dsh/profiles/desktop/node_modules/.pnpm    # 正常应只有 lock.yaml
```

2. 看 pnpm 安装日志：`~/.dsh/profiles/desktop/.plugin-manager/logs/operation-*/pnpm.log`，确认有 `pnpm linked` + peer 警告。
3. 冷启动验证（不改用户 home）：

```bash
mkdir -p /tmp/dsh-home/profiles
cp -R ~/.dsh/profiles/desktop /tmp/dsh-home/profiles/repro
# 把 dsh-ear 加回 /tmp/dsh-home/profiles/repro/package.json 的 dsh.profile.bundles
DSH_HOME=/tmp/dsh-home '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' --profile repro --no-open --port 0
```

若冷启动成功而 GUI 启用失败，即可确认是安装/运行状态而非插件代码问题。

## 已验证的解决方案

1. 先在应用里**卸载** dsh-ear（确认 `profiles/desktop/package.json` 的 `link:` 依赖和 `bundles` 里的 `dsh-ear` 都已移除）。
2. 改用**打包产物**安装，不要用 `link:`：

```bash
pnpm build
pnpm --filter dsh-ear pack          # 生成 dsh-ear-0.0.1.tgz
```

然后通过应用插件页的「从本地/文件安装」选择该 tgz；若界面只接受 registry spec，先发布（或使用部署方提供的 tarball/镜像），再安装 `dsh-ear@0.0.1`。
3. **完全重启桌面应用**（不是只刷新页面），再启用插件。打包安装会把插件作为真实包放进 profile（`node_modules/dsh-ear` 实体目录），profile resolver 走 profile 层→installation 层的正常路由，不再引用 workspace 的 `.pnpm` 目录。
4. 验证：插件状态显示三个行（compat/service/client）激活，无 ENOENT；新建会话选择 `<runtime>/<model>` 能正常提升。

开发期如果必须用 `link:` 源码调试：

- 先在仓库根执行 `pnpm install`，保证插件自身 `node_modules/@deepseek-ai/*` 符号链接新鲜；
- `dsh plugin add` 之后**完整重启应用**，不要在 Host 启动过程中启用；
- 该模式随时可能再次触发本问题，产品路径应以 packed 安装为准（`packed-install` E2E 与 `smoke:packed` 覆盖）。

## 备注

- profile 里的 `node_modules/.pnpm/lock.yaml` 是 pnpm 的 store 锁文件，**不代表** profile 使用隔离布局，不要据此判断。
- 这不是 DSH Runtime Core 的改动需求：插件按 packed 形态安装时行为正确（Browser E2E packed 安装场景通过）。
