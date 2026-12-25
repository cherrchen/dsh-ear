/**
 * Unit tests for capability negotiation: agent-reported ACP capabilities map
 * onto the framework contract; nothing is claimed that was not advertised.
 */

import { describe, expect, it } from 'vitest'
import type { AgentCapabilities as AcpAgentCapabilities } from '@agentclientprotocol/sdk'
import {
  mapAgentCapabilities,
  refineSessionCapabilities,
  resumeStrategyFor,
} from '../../src/protocol/capabilities.ts'

const FULL: AcpAgentCapabilities = {
  loadSession: true,
  promptCapabilities: { image: true, audio: true, embeddedContext: true },
  mcpCapabilities: { http: true, sse: true },
  sessionCapabilities: {
    list: {},
    delete: {},
    resume: {},
    close: {},
    systemPrompt: {},
  },
}

describe('mapAgentCapabilities', () => {
  it('maps a fully-capable agent', () => {
    const caps = mapAgentCapabilities(FULL)
    expect(caps.session.resume.supported).toBe(true)
    expect(caps.session.load.supported).toBe(true)
    expect(caps.session.list.supported).toBe(true)
    expect(caps.session.close.supported).toBe(true)
    expect(caps.session.fork.supported).toBe(false)
    expect(caps.session.steering.supported).toBe(false)
    expect(caps.session.cancel.supported).toBe(true)
    expect(caps.session.systemPromptAppend?.supported).toBe(true)
    expect(caps.input.image.supported).toBe(true)
    expect(caps.input.audio.supported).toBe(true)
    expect(caps.input.embeddedResource.supported).toBe(true)
    expect(caps.input.resourceLink.supported).toBe(true)
    expect(caps.tools.injection).toBe('session-start')
    expect(caps.tools.transports).toEqual(['stdio', 'http', 'sse'])
    expect(caps.permissionRequests.supported).toBe(true)
    expect(caps.plans.supported).toBe(true)
    expect(caps.configuration.supported).toBe(false)
    // Usage is only ever claimed after a live `usage.reported` update.
    expect(caps.usageReporting).toMatchObject({ supported: false, reason: 'no usage observed' })
    expect(caps.cacheManagement).toMatchObject({
      supported: false,
      reason: 'no negotiated cache operation',
    })
  })

  it('maps a minimal agent (no capabilities object at all)', () => {
    const caps = mapAgentCapabilities(undefined)
    expect(caps.session.resume.supported).toBe(false)
    expect(caps.session.load.supported).toBe(false)
    expect(caps.session.close.supported).toBe(false)
    expect(caps.input.image.supported).toBe(false)
    expect(caps.input.audio.supported).toBe(false)
    expect(caps.input.embeddedResource.supported).toBe(false)
    expect(caps.input.resourceLink.supported).toBe(true)
    expect(caps.tools.injection).toBe('session-start')
    expect(caps.tools.transports).toEqual(['stdio'])
    expect(caps.session.cancel.supported).toBe(true)
    expect(caps.session.systemPromptAppend?.supported).toBe(false)
  })

  it('maps load-without-resume and neither', () => {
    const loadOnly = mapAgentCapabilities({ loadSession: true })
    expect(loadOnly.session.load.supported).toBe(true)
    expect(loadOnly.session.resume.supported).toBe(false)

    const neither = mapAgentCapabilities({ loadSession: false })
    expect(neither.session.load.supported).toBe(false)
    expect(neither.session.resume.supported).toBe(false)
  })

  it('reports unsupported reasons', () => {
    const caps = mapAgentCapabilities({})
    expect(caps.session.steering).toMatchObject({ supported: false })
    expect(caps.session.fork).toMatchObject({ supported: false })
    expect(caps.session.systemPromptAppend).toMatchObject({ supported: false })
    expect(caps.input.image).toMatchObject({ supported: false })
  })
})

describe('resumeStrategyFor', () => {
  it('prefers resume, then load, then none', () => {
    expect(resumeStrategyFor(mapAgentCapabilities(FULL))).toBe('resume')
    expect(resumeStrategyFor(mapAgentCapabilities({ loadSession: true }))).toBe('load')
    expect(resumeStrategyFor(mapAgentCapabilities({}))).toBe('none')
  })
})

describe('refineSessionCapabilities', () => {
  it('enables configuration only when the session reported options or modes', () => {
    const base = mapAgentCapabilities(FULL)
    expect(base.configuration.supported).toBe(false)
    const refined = refineSessionCapabilities(base, { hasConfiguration: true })
    expect(refined.configuration).toEqual({ supported: true })
    const plain = refineSessionCapabilities(base, { hasConfiguration: false })
    expect(plain.configuration.supported).toBe(false)
  })
})
