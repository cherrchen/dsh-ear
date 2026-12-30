/**
 * Virtual model routes: every enabled external runtime advertises its declared
 * models through the NATIVE model catalog (`ctx.llm.registerAdapter`), so the
 * native picker lists `<runtime-id>/<model>` exactly like a real provider.
 *
 * Ordinary sessions use promotion. Only a live DSH spawn child can
 * resolve its virtual route through the injected child stream.
 */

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
export async function createVirtualModelAdapter(
  routes: VirtualModelRoutes = [],
  childStream?: (options: GenerateOptions) => AsyncIterable<StreamChunk> | undefined,
) {
  // The base class is owned by an optional peer. Resolve it only when
  // registering a route, and preserve import failures for the caller.
  const { LlmAdapter, LlmError, ReasoningEffortId } = await import('@deepseek-ai/dsh-llm')
  class VirtualModelAdapter extends LlmAdapter {
    /** Replace the visible route snapshot (called from the owning service). */
    setRoutes(next: VirtualModelRoutes): void {
      routes = next
    }

    /** The current route snapshot. */
    getRoutes(): VirtualModelRoutes {
      return routes
    }

    /** Find one route by provider id. */
    routeOf(provider: string): VirtualModelRoute | undefined {
      return routes.find((route) => route.providerId === provider)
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
     * Fail closed outside the scoped DSH subagent path.
     */
    override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      if (
        options.sessionId &&
        !options.purpose &&
        this.routeOf(options.provider)?.models.includes(options.model)
      ) {
        const stream = childStream?.(options)
        if (stream) return stream
      }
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
  return new VirtualModelAdapter()
}

export type VirtualModelAdapter = Awaited<ReturnType<typeof createVirtualModelAdapter>>
