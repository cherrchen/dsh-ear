/**
 * Client entry-face coverage: the browser half's inject declaration, channel
 * re-export, and a mount smoke against a stub context.
 *
 * This spec compiles under `tsconfig.test-client.json` — the client face's
 * module merges (`Context.sessions: ISessions`, the SlotMap keys, JSX) must
 * never share a program with the host face's (`Context.sessions:
 * SessionStore`), so it is excluded from `tsconfig.test.json`.
 */

import { describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { CHANNEL, apply as clientApply, inject as clientInject } from '../src/client/index.ts'

/** One slot registration captured by the stub context. */
interface Registration {
  readonly name: string
  readonly [option: string]: unknown
}

/**
 * Minimal client-context stub: every service `apply()` touches, no behavior.
 * `slots.inject` invokes its factory so the register calls are exercised too,
 * and registrations are captured so the settings contribution can be asserted.
 */
function stubClientContext(): { ctx: ClientContext; registrations: Registration[] } {
  const dispose = () => {}
  const registrations: Registration[] = []
  const ctx = {
    get: (name: string) =>
      name === 'connection' ? { rpc: { call: async () => ({ ok: true, value: [] }) } } : undefined,
    sessions: {},
    effect: (callback: () => unknown) => {
      const result = callback()
      return typeof result === 'function' ? result : dispose
    },
    locale: {
      register: () => dispose,
      bind: () => (key: string) => (key === 'runtimes.nav' ? 'Harnesses' : key),
    },
    uiConversation: { events: { register: () => dispose } },
    slots: {
      inject: (_key: string, factory: () => unknown) => {
        factory()
        return dispose
      },
      register: (options: Registration) => {
        registrations.push(options)
        return dispose
      },
    },
  }
  return { ctx: ctx as unknown as ClientContext, registrations }
}

describe('client entry face', () => {
  it('shares the wire channel and declares its service seam', () => {
    expect(CHANNEL).toBe('/dsh-ear')
    expect(clientInject).toEqual([
      'slots',
      'locale',
      'connection',
      'sessions',
      'uiConversation',
      'conversation',
    ])
  })

  it('applies cleanly against a stub context', () => {
    expect(() => clientApply(stubClientContext().ctx)).not.toThrow()
  })

  it('registers the settings section with its nav label and glyph', () => {
    const { ctx, registrations } = stubClientContext()
    clientApply(ctx)
    const section = registrations.find(
      (entry) => entry.name === 'settings.section' && entry.id === 'external-runtimes',
    )
    expect(section).toBeDefined()
    // The shell renders this as the nav row text; a missing label degrades the
    // whole row to an icon (the defect this test guards).
    const label = section?.label as (() => string) | undefined
    expect(label?.()).toBe('Harnesses')
    expect(
      registrations.some(
        (entry) => entry.name === 'settings.section.icon' && entry.id === 'external-runtimes',
      ),
    ).toBe(true)
    expect(registrations.find((entry) => entry.name === 'conversation.input.model.options')).toMatchObject({
      id: 'external-native-subagents',
      order: -10,
    })
    const mode = registrations.find(
      (entry) => entry.name === 'conversation.input.left' && entry.id === 'external-agent-mode',
    )
    expect(mode).toMatchObject({ order: -1000, locale: 'external-agent' })
  })
})
