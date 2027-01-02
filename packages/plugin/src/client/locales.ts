/**
 * Locale dictionaries for the external-agent client surface.
 *
 * One namespace (`external-agent`) covers every string the plugin's chat
 * nodes, header badge, config modal, and composer mode picker render. `zh` is canonical; `en` mirrors it key-for-key — a missing key on
 * either side is a type error through {@link ExternalAgentKey}.
 *
 * @module dsh-ear/client/locales
 */

/** Dictionary keys owned by this plugin's locale namespace. */
export type ExternalAgentKey =
  /* Chat-node chrome. */
  | 'node.reasoning'
  | 'node.tool.kind.execute'
  | 'node.tool.kind.read'
  | 'node.tool.kind.edit'
  | 'node.tool.kind.delete'
  | 'node.tool.kind.move'
  | 'node.tool.kind.search'
  | 'node.tool.kind.fetch'
  | 'node.tool.kind.think'
  | 'node.tool.kind.switch-mode'
  | 'node.tool.kind.other'
  | 'node.tool.input'
  | 'node.tool.output'
  | 'node.tool.terminal'
  | 'node.plan.title'
  | 'node.notice.turn.refused'
  | 'node.notice.turn.maxTokens'
  | 'node.notice.turn.maxTurnRequests'
  | 'node.notice.turn.failed'
  | 'node.notice.runtime.failed'
  | 'node.sessionMessage.unknownParty'
  | 'node.sessionMessage.title'
  | 'node.tool.sessionRef'
  | 'row.running'
  | 'row.failed'
  | 'row.stopped'
  | 'plan.completed'
  | 'plan.status.completed'
  | 'plan.status.inProgress'
  | 'plan.status.pending'
  /* Harness-child header (ADR-0016). */
  | 'child.source'
  | 'child.readonly'
  | 'child.activity.running'
  | 'child.activity.requiresAction'
  | 'child.activity.idle'
  | 'child.activity.unknown'
  | 'child.activity.unconfirmed'
  | 'child.activity.disconnected'
  | 'child.stop'
  | 'child.stopError'
  /* Markdown / diff chrome (primitive label contracts). */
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
  /* TerminalBlock chrome (primitive label contract). */
  | 'terminal.commandLine'
  | 'terminal.signal'
  | 'terminal.exitCode'
  | 'terminal.noExitCode'
  | 'terminal.running'
  | 'terminal.failed'
  | 'terminal.done'
  | 'terminal.copy'
  | 'terminal.copied'
  | 'terminal.noOutput'
  | 'terminal.collapseAria'
  | 'terminal.collapse'
  | 'terminal.expandAria'
  | 'terminal.expand'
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
  | 'config.subagents'
  | 'config.dshDelegation'
  | 'config.nativeDelegation'
  | 'task.start'
  | 'task.status'
  | 'task.cancel'
  | 'task.starting'
  | 'task.unknown'
  | 'task.running'
  | 'task.completed'
  | 'task.failed'
  | 'task.cancelled'
  | 'task.interrupted'
  | 'task.empty'
  | 'task.truncated'
  | 'task.result'
  | 'task.count'
  | 'task.prompt'
  | 'config.nativeSubagents'
  | 'config.externalSubagents'
  | 'mode.aria'
  | 'status.starting'
  | 'status.idle'
  | 'status.running'
  | 'status.detached'
  | 'status.closing'
  | 'status.closed'
  | 'status.failed'
  /* Session redirect (promotion / handoff) draft carry-over notices. */
  | 'redirect.draftKept'
  | 'redirect.transferFailed'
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
  | 'runtimes.toggleEnabled'
  | 'runtimes.sourceConfig'
  | 'runtimes.edit'
  | 'runtimes.delete'
  | 'runtimes.createTitle'
  | 'runtimes.fieldId'
  | 'runtimes.fieldIdHint'
  | 'runtimes.fieldDisplayName'
  | 'runtimes.fieldCommand'
  | 'runtimes.fieldArgs'
  | 'runtimes.fieldArgsHint'
  | 'runtimes.fieldFlavor'
  | 'runtimes.fieldFlavorHint'
  | 'runtimes.envKeysTitle'
  | 'runtimes.envKeysHint'
  | 'runtimes.envValuePlaceholder'
  | 'runtimes.useSavedValue'
  | 'runtimes.envSavedNotice'
  | 'runtimes.modelsTitle'
  | 'runtimes.modelsNotFetched'
  | 'runtimes.modelsEmpty'
  | 'runtimes.discover'
  | 'runtimes.discovering'
  | 'runtimes.discoverError'
  | 'runtimes.reasoningLevels'
  | 'runtimes.reasoningNone'
  | 'runtimes.fieldEnvPolicy'
  | 'runtimes.envPolicyMinimal'
  | 'runtimes.envPolicyInherit'
  | 'runtimes.envPolicyHint'
  | 'runtimes.fieldNativeSubagents'
  | 'runtimes.fieldPassEnv'
  | 'runtimes.passEnvHint'
  | 'runtimes.fieldEnv'
  | 'runtimes.envHint'
  | 'runtimes.envInvalid'
  | 'runtimes.probe'
  | 'runtimes.probeReachable'
  | 'runtimes.probeUnreachable'
  | 'runtimes.advanced'
  | 'runtimes.placeholderId'
  | 'runtimes.placeholderDisplayName'
  | 'runtimes.placeholderCommand'
  | 'runtimes.placeholderArgs'
  | 'runtimes.placeholderPassEnv'
  | 'runtimes.placeholderEnv'
  | 'runtimes.unknownVersion'
  | 'runtimes.fieldRequired'
  | 'runtimes.idInvalid'
  | 'runtimes.envNameInvalid'
  | 'runtimes.save'
  | 'runtimes.saving'
  | 'runtimes.cancel'
  | 'runtimes.saveError'
  | 'runtimes.actionError'
  | 'runtimes.loadError'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The external-agent surface's copy. */
    'external-agent': ExternalAgentKey
  }
}

