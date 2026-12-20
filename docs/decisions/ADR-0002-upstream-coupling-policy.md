# ADR-0002: 上游耦合策略（入口导入、精确 pin、升级 smoke）

## Status

Accepted

## Date

2026-10-20

## Context

本插件通过 `cordis.patch.yml` 的 insert 行挂进上游 bundle，这使它成为上游 pre-stable 代码的直接依赖方：patch 依赖上游行语义，运行时依赖上游 service key、客户端槽位名与类型契约。上游明确不承诺 semver 兼容。

从 DSH 插件生态实测得到的三条事实直接决定设计：

1. **发布包不含源码**：`@deepseek-ai/dsh-*` 的 npm tarball 只有 `lib/`、`lib/types/`、README、LICENSE、`package.json`；`package.json.exports` 里声明的 `"./src/*"` 在安装形态下指向不存在的文件。任何 `pkg/src/*` 深导入在发布形态必然失败。
2. **dist-tag 不可信**：`@deepseek-ai/dsh-*` 的 `latest` 指向陈旧版本，真正的新版在 `next`；范围或 `latest` 会装到错误的版本。
3. **cordis 必须单例**：`Service` 身份与 service 注册依赖模块实例唯一性，双副本会导致注册行为不可预期。插件依赖宿主提供的那份 cordis 与 dsh 包。

## Decision

1. **只允许包入口导入**。禁止引用任何 `pkg/src/*` 路径（无论本机是否能解析成功）；需要上游内部实现时，按“本地实现 + 文件头注明来源 commit 与复制范围 + 差分测试钉住”的方式落地。
2. **运行时依赖声明为 peerDependencies**（`@deepseek-ai/cordis`、`@deepseek-ai/dsh-*`），由宿主提供单一份实例；插件不打包、不自带这些包的副本。cordis 的 peer 范围按 dsh 声明的精确版本对齐，不使用宽范围。
3. **精确 pin 开发/CI 版本**：`devDependencies` 固定一个确切版本（当前 `0.2.1-rc.2`），不使用 `latest` 或宽范围。
4. **建立升级门禁**：组合 dump 差分断言（`smoke:compose`）+ 打包完整性（`pack:check` + `smoke:packed`）+ `compat:check` 静态门禁构成升级 smoke；改动 pin 后必须重跑，任一差异即报警。
5. **可选 peer 只通过动态 `import()` 消费**。静态值导入会把可选 peer 变成硬依赖，让“合法缺席”看起来像“安装损坏”；“包没装”与“包装了但求值失败”必须保持为两个诊断。

## Alternatives Considered

| 方案                                  | 否决理由                                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 深导入 `pkg/src/*` 复用上游内部实现   | 发布形态不存在该文件；本机可解析属环境偶然（符号链接），CI 与发布形态会失败                                  |
| 把 dsh 包作为 `dependencies` 自带副本 | 会产生第二份 cordis 与服务定义实例，破坏 service 身份；且插件会与宿主版本漂移                                |
| 使用 `^0.2` 之类的范围依赖 + 自动升级 | `latest` 指向陈旧版本，范围解析会得到错误版本；上游无 semver 承诺，自动升级等于把兼容语义交给不确定性        |
| 只用单元测试，不建差分/组合套件       | 组合行语义一旦漂移，只有真实 `dsh plugin add` + `--dump-config` 对照能发现；单测只能证明“符合我们自己的预期” |
| 为省事把可选 peer 静态导入            | 缺席时直接加载失败，把合法的可选组合变成硬依赖                                                               |

## Consequences

- 正面：插件的失败模式可预期——要么在装配期 fail loud（行未生效），要么在升级 smoke 中被差分测试捕获。
- 代价：精确 pin 意味着每次上游发版都要人工决定是否升级，并跑一遍升级 smoke。
- 代价：动态导入的可选能力需要自己处理“包缺席”的分支，不能依赖模块加载器兜底。

## Related Documents

- [ADR-0001：DSH 兼容性代码契约](./ADR-0001-dsh-compat-contract.md)
- [DSH 插件 bundle 参考](../reference/dsh-plugin-bundle.md)
- [开发工作流](../development/plugin-development-workflow.md)

## 受限依赖清单（M3 追加，2026-12-11）

以下公开导出在运行时可用、包入口导入合规，但上游文档/门禁对其使用范围有限制。本项目将其登记为**受限依赖**：只允许在指定模块内调用，升级 smoke 必须覆盖该路径，且保留退回方案。

| 受限导出                                                                               | 使用方（唯一允许）                                       | 上游限制                                                                                                  | 退回方案                                                                                                                    |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `appendPluginRecord`（`@deepseek-ai/dsh-session-store`，0.2.x 时代位于 `dsh-session`） | `packages/adapter-dsh/src/persistence/plugin-records.ts` | 上游文档限定「仅 `packages/experimental/` 生产源码可调用」（`verify-plugin-record-callers` 为仓库内门禁） | ADR-0007 方案 B（外部输出仅存插件自有存储）或等待 [upstream-proposals.md](../reference/upstream-proposals.md) 提案 2 被接受 |
