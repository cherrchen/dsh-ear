/**
 * Unit tests for content translation (InputContent → ContentBlock and back)
 * and tool-call content mapping.
 */

import { describe, expect, it } from 'vitest'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import { brandId } from '@dsh-ear/contracts'
import type { InputItem } from '@dsh-ear/contracts'
import {
  contentBlockToOutput,
  toPromptBlocks,
  toolCallContentsToContract,
} from '../../src/protocol/content.ts'

function item(content: InputItem['content']): InputItem {
  return { id: brandId<InputItem['id']>('in-1'), content }
}

describe('toPromptBlocks', () => {
  it('maps every supported content kind', () => {
    const blocks = toPromptBlocks([
      item([
        { type: 'text', text: 'hello' },
        { type: 'image', mimeType: 'image/png', data: 'aGk=' },
        { type: 'audio', mimeType: 'audio/wav', data: 'UklH' },
        { type: 'resource-link', uri: 'file:///x', name: 'x', mimeType: 'text/plain' },
        { type: 'resource', uri: 'file:///y', text: 'body', mimeType: 'text/plain' },
        { type: 'resource', uri: 'file:///z', blob: 'aGk=' },
      ]),
    ])
    expect(blocks).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'image', data: 'aGk=', mimeType: 'image/png' },
      { type: 'audio', data: 'UklH', mimeType: 'audio/wav' },
      { type: 'resource_link', uri: 'file:///x', name: 'x', mimeType: 'text/plain' },
      {
        type: 'resource',
        resource: { uri: 'file:///y', text: 'body', mimeType: 'text/plain' },
      },
      { type: 'resource', resource: { uri: 'file:///z', blob: 'aGk=' } },
    ])
  })

  it('flattens multiple items', () => {
    const blocks = toPromptBlocks([
      item([{ type: 'text', text: 'a' }]),
      { id: brandId<InputItem['id']>('in-2'), content: [{ type: 'text', text: 'b' }] },
    ])
    expect(blocks).toEqual([
      { type: 'text', text: 'a' },
      { type: 'text', text: 'b' },
    ])
  })

  it('rejects a uri-only image (ACP requires inline data)', () => {
    expect(() =>
      toPromptBlocks([item([{ type: 'image', mimeType: 'image/png', uri: 'file:///i.png' }])]),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
  })

  it('rejects an embedded resource with neither text nor blob', () => {
    expect(() => toPromptBlocks([item([{ type: 'resource', uri: 'file:///e' }])])).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })
})

describe('contentBlockToOutput', () => {
  it('maps text, image, audio, resource_link and resource', () => {
    const blocks: ContentBlock[] = [
      { type: 'text', text: 't' },
      { type: 'image', data: 'aGk=', mimeType: 'image/png', uri: 'file:///i' },
      { type: 'audio', data: 'UklH', mimeType: 'audio/wav' },
      { type: 'resource_link', uri: 'file:///r', name: 'r', mimeType: 'text/plain' },
      {
        type: 'resource',
        resource: { uri: 'file:///e', text: 'body', mimeType: 'text/plain' },
      },
      { type: 'resource', resource: { uri: 'file:///b', blob: 'aGk=' } },
    ]
    expect(blocks.map(contentBlockToOutput)).toEqual([
      { type: 'text', text: 't' },
      { type: 'image', mimeType: 'image/png', data: 'aGk=', uri: 'file:///i' },
      { type: 'audio', mimeType: 'audio/wav', data: 'UklH' },
      { type: 'resource-link', uri: 'file:///r', name: 'r', mimeType: 'text/plain' },
      { type: 'resource', uri: 'file:///e', text: 'body', mimeType: 'text/plain' },
      { type: 'resource', uri: 'file:///b', blob: 'aGk=' },
    ])
  })
})

describe('toolCallContentsToContract', () => {
  it('maps content/diff/terminal and session references as display-only references', () => {
    const mapped = toolCallContentsToContract([
      { type: 'content', content: { type: 'text', text: 'out' } },
      { type: 'diff', path: '/f', oldText: null, newText: 'n' },
      { type: 'terminal', terminalId: 't1' },
      { type: 'session', sessionId: 's', sessionTitle: 't', updatedAt: null } as never,
    ])
    expect(mapped).toEqual([
      { type: 'content', content: { type: 'text', text: 'out' } },
      { type: 'diff', path: '/f', newText: 'n' },
      { type: 'terminal', terminalId: 't1' },
      { type: 'session', sessionId: 's' },
    ])
  })

  it('returns empty for null/undefined', () => {
    expect(toolCallContentsToContract(null)).toEqual([])
    expect(toolCallContentsToContract(undefined)).toEqual([])
  })
})