/** Chinese dictionary (canonical). */
export const zh: Record<ExternalAgentKey, string> = {
  'node.reasoning': '思考',
  'node.tool.kind.execute': '运行命令',
  'node.tool.kind.read': '读取',
  'node.tool.kind.edit': '编辑',
  'node.tool.kind.delete': '删除',
  'node.tool.kind.move': '移动',
  'node.tool.kind.search': '搜索',
  'node.tool.kind.fetch': '网页获取',
  'node.tool.kind.think': '思考',
  'node.tool.kind.switch-mode': '切换模式',
  'node.tool.kind.other': '工具调用',
  'node.tool.input': '输入',
  'node.tool.output': '输出',
  'node.tool.terminal': '终端 {id}——其输出位于外部 Harness 的终端中',
  'node.plan.title': '更新任务清单',
  'node.notice.turn.refused': '轮次被拒绝',
  'node.notice.turn.maxTokens': '轮次达到 token 上限',
  'node.notice.turn.maxTurnRequests': '轮次达到请求上限',
  'node.notice.turn.failed': '轮次失败',
  'node.notice.runtime.failed': '外部 Harness 失败',
  'node.sessionMessage.unknownParty': '未知会话',
  'node.sessionMessage.title': '收到任务消息',
  'row.running': '运行中',
  'row.failed': '失败',
  'row.stopped': '已停止',
  'plan.completed': '{done}/{total} 已完成',
  'plan.status.completed': '已完成',
  'plan.status.inProgress': '进行中',
  'plan.status.pending': '待处理',
  'node.tool.sessionRef': '会话 {id}',
  'child.source': '子智能体',
  'child.readonly': '只读',
  'child.activity.running': '运行中',
  'child.activity.requiresAction': '需要操作',
  'child.activity.idle': '空闲',
  'child.activity.unknown': '未知',
  'child.activity.unconfirmed': '未确认',
  'child.activity.disconnected': '已断开',
  'child.stop': '停止',
  'child.stopError': '停止失败：{message}',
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
  'terminal.commandLine': '命令第 {line} 行',
  'terminal.signal': '信号 {signal}',
  'terminal.exitCode': '退出码 {exitCode}',
  'terminal.noExitCode': '无退出码',
  'terminal.running': '运行中',
  'terminal.failed': '失败',
  'terminal.done': '已完成',
  'terminal.copy': '复制',
  'terminal.copied': '已复制',
  'terminal.noOutput': '无输出',
  'terminal.collapseAria': '收起输出',
  'terminal.collapse': '收起',
  'terminal.expandAria': '展开其余 {count} 行输出',
  'terminal.expand': '展开其余 {count} 行',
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
  'config.subagents': '子智能体',
  'config.dshDelegation': '通过 DSH 委派任务，在子智能体面板中查看进度。',
  'config.nativeDelegation': '使用外部框架自带的子智能体。',
  'task.start': '创建子智能体',
  'task.status': '查看子智能体',
  'task.cancel': '中断智能体',
  'task.starting': '启动中',
  'task.unknown': '状态未知',
  'task.running': '运行中',
  'task.completed': '已完成',
  'task.failed': '失败',
  'task.cancelled': '已取消',
  'task.interrupted': '已中断',
  'task.empty': '暂无任务',
  'task.truncated': '结果已截断',
  'task.result': '智能体回复',
  'task.count': '{count} 个智能体',
  'task.prompt': '任务内容',
  'config.nativeSubagents': 'DSH 子智能体',
  'config.externalSubagents': '外部子智能体',
  'mode.aria': '外部 Harness 模式:{name}',
  'status.starting': '启动中',
  'status.idle': '空闲',
  'status.running': '运行中',
  'status.detached': '已分离',
  'status.closing': '关闭中',
  'status.closed': '已关闭',
  'status.failed': '失败',
  'redirect.draftKept': '草稿包含附件等会话内数据，仍保留在原会话中',
  'redirect.transferFailed': '草稿未能转移到新会话，仍保留在原会话中',
  'runtimes.nav': '外部 Harness',
  'runtimes.title': '外部 Harness',
  'runtimes.description': '启用后，模型会出现在原生模型选择器中。',
  'runtimes.add': '添加',
  'runtimes.empty': '尚未注册外部 Harness。',
  'runtimes.detect': '刷新',
  'runtimes.detectFailed': '自动识别失败,请手动填写。',
  'runtimes.noDetected': '未检测到已知 Harness,请手动填写。',
  'runtimes.selectHarness': '选择 Harness',
  'runtimes.selectHarnessHint': '从已安装的已知 Harness 中选择,或选“自定义命令”。',
  'runtimes.harnessCustom': '自定义命令',
  'runtimes.toggleEnabled': '启用 {name}',
  'runtimes.sourceConfig': '来自配置',
  'runtimes.edit': '编辑',
  'runtimes.delete': '删除',
  'runtimes.createTitle': '注册外部 Harness',
  'runtimes.fieldId': 'ID',
  'runtimes.fieldIdHint': '小写字母、数字与连字符,如 devin。',
  'runtimes.fieldDisplayName': '显示名称',
  'runtimes.fieldCommand': '启动命令',
  'runtimes.fieldArgs': '启动参数(逗号分隔)',
  'runtimes.fieldArgsHint': '例如 acp。',
  'runtimes.fieldFlavor': 'ACP 风味(可选)',
  'runtimes.fieldFlavorHint': '仅在 Harness 需要时填写。',
  'runtimes.envKeysTitle': '环境变量',
  'runtimes.envKeysHint': '值只保存在 Host,不会回显;留空保留已保存的值。',
  'runtimes.envValuePlaceholder': '输入值',
  'runtimes.useSavedValue': '使用已保存的值',
  'runtimes.envSavedNotice': '已保存的环境变量值不会回显;留空将保留 Host 上的值。',
  'runtimes.modelsTitle': '模型',
  'runtimes.modelsNotFetched': '尚未获取模型。',
  'runtimes.modelsEmpty': '该 Harness 未报告模型。',
  'runtimes.discover': '获取模型',
  'runtimes.discovering': '获取中…',
  'runtimes.discoverError': '获取模型失败:{message}',
  'runtimes.reasoningLevels': '推理等级：{levels}',
  'runtimes.reasoningNone': '该 Harness 未报告推理等级。',
  'runtimes.fieldEnvPolicy': '环境变量策略',
  'runtimes.envPolicyMinimal': '最小(推荐)',
  'runtimes.envPolicyInherit': '继承 Host 全部环境',
  'runtimes.envPolicyHint': '最小:仅系统基础变量和你显式透传的变量。',
  'runtimes.fieldNativeSubagents': '新会话的子智能体',
  'runtimes.fieldPassEnv': '透传的变量名(逗号分隔)',
  'runtimes.passEnvHint': '仅变量名;值只从 Host 读取。',
  'runtimes.fieldEnv': 'KEY=VALUE 环境变量',
  'runtimes.envHint': '留空保留 Host 上的值。',
  'runtimes.envInvalid': '环境变量格式错误:{line}',
  'runtimes.probe': '连接检测',
  'runtimes.probeReachable': '可达,认证 {auth},{version}',
  'runtimes.probeUnreachable': '不可达:{problems}',
  'runtimes.advanced': '高级设置',
  'runtimes.placeholderId': 'devin',
  'runtimes.placeholderDisplayName': 'Devin',
  'runtimes.placeholderCommand': 'devin',
  'runtimes.placeholderArgs': 'acp',
  'runtimes.placeholderPassEnv': 'HTTPS_PROXY, OPENAI_API_KEY',
  'runtimes.placeholderEnv': 'OPENAI_API_KEY=sk-…',
  'runtimes.unknownVersion': '未知',
  'runtimes.fieldRequired': '必填。',
  'runtimes.idInvalid': 'ID 只能包含小写字母、数字与连字符。',
  'runtimes.envNameInvalid': '变量名无效:{name}',
  'runtimes.save': '保存',
  'runtimes.saving': '保存中…',
  'runtimes.cancel': '取消',
  'runtimes.saveError': '保存失败:{message}',
  'runtimes.actionError': '操作失败:{message}',
  'runtimes.loadError': '无法读取 Harness 列表:{message}',
}

