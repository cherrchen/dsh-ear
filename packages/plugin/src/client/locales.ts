/**
 * Locale dictionaries for the external-agent client surface.
 *
 * One namespace (`external-agent`) covers every string the plugin's chat
 * nodes, header badge, create dialog, config modal, and composer notice
 * render. `zh` is canonical; `en` mirrors it key-for-key — a missing key on
 * either side is a type error through {@link ExternalAgentKey}.
 *
 * @module dsh-ear/client/locales
 */

/** Dictionary keys owned by this plugin's locale namespace. */
export type ExternalAgentKey =
  /* Chat-node chrome. */
  | 'node.external'
  | 'node.role.user'
  | 'node.role.assistant'
  | 'node.reasoning'
  | 'node.reasoning.hint'
  | 'node.streaming'
  | 'node.tool.status.pending'
  | 'node.tool.status.in-progress'
  | 'node.tool.status.completed'
  | 'node.tool.status.failed'
  | 'node.tool.byHarness'
  | 'node.tool.contributed'
  | 'node.tool.input'
  | 'node.tool.output'
  | 'node.tool.rawInput'
  | 'node.tool.rawOutput'
  | 'node.tool.terminal'
  | 'node.tool.noContent'
  | 'node.plan.title'
  | 'node.plan.priority.high'
  | 'node.plan.priority.medium'
  | 'node.plan.priority.low'
  | 'node.plan.status.pending'
  | 'node.plan.status.in-progress'
  | 'node.plan.status.completed'
  | 'node.notice.turn.cancelled'
  | 'node.notice.turn.refused'
  | 'node.notice.turn.maxTokens'
  | 'node.notice.turn.maxTurnRequests'
  | 'node.notice.turn.failed'
  | 'node.notice.runtime.failed'
  /* Markdown / diff / JSON-tree chrome (primitive label contracts). */
  | 'md.copy'
  | 'md.copied'
  | 'md.footnotes'
  | 'md.codeLabel'
  | 'md.wrap'
  | 'md.unwrap'
  | 'diff.copy'
  | 'diff.copied'
  | 'diff.collapseAria'
  | 'diff.expandAria'
  | 'diff.collapse'
  | 'diff.expand'
  | 'json.copyValue'
  | 'json.copyJson'
  | 'json.copyPath'
  | 'json.copyPrettyJson'
  | 'json.copyCompactJson'
  | 'json.copied'
  | 'json.copyFailed'
  | 'json.collapseNode'
  | 'json.expandNode'
  | 'json.copyButtonTitle'
  /* Session creation entry + dialog. */
  | 'action.newExternal'
  | 'create.title'
  | 'create.agent'
  | 'create.pickAgent'
  | 'create.cwd'
  | 'create.browse'
  | 'create.submit'
  | 'create.cancel'
  | 'create.loading'
  | 'create.noAgents'
  | 'create.unavailable'
  | 'create.error'
  /* Header badge + runtime config modal. */
  | 'header.config'
  | 'header.openConfig'
  | 'config.title'
  | 'config.close'
  | 'config.empty'
  | 'config.applyError'
  | 'config.category.model'
  | 'config.category.mode'
  | 'config.category.effort'
  | 'config.category.other'
  | 'status.starting'
  | 'status.idle'
  | 'status.running'
  | 'status.detached'
  | 'status.closing'
  | 'status.closed'
  | 'status.failed'
  /* Composer dock notice. */
  | 'dock.notice'
  | 'dock.settings'
  /* External runtime management settings section. */
  | 'runtimes.nav'
  | 'runtimes.title'
  | 'runtimes.description'
  | 'runtimes.add'
  | 'runtimes.empty'
  | 'runtimes.detect'
  | 'runtimes.detectFailed'
  | 'runtimes.noDetected'
  | 'runtimes.selectHarness'
  | 'runtimes.selectHarnessHint'
  | 'runtimes.harnessCustom'
  | 'runtimes.enabled'
  | 'runtimes.disabled'
  | 'runtimes.toggleEnabled'
  | 'runtimes.sourceConfig'
  | 'runtimes.sourceRegistry'
  | 'runtimes.command'
  | 'runtimes.models'
  | 'runtimes.noModels'
  | 'runtimes.envKeys'
  | 'runtimes.envMinimal'
  | 'runtimes.envInherit'
  | 'runtimes.fieldEnvPolicy'
  | 'runtimes.envPolicyMinimal'
  | 'runtimes.envPolicyInherit'
  | 'runtimes.envPolicyHint'
  | 'runtimes.fieldPassEnv'
  | 'runtimes.passEnvHint'
  | 'runtimes.probe'
  | 'runtimes.probeReachable'
  | 'runtimes.probeUnreachable'
  | 'runtimes.discover'
  | 'runtimes.discoverDone'
  | 'runtimes.discoverEmpty'
  | 'runtimes.edit'
  | 'runtimes.delete'
  | 'runtimes.editTitle'
  | 'runtimes.createTitle'
  | 'runtimes.fieldId'
  | 'runtimes.fieldIdHint'
  | 'runtimes.fieldDisplayName'
  | 'runtimes.fieldCommand'
  | 'runtimes.fieldArgs'
  | 'runtimes.fieldArgsHint'
  | 'runtimes.fieldFlavor'
  | 'runtimes.fieldFlavorHint'
  | 'runtimes.fieldModels'
  | 'runtimes.fieldModelsHint'
  | 'runtimes.fieldEnv'
  | 'runtimes.envHint'
  | 'runtimes.envConfigured'
  | 'runtimes.envInvalid'
  | 'runtimes.fieldEnabled'
  | 'runtimes.fieldOverridden'
  | 'runtimes.fieldReset'
  | 'runtimes.fieldInvalid'
  | 'runtimes.formUnavailable'
  | 'runtimes.formReadOnly'
  | 'runtimes.saveFailed'
  | 'runtimes.save'
  | 'runtimes.saving'
  | 'runtimes.cancel'
  | 'runtimes.loadError'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The external-agent surface's copy. */
    'external-agent': ExternalAgentKey
  }
}

