import type { RuntimeSessionId } from '@dsh-ear/contracts'
import type { BindingStore } from '@dsh-ear/core'

interface CreateRequest {
  readonly sessionId?: string
  readonly cwd?: string
  readonly workspaceId?: string
  readonly agentPreset?: string
}

interface SessionController {
  create(request: CreateRequest): Promise<unknown>
}

/**
 * Cold blank reuse bypasses agentPresets.select: the controller attempts a
 * native resume before our creation veto can decline ownership. Drop only
 * the optional reuse hint on New Chat, never on resume/prompt. Let DSH mint
 * the identity, validate placement and attach the new chat as usual.
 */
export function installBlankReuseGuard(
  host: { get(name: 'sessionController'): unknown },
  bindings: Pick<BindingStore, 'get'>,
): () => void {
  const controller = host.get('sessionController') as SessionController | undefined
  if (typeof controller?.create !== 'function') return () => {}
  const original = controller.create
  const own = Object.getOwnPropertyDescriptor(controller, 'create')
  const guarded = async function (this: SessionController, request: CreateRequest) {
    if (request.sessionId !== undefined) {
      const binding = await bindings.get(request.sessionId as RuntimeSessionId)
      if (binding?.host?.kind === 'dsh' && binding.status === 'closed') {
        const { sessionId: _hint, ...fresh } = request
        return original.call(this, fresh)
      }
    }
    return original.call(this, request)
  }
  controller.create = guarded
  return () => {
    if (controller.create !== guarded) return
    if (own) Object.defineProperty(controller, 'create', own)
    else Reflect.deleteProperty(controller, 'create')
  }
}
