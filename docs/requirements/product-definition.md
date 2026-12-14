# 产品定义：DSH External Agent Runtime Framework

## 1. 一句话

一个面向 DeepSeek Harness（DSH）的、可扩展、协议无关的外部 Agent 运行时服务：把外部原生 Harness（Codex、Claude Code、Devin、OpenCode……）以完整 Agent 的身份接入 DSH，同时保留它们自身的模型、配置、工具与 Agent Loop。

## 2. 非目标

- 不是 ACP-to-LLM Adapter，不把外部 Agent 降级为 LLM Provider；
- 不是另一个 Agent Harness，不实现模型推理循环；
- 不实现 Lead/Sidekick、Handoff、共享计划板等多 Agent 协作业务（AD-10）；
- 不接入 DSH PTC，不桥接 `run_code`（AD-04）；
- 不替换 DSH Native AgentFactory、不 Fork Agent Loop、不修改 DSH 上游。

## 3. 架构决策（AD）索引

任务书确定的 AD-01 … AD-10 为不可自行改变的约束；工程化落地记录在 `docs/decisions/` 的 ADR 中：

| AD    | 主题                              | 落地                                    |
| ----- | --------------------------------- | --------------------------------------- |
| AD-01 | Native Harness Preservation       | ADR-0004、Agent Runtime Port 合同       |
| AD-02 | Independent Agent Runtime Service | ADR-0004                                |
| AD-03 | Ports & Adapters                  | ADR-0003、`pnpm arch:check`             |
| AD-04 | Native PTC Only                   | ADR-0006                                |
| AD-05 | Zero Injection by Default         | ADR-0006                                |
| AD-06 | Explicit Plugin Tool Contribution | ADR-0006                                |
| AD-07 | Session-scoped Authority          | ADR-0006                                |
| AD-08 | Capability-driven Integration     | 能力模型（`contracts/capabilities.ts`） |
| AD-09 | Observation ≠ Execution           | ADR-0007、事件投影合同                  |
| AD-10 | Independent Infrastructure        | 本文第 2 节                             |

## 4. 需求清单

需求 ID 用于追踪实现与验收证据（证据记录在 [验证策略](../development/verification-strategy.md) 规定的位置）。

### 运行时核心（M1）

| ID        | 需求                                                                                         |
| --------- | -------------------------------------------------------------------------------------------- |
| REQ-RT-01 | 在无 DSH、无 ACP 依赖的环境中完成会话创建、输入、事件、取消、关闭与受支持的恢复              |
| REQ-RT-02 | Runtime Binding 持久化 Runtime、Adapter、External Session、Agent Definition 等身份，乐观并发 |
| REQ-RT-03 | 不支持的操作返回 `UNSUPPORTED`，不静默降级                                                   |
| REQ-RT-04 | 不把宿主历史重放给新建 Harness 会话冒充恢复；无法恢复时 fail closed                          |
| REQ-RT-05 | 取消、并发、资源释放语义确定，无进程/会话/端点泄漏                                           |

### Generic ACP Adapter（M2）

| ID         | 需求                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| REQ-ACP-01 | 使用官方 ACP SDK 完成启动、协商、能力映射、会话创建/恢复、Prompt、Cancel、流式消息与工具事件、权限请求、配置项、异常退出与清理 |
| REQ-ACP-02 | 标准协议与 Agent 专用兼容逻辑（Flavor）分离                                                                                    |
| REQ-ACP-03 | 至少两个真实 Harness 完成基本交互验证；未注入任何宿主工具时保持原生配置与执行方式；缺少认证的标记为未验证                      |

### DSH 集成（M3）

| ID         | 需求                                                                            |
| ---------- | ------------------------------------------------------------------------------- |
| REQ-DSH-01 | Native Agent 与 ExternalAgent 在同一 Host 共存，不替换原生 Factory              |
| REQ-DSH-02 | 原生 Prompt、Stop、Inbox 作用于 ExternalAgent；Assistant 输出流式展示           |
| REQ-DSH-03 | 会话历史与事件持久化；Host 重启后冷恢复；External Session 不被原生 Factory 接管 |