/** English dictionary. */
export const en: Record<ExternalAgentKey, string> = {
  'node.reasoning': 'Think',
  'node.tool.kind.execute': 'Bash',
  'node.tool.kind.read': 'Read',
  'node.tool.kind.edit': 'Edit',
  'node.tool.kind.delete': 'Delete',
  'node.tool.kind.move': 'Move',
  'node.tool.kind.search': 'Search',
  'node.tool.kind.fetch': 'Fetch',
  'node.tool.kind.think': 'Think',
  'node.tool.kind.switch-mode': 'Switch mode',
  'node.tool.kind.other': 'Tool call',
  'node.tool.input': 'IN',
  'node.tool.output': 'OUT',
  'node.tool.terminal': 'Terminal {id} — its output lives in the harness terminal',
  'node.plan.title': 'Update to-do list',
  'node.notice.turn.refused': 'Turn refused',
  'node.notice.turn.maxTokens': 'Turn stopped at the token limit',
  'node.notice.turn.maxTurnRequests': 'Turn stopped at the request limit',
  'node.notice.turn.failed': 'Turn failed',
  'node.notice.runtime.failed': 'External harness failed',
  'node.sessionMessage.unknownParty': 'unknown session',
  'node.sessionMessage.title': 'Task message received',
  'row.running': 'Running',
  'row.failed': 'Failed',
  'row.stopped': 'Stopped',
  'plan.completed': '{done}/{total} completed',
  'plan.status.completed': 'Completed',
  'plan.status.inProgress': 'In progress',
  'plan.status.pending': 'Pending',
  'node.tool.sessionRef': 'Session {id}',
  'child.source': 'Subagent',
  'child.readonly': 'Read-only',
  'child.activity.running': 'Running',
  'child.activity.requiresAction': 'Requires action',
  'child.activity.idle': 'Idle',
  'child.activity.unknown': 'Unknown',
  'child.activity.unconfirmed': 'Unconfirmed',
  'child.activity.disconnected': 'Disconnected',
  'child.stop': 'Stop',
  'child.stopError': 'Stop failed: {message}',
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
  'terminal.commandLine': 'Command line {line}',
  'terminal.signal': 'Signal {signal}',
  'terminal.exitCode': 'Exit code {exitCode}',
  'terminal.noExitCode': 'No exit code',
  'terminal.running': 'Running',
  'terminal.failed': 'Failed',
  'terminal.done': 'Done',
  'terminal.copy': 'Copy',
  'terminal.copied': 'Copied',
  'terminal.noOutput': 'No output',
  'terminal.collapseAria': 'Collapse output',
  'terminal.collapse': 'Collapse',
  'terminal.expandAria': 'Expand {count} more output lines',
  'terminal.expand': 'Expand {count} more lines',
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
  'config.subagents': 'Subagents',
  'config.dshDelegation': 'Delegate through DSH and track tasks in the Subagents panel.',
  'config.nativeDelegation': 'Use the external harness’s built-in subagents.',
  'task.start': 'Create subagent',
  'task.status': 'List subagents',
  'task.cancel': 'Interrupt agent',
  'task.starting': 'Starting',
  'task.unknown': 'Status unknown',
  'task.running': 'Running',
  'task.completed': 'Completed',
  'task.failed': 'Failed',
  'task.cancelled': 'Cancelled',
  'task.interrupted': 'Interrupted',
  'task.empty': 'No tasks',
  'task.truncated': 'Result truncated',
  'task.result': 'Agent response',
  'task.count': '{count} agents',
  'task.prompt': 'Task',
  'config.nativeSubagents': 'DSH Subagent',
  'config.externalSubagents': 'Native Subagent',
  'mode.aria': 'External harness mode: {name}',
  'status.starting': 'Starting',
  'status.idle': 'Idle',
  'status.running': 'Running',
  'status.detached': 'Detached',
  'status.closing': 'Closing',
  'status.closed': 'Closed',
  'status.failed': 'Failed',
  'redirect.draftKept': 'The draft carries session-scoped data and stays in the original session',
  'redirect.transferFailed': 'The draft could not be transferred and stays in the original session',
  'runtimes.nav': 'Harnesses',
  'runtimes.title': 'External harnesses',
  'runtimes.description': 'When enabled, harness models appear in the native model picker.',
  'runtimes.add': 'Add',
  'runtimes.empty': 'No external harness registered yet.',
  'runtimes.detect': 'Refresh',
  'runtimes.detectFailed': 'Automatic detection failed; fill the fields manually.',
  'runtimes.noDetected': 'No known harness detected; fill the fields manually.',
  'runtimes.selectHarness': 'Harness',
  'runtimes.selectHarnessHint': 'Pick an installed known harness, or use a custom command.',
  'runtimes.harnessCustom': 'Custom command',
  'runtimes.toggleEnabled': 'Enable {name}',
  'runtimes.sourceConfig': 'From config',
  'runtimes.edit': 'Edit',
  'runtimes.delete': 'Delete',
  'runtimes.createTitle': 'Register an external harness',
  'runtimes.fieldId': 'ID',
  'runtimes.fieldIdHint': 'Lowercase letters, digits and hyphens, e.g. devin.',
  'runtimes.fieldDisplayName': 'Display name',
  'runtimes.fieldCommand': 'Command',
  'runtimes.fieldArgs': 'Arguments (comma separated)',
  'runtimes.fieldArgsHint': 'For example acp.',
  'runtimes.fieldFlavor': 'ACP flavor (optional)',
  'runtimes.fieldFlavorHint': 'Only when the harness needs one.',
  'runtimes.envKeysTitle': 'Environment variables',
  'runtimes.envKeysHint':
    'Values stay on the Host and are never shown; leave a field blank to keep the saved value.',
  'runtimes.envValuePlaceholder': 'Enter a value',
  'runtimes.useSavedValue': 'Using the saved value',
  'runtimes.envSavedNotice':
    'Saved environment values are never shown; leave a field blank to keep the Host-side value.',
  'runtimes.modelsTitle': 'Models',
  'runtimes.modelsNotFetched': 'No models fetched yet.',
  'runtimes.modelsEmpty': 'This harness reports no models.',
  'runtimes.discover': 'Fetch models',
  'runtimes.discovering': 'Fetching…',
  'runtimes.discoverError': 'Could not fetch models: {message}',
  'runtimes.reasoningLevels': 'Reasoning levels: {levels}',
  'runtimes.reasoningNone': 'This harness reports no reasoning levels.',
  'runtimes.fieldEnvPolicy': 'Environment policy',
  'runtimes.envPolicyMinimal': 'Minimal (recommended)',
  'runtimes.envPolicyInherit': 'Inherit the full Host environment',
  'runtimes.envPolicyHint': 'Minimal: system base variables and the names you pass through only.',
  'runtimes.fieldNativeSubagents': 'Subagents for new sessions',
  'runtimes.fieldPassEnv': 'Passed-through names (comma separated)',
  'runtimes.passEnvHint': 'Names only; values stay on the Host.',
  'runtimes.fieldEnv': 'Environment (KEY=VALUE)',
  'runtimes.envHint': 'Leave empty to keep the Host-side values.',
  'runtimes.envInvalid': 'Malformed environment entry: {line}',
  'runtimes.probe': 'Test connection',
  'runtimes.probeReachable': 'Reachable, auth {auth}, {version}',
  'runtimes.probeUnreachable': 'Unreachable: {problems}',
  'runtimes.advanced': 'Advanced settings',
  'runtimes.placeholderId': 'devin',
  'runtimes.placeholderDisplayName': 'Devin',
  'runtimes.placeholderCommand': 'devin',
  'runtimes.placeholderArgs': 'acp',
  'runtimes.placeholderPassEnv': 'HTTPS_PROXY, OPENAI_API_KEY',
  'runtimes.placeholderEnv': 'OPENAI_API_KEY=sk-…',
  'runtimes.unknownVersion': 'Unknown',
  'runtimes.fieldRequired': 'Required.',
  'runtimes.idInvalid': 'Use lowercase letters, digits and hyphens.',
  'runtimes.envNameInvalid': 'Invalid variable name: {name}',
  'runtimes.save': 'Save',
  'runtimes.saving': 'Saving…',
  'runtimes.cancel': 'Cancel',
  'runtimes.saveError': 'Could not save: {message}',
  'runtimes.actionError': 'Action failed: {message}',
  'runtimes.loadError': 'Could not read the harness list: {message}',
}