/** Chinese dictionary (canonical). */
export const zh: Record<ExternalAgentKey, string> = {
  'node.external': '外部',
  'node.role.user': '你',
  'node.role.assistant': '助手',
  'node.reasoning': '推理',
  'node.reasoning.hint': '由外部 Harness 报告',
  'node.streaming': '流式输出…',
  'node.tool.status.pending': '等待中',
  'node.tool.status.in-progress': '进行中',
  'node.tool.status.completed': '已完成',
  'node.tool.status.failed': '失败',
  'node.tool.byHarness': '由 {agent} 执行',
  'node.tool.contributed': '贡献工具',
  'node.tool.input': '输入',
  'node.tool.output': '输出',
  'node.tool.rawInput': '原始输入',
  'node.tool.rawOutput': '原始输出',
  'node.tool.terminal': '终端 {id}——其输出位于外部 Harness 的终端中',
  'node.tool.noContent': '未报告内容',
  'node.plan.title': '计划',
  'node.plan.priority.high': '高',
  'node.plan.priority.medium': '中',
  'node.plan.priority.low': '低',
  'node.plan.status.pending': '待处理',
  'node.plan.status.in-progress': '进行中',
  'node.plan.status.completed': '已完成',
  'node.notice.turn.cancelled': '轮次已取消',
  'node.notice.turn.refused': '轮次被拒绝',
  'node.notice.turn.maxTokens': '轮次达到 token 上限',
  'node.notice.turn.maxTurnRequests': '轮次达到请求上限',
  'node.notice.turn.failed': '轮次失败',
  'node.notice.runtime.failed': '外部 Harness 失败',
  'md.copy': '复制',
  'md.copied': '已复制',
  'md.footnotes': '脚注',
  'md.codeLabel': '代码',
  'md.wrap': '自动换行',
  'md.unwrap': '不换行',
  'diff.copy': '复制',
  'diff.copied': '已复制',
  'diff.collapseAria': '收起差异',
  'diff.expandAria': '展开其余 {count} 行差异',
  'diff.collapse': '收起',
  'diff.expand': '展开其余 {count} 行',
  'json.copyValue': '复制值',
  'json.copyJson': '复制为 JSON',
  'json.copyPath': '复制属性路径',
  'json.copyPrettyJson': '复制为格式化 JSON',
  'json.copyCompactJson': '复制为紧凑 JSON',
  'json.copied': '已复制',
  'json.copyFailed': '复制失败',
  'json.collapseNode': '收起节点',
  'json.expandNode': '展开节点',
  'json.copyButtonTitle': '复制{action}',
  'action.newExternal': '新建外部会话',
  'create.title': '新建外部会话',
  'create.agent': '代理',
  'create.pickAgent': '选择代理',
  'create.cwd': '工作目录',
  'create.browse': '浏览…',
  'create.submit': '创建',
  'create.cancel': '取消',
  'create.loading': '正在加载代理…',
  'create.noAgents': '未配置外部代理。',
  'create.unavailable': '需要工作区界面才能打开新会话。',
  'create.error': '无法创建会话:{message}',
  'header.config': 'Harness 设置',
  'header.openConfig': '打开外部 Harness 设置',
  'config.title': '外部 Harness 设置',
  'config.close': '关闭',
  'config.empty': '该 Harness 未报告配置项。',
  'config.applyError': '无法应用更改:{message}',
  'config.category.model': '模型',
  'config.category.mode': '模式',
  'config.category.effort': '推理强度',
  'config.category.other': '其他',
  'status.starting': '启动中',
  'status.idle': '空闲',
  'status.running': '运行中',
  'status.detached': '已分离',
  'status.closing': '关闭中',
  'status.closed': '已关闭',
  'status.failed': '失败',
  'dock.notice':
    '外部代理 {agent}——模型与配置由外部 Harness 管理;在原生模型选择器中选择 <Harness>/<模型> 即可新建外部会话。',
  'dock.settings': '设置',
  'runtimes.nav': '外部 Harness',
  'runtimes.title': '外部 Harness',
  'runtimes.description': '注册外部 Harness;启用后其模型出现在原生模型选择器中。',
  'runtimes.add': '注册 Harness',
  'runtimes.empty': '尚未注册外部 Harness。',
  'runtimes.detect': '重新识别',
  'runtimes.detectFailed': '自动识别失败,请手动填写。',
  'runtimes.noDetected': '未检测到已知 Harness,请手动填写。',
  'runtimes.selectHarness': '选择 Harness',
  'runtimes.selectHarnessHint': '从已安装的已知 Harness 中选择,或选“自定义命令”。',
  'runtimes.harnessCustom': '自定义命令',
  'runtimes.enabled': '已启用',
  'runtimes.disabled': '已停用',
  'runtimes.toggleEnabled': '启用 {name}',
  'runtimes.sourceConfig': '来自配置',
  'runtimes.sourceRegistry': '界面注册',
  'runtimes.command': '启动命令:{command}',
  'runtimes.models': '虚拟模型:{models}',
  'runtimes.noModels': '未声明虚拟模型。',
  'runtimes.envKeys': '环境变量:{keys}(值仅保存在 Host)',
  'runtimes.envMinimal': '环境策略:最小(推荐)',
  'runtimes.envInherit': '环境策略:继承 Host 全部',
  'runtimes.fieldEnvPolicy': '环境变量策略',
  'runtimes.envPolicyMinimal': '最小(推荐)',
  'runtimes.envPolicyInherit': '继承 Host 全部环境',
  'runtimes.envPolicyHint': '最小:仅系统基础变量和你显式透传的变量。',
  'runtimes.fieldPassEnv': '透传的变量名(逗号分隔)',
  'runtimes.passEnvHint': '仅变量名;值只从 Host 读取。',
  'runtimes.probe': '连接检测',
  'runtimes.probeReachable': '可达,认证 {auth},{version}',
  'runtimes.probeUnreachable': '不可达:{problems}',
  'runtimes.discover': '发现模型',
  'runtimes.discoverDone': '发现模型:{models}',
  'runtimes.discoverEmpty': '未发现模型;请手动声明。',
  'runtimes.edit': '编辑',
  'runtimes.delete': '删除',
  'runtimes.editTitle': '编辑 Harness {id}',
  'runtimes.createTitle': '注册外部 Harness',
  'runtimes.fieldId': 'ID(同时作为虚拟模型 provider)',
  'runtimes.fieldIdHint': '小写字母、数字与连字符,如 devin。',
  'runtimes.fieldDisplayName': '显示名称',
  'runtimes.fieldCommand': '启动命令',
  'runtimes.fieldArgs': '启动参数(逗号分隔)',
  'runtimes.fieldArgsHint': '例如 acp。',
  'runtimes.fieldFlavor': 'ACP 兼容风味(可选)',
  'runtimes.fieldFlavorHint': '仅在 Harness 需要时填写。',
  'runtimes.fieldModels': '声明的模型(逗号分隔)',
  'runtimes.fieldModelsHint': '可先留空,注册后用“发现模型”。',
  'runtimes.fieldEnv': '环境变量(KEY=VALUE,逗号分隔)',
  'runtimes.envHint': '留空保留 Host 上的值。',
  'runtimes.envConfigured': '已保存',
  'runtimes.envInvalid': '环境变量格式错误:{line}',
  'runtimes.fieldEnabled': '启用',
  'runtimes.fieldOverridden': '已覆盖',
  'runtimes.fieldReset': '重置',
  'runtimes.fieldInvalid': '值无效',
  'runtimes.formUnavailable': '此设置不可用。',
  'runtimes.formReadOnly': '当前为只读。',
  'runtimes.saveFailed': '保存失败。',
  'runtimes.save': '保存',
  'runtimes.saving': '保存中…',
  'runtimes.cancel': '取消',
  'runtimes.loadError': '无法读取 Harness 列表:{message}',
}