### 工具贡献（M4）

| ID          | 需求                                                                                                                  |
| ----------- | --------------------------------------------------------------------------------------------------------------------- |
| REQ-TOOL-01 | 公开协议无关的 Tool Contribution API：Register/Dispose、Attach、Grant/Revoke、Discovery、执行授权、结果、生命周期清理 |
| REQ-TOOL-02 | 默认零注入；未授权、跨会话、已撤销调用一律拒绝                                                                        |
| REQ-TOOL-03 | 真实外部 Agent 经 Session 作用域 MCP 端点成功调用显式贡献的工具                                                       |

### UI 与投影（M5）

| ID        | 需求                                                                                                                                                             |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| REQ-UI-01 | Agent/Runtime 选择与 Runtime-aware 会话创建                                                                                                                      |
| REQ-UI-02 | 原生 Composer；助手消息、推理、外部工具调用、Diff、计划、权限请求展示                                                                                            |
| REQ-UI-03 | 外部配置（模型/模式/推理强度）由外部 Runtime 权威；原生 picker 的模型与推理等级取值来自 Harness 发现或声明，选择后写入 Harness，跨边界选择承接新会话而非原地覆盖 |
| REQ-UI-04 | 停止、历史回放、客户端重连                                                                                                                                       |

### 原生会话接入（M7 / Phase B）

| ID         | 需求                                                                                                                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| REQ-NAT-01 | 用户在原生「新建聊天」中选择虚拟模型 `<runtime>/<model>` 即可创建由该外部 Runtime 接管的会话，不依赖独立创建设置入口                                                                                                                  |
| REQ-NAT-02 | 虚拟模型仅作路由标识：虚拟 provider 永不代理 ACP/推理；具体 Harness 继续运行其完整原生流程                                                                                                                                            |
| REQ-NAT-03 | 复用原生 Session 创建、Composer、模型选择器、会话列表、Prompt、Stop、历史与恢复；外部会话与普通 DSH 会话同等地位                                                                                                                      |
| REQ-NAT-04 | GUI 外部 Harness 配置管理（注册/编辑/删除/启停/启动配置/连接检测/模型发现或手动声明），表单复用 DSH 原生设置组件并自动识别本机已安装的已知 Harness 供下拉选择；持久化且敏感值只留在 Host                                              |
| REQ-NAT-05 | 同一 Runtime 内模型切换映射到 Harness 配置；跨 Runtime / 原生↔外部切换 fail closed，未验证语义不擅自定义                                                                                                                              |
| REQ-NAT-06 | 既有 EAR 会话身份、历史、外部绑定与续聊不受影响；原生 Agent 无回归；资源清理与异常 fail closed                                                                                                                                        |
| REQ-NAT-07 | Harness 进程环境默认 `minimal`：只传系统基础变量 + 显式 `passEnv` 名称 + 定义 `env`，Host 专属秘密不外泄；`inherit` 必须显式声明，旧配置同样按 `minimal` 处理（[ADR-0010](../decisions/ADR-0010-harness-environment-inheritance.md)） |

> REQ-UI-01 的「独立创建入口」部分由 REQ-NAT-01 取代（Phase B 入口收敛，见 [ADR-0009](../decisions/ADR-0009-native-session-integration.md)）；REQ-UI-03 的“外部 Runtime 权威”语义不变，但原生 picker 现在可选择 Harness 报告的模型与推理等级，跨边界选择由 Host 承接新会话（见 [ADR-0011](../decisions/ADR-0011-cross-boundary-model-handoff.md)）。

### 交付（M6）

| ID         | 需求                                                                            |
| ---------- | ------------------------------------------------------------------------------- |
| REQ-DLV-01 | 多 Agent、多操作系统兼容矩阵分别记录                                            |
| REQ-DLV-02 | 真实协议 Transcript 脱敏录制与回放测试                                          |
| REQ-DLV-03 | Packed Artifact 验证、安装/配置/插件开发者指南、Public API 文档、第三方接入示例 |
