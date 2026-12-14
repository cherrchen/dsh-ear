/**
 * Virtual model routes: every enabled external runtime advertises its declared
 * models through the NATIVE model catalog (`ctx.llm.registerAdapter`), so the
 * native picker lists `<runtime-id>/<model>` exactly like a real provider.
 *
 * The virtual provider is a ROUTING LABEL, never an inference backend. Its
 * `stream()` fails closed with `NO_ADAPTER`: no HTTP request is made, no ACP
 * session is proxied, and no bytes of the external harness are turned into
 * assistant tokens. Actual scheduling happens through the promotion path (a
 * native blank Session that selects a virtual model is replaced by an
 * ExternalAgent session in the same workspace) and through the ExternalAgent's
 * own model face (same-runtime switches map onto the harness's model config).
 */

import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { unsupported } from '@dsh-ear/contracts'
import type { RuntimeReasoning } from './runtime-config.ts'

/** One routable virtual provider: a runtime id, its discovered models, and reasoning levels. */
export interface VirtualModelRoute {
  readonly providerId: string
  readonly displayName: string
  readonly models: readonly string[]
  /** Reasoning levels the harness reported during discovery, when any. */
  readonly reasoning?: RuntimeReasoning
}

/** Immutable snapshot of every routable virtual provider at one instant. */
export type VirtualModelRoutes = readonly VirtualModelRoute[]

/**
 * The single adapter registered for every virtual provider route. Routes are
 * replaced atomically through the registration handle whenever the runtime
 * configuration changes.
 */
export class VirtualModelAdapter extends LlmAdapter {
  private routes: VirtualModelRoutes = []

  /**
   * @param routes - initial route snapshot (may be empty until the first refresh).
   */
  constructor(routes: VirtualModelRoutes = []) {
    super()
    this.routes = routes
  }

  /** Replace the visible route snapshot (called from the owning service). */
  setRoutes(routes: VirtualModelRoutes): void {
    this.routes = routes
  }

  /** The current route snapshot. */
  getRoutes(): VirtualModelRoutes {
    return this.routes
  }

  /** Find one route by provider id. */
  routeOf(provider: string): VirtualModelRoute | undefined {
    return this.routes.find((route) => route.providerId === provider)
  }

  override providerInfo(provider: string): { id: string; name: string } {
    const route = this.routeOf(provider)
    if (route === undefined) {
      throw new LlmError(`unknown virtual provider "${provider}"`, 'NO_ADAPTER')
    }
    return { id: route.providerId, name: route.displayName }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const route = this.routeOf(provider)
    if (route === undefined) return []
    return route.models.map((model) => ({ provider: route.providerId, id: model, name: model }))
  }

  override async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const route = this.routeOf(provider)
    if (route === undefined || !route.models.includes(model)) {
      throw new LlmError(
        `virtual model "${provider}/${model}" is not declared by any enabled external runtime`,
        'NO_ADAPTER',
      )
    }
    if (route.reasoning === undefined) return { provider, id: model, name: model }
    return {
      provider,
      id: model,
      name: model,
      reasoning: {
        efforts: route.reasoning.efforts.map((effort) => ({
          id: ReasoningEffortId(effort.id),
          name: effort.name,
          ...(effort.description === undefined ? {} : { description: effort.description }),
        })),
        ...(route.reasoning.defaultEffort === undefined
          ? {}
          : { defaultEffort: ReasoningEffortId(route.reasoning.defaultEffort) }),
      },
    }
  }

  /**
   * A virtual model is never an inference endpoint: any attempt to run a model
   * turn through it fails closed instead of proxying the external harness.
   */
  override stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    return {
      [Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
        return {
          next(): Promise<IteratorResult<StreamChunk>> {
            return Promise.reject(
              unsupported(
                'llm.stream',
                'virtual external-runtime models are routing labels only: the external agent harness runs outside the native model loop',
              ),
            )
          },
        }
      },
    }
  }
}