/** English dictionary. */
export const en: Record<ExternalAgentKey, string> = {
  'node.external': 'External',
  'node.role.user': 'You',
  'node.role.assistant': 'Assistant',
  'node.reasoning': 'Reasoning',
  'node.reasoning.hint': 'Reported by the harness',
  'node.streaming': 'Streaming…',
  'node.tool.status.pending': 'Pending',
  'node.tool.status.in-progress': 'Running',
  'node.tool.status.completed': 'Completed',
  'node.tool.status.failed': 'Failed',
  'node.tool.byHarness': 'Executed by {agent}',
  'node.tool.contributed': 'Contributed tool',
  'node.tool.input': 'Input',
  'node.tool.output': 'Output',
  'node.tool.rawInput': 'Raw input',
  'node.tool.rawOutput': 'Raw output',
  'node.tool.terminal': 'Terminal {id} — its output lives in the harness terminal',
  'node.tool.noContent': 'No content reported',
  'node.plan.title': 'Plan',
  'node.plan.priority.high': 'High',
  'node.plan.priority.medium': 'Medium',
  'node.plan.priority.low': 'Low',
  'node.plan.status.pending': 'Pending',
  'node.plan.status.in-progress': 'In progress',
  'node.plan.status.completed': 'Completed',
  'node.notice.turn.cancelled': 'Turn cancelled',
  'node.notice.turn.refused': 'Turn refused',
  'node.notice.turn.maxTokens': 'Turn stopped at the token limit',
  'node.notice.turn.maxTurnRequests': 'Turn stopped at the request limit',
  'node.notice.turn.failed': 'Turn failed',
  'node.notice.runtime.failed': 'External harness failed',
  'md.copy': 'Copy',
  'md.copied': 'Copied',
  'md.footnotes': 'Footnotes',
  'md.codeLabel': 'Code',
  'md.wrap': 'Wrap lines',
  'md.unwrap': 'No wrap',
  'diff.copy': 'Copy',
  'diff.copied': 'Copied',
  'diff.collapseAria': 'Collapse diff',
  'diff.expandAria': 'Expand {count} more diff lines',
  'diff.collapse': 'Collapse',
  'diff.expand': 'Expand {count} more lines',
  'json.copyValue': 'Copy value',
  'json.copyJson': 'Copy as JSON',
  'json.copyPath': 'Copy property path',
  'json.copyPrettyJson': 'Copy as pretty JSON',
  'json.copyCompactJson': 'Copy as compact JSON',
  'json.copied': 'Copied',
  'json.copyFailed': 'Copy failed',
  'json.collapseNode': 'Collapse node',
  'json.expandNode': 'Expand node',
  'json.copyButtonTitle': 'Copy {action}',
  'action.newExternal': 'New external session',
  'create.title': 'New external session',
  'create.agent': 'Agent',
  'create.pickAgent': 'Choose an agent',
  'create.cwd': 'Working directory',
  'create.browse': 'Browse…',
  'create.submit': 'Create',
  'create.cancel': 'Cancel',
  'create.loading': 'Loading agents…',
  'create.noAgents': 'No external agents are configured.',
  'create.unavailable': 'The workspace UI is required to open the new session.',
  'create.error': 'Could not create the session: {message}',
  'header.config': 'Harness settings',
  'header.openConfig': 'Open external harness settings',
  'config.title': 'External harness settings',
  'config.close': 'Close',
  'config.empty': 'This harness reports no configuration options.',
  'config.applyError': 'Could not apply the change: {message}',
  'config.category.model': 'Model',
  'config.category.mode': 'Mode',
  'config.category.effort': 'Reasoning effort',
  'config.category.other': 'Other',
  'status.starting': 'Starting',
  'status.idle': 'Idle',
  'status.running': 'Running',
  'status.detached': 'Detached',
  'status.closing': 'Closing',
  'status.closed': 'Closed',
  'status.failed': 'Failed',
  'dock.notice':
    'External agent {agent} — models and configuration are owned by the external harness; pick <harness>/<model> in the native model picker to start a new external session.',
  'dock.settings': 'Settings',
  'runtimes.nav': 'Harnesses',
  'runtimes.title': 'External harnesses',
  'runtimes.description': 'Register external harnesses; enabled ones appear in the native model picker.',
  'runtimes.add': 'Register harness',
  'runtimes.empty': 'No external harness registered yet.',
  'runtimes.detect': 'Detect again',
  'runtimes.detectFailed': 'Automatic detection failed; fill the fields manually.',
  'runtimes.noDetected': 'No known harness detected; fill the fields manually.',
  'runtimes.selectHarness': 'Harness',
  'runtimes.selectHarnessHint': 'Pick an installed known harness, or use a custom command.',
  'runtimes.harnessCustom': 'Custom command',
  'runtimes.enabled': 'Enabled',
  'runtimes.disabled': 'Disabled',
  'runtimes.toggleEnabled': 'Enable {name}',
  'runtimes.sourceConfig': 'From config',
  'runtimes.sourceRegistry': 'Registered here',
  'runtimes.command': 'Launch: {command}',
  'runtimes.models': 'Virtual models: {models}',
  'runtimes.noModels': 'No virtual models declared.',
  'runtimes.envKeys': 'Environment: {keys} (values stay on the Host)',
  'runtimes.envMinimal': 'Policy: minimal (recommended)',
  'runtimes.envInherit': 'Policy: inherit all Host env',
  'runtimes.fieldEnvPolicy': 'Environment policy',
  'runtimes.envPolicyMinimal': 'Minimal (recommended)',
  'runtimes.envPolicyInherit': 'Inherit the full Host environment',
  'runtimes.envPolicyHint': 'Minimal: system base variables and the names you pass through only.',
  'runtimes.fieldPassEnv': 'Passed-through names (comma separated)',
  'runtimes.passEnvHint': 'Names only; values stay on the Host.',
  'runtimes.probe': 'Test connection',
  'runtimes.probeReachable': 'Reachable, auth {auth}, {version}',
  'runtimes.probeUnreachable': 'Unreachable: {problems}',
  'runtimes.discover': 'Discover models',
  'runtimes.discoverDone': 'Discovered models: {models}',
  'runtimes.discoverEmpty': 'No model discovered; declare model ids manually.',
  'runtimes.edit': 'Edit',
  'runtimes.delete': 'Delete',
  'runtimes.editTitle': 'Edit harness {id}',
  'runtimes.createTitle': 'Register an external harness',
  'runtimes.fieldId': 'Id (also the virtual provider id)',
  'runtimes.fieldIdHint': 'Lowercase letters, digits and hyphens, e.g. devin.',
  'runtimes.fieldDisplayName': 'Display name',
  'runtimes.fieldCommand': 'Command',
  'runtimes.fieldArgs': 'Arguments (comma separated)',
  'runtimes.fieldArgsHint': 'For example acp.',
  'runtimes.fieldFlavor': 'ACP compatibility flavor (optional)',
  'runtimes.fieldFlavorHint': 'Only when the harness needs one.',
  'runtimes.fieldModels': 'Declared models (comma separated)',
  'runtimes.fieldModelsHint': 'Leave empty and use Discover models after registering.',
  'runtimes.fieldEnv': 'Environment (KEY=VALUE, comma separated)',
  'runtimes.envHint': 'Leave empty to keep the Host-side values.',
  'runtimes.envConfigured': 'Saved',
  'runtimes.envInvalid': 'Malformed environment entry: {line}',
  'runtimes.fieldEnabled': 'Enabled',
  'runtimes.fieldOverridden': 'Overridden',
  'runtimes.fieldReset': 'Reset',
  'runtimes.fieldInvalid': 'Invalid value',
  'runtimes.formUnavailable': 'This setting is unavailable.',
  'runtimes.formReadOnly': 'Read-only.',
  'runtimes.saveFailed': 'Save failed.',
  'runtimes.save': 'Save',
  'runtimes.saving': 'Saving…',
  'runtimes.cancel': 'Cancel',
  'runtimes.loadError': 'Could not read the harness list: {message}',
}
