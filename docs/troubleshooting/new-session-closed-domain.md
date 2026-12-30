# 插件重载后新建会话报错 `domain 'dsh_ear' is closed`

## 症状与恢复

工作区已有空白会话时，点击「新建会话」可能提示 `gateway/internal: domain 'dsh_ear' is closed`。在同一 DSH 进程中停用再启用插件服务行可以触发此问题。错误指向旧插件实例的存储句柄，单凭这条提示无法判定会话记录损坏。

等正在执行的回合结束，安装修复包后完整重启 DSH 宿主进程。只刷新网页或再次热加载插件无法清除旧版遗留在宿主中的方法。无需删除会话或清空存储目录。

## 原因

工作区尝试复用空白会话时会向 `sessionController.create` 传入 `sessionId`。[空白会话复用守卫](../architecture/dsh-integration.md)会读取绑定，排除已关闭的外部会话。Cordis 读取服务方法时可能每次返回不同的代理对象。旧版卸载逻辑用方法引用判断守卫是否仍在，误判后跳过了恢复。重载后，新守卫调用旧守卫，后者继续读取已经关闭的绑定存储。没有复用提示的请求不会触发这次读取。

## 修复与验证

`installServiceGuard` 通过自身属性描述符识别已安装的方法。卸载时恢复原描述符或原型继承关系。若其他插件已接管方法，保留其修改，并让被保留的旧守卫直接转发给原方法。存储在服务运行期间发生的实际错误仍然会向调用方报告。

`tests/integration/dsh-host-lifecycle.spec.ts` 在真实 Web 宿主中创建空白外部会话，停用再启用 `dsh-ear-service`，验证新建原生会话、复用原生空白会话和跳过已关闭外部会话。原外部会话的绑定状态应只在显式关闭时改变。

若报错包含 `scope key is already bound`，参见[原生 preset 复用失败](./new-session-fails-scope-key-already-bound.md)。
