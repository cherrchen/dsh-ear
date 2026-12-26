/**
 * Content translation between the framework's protocol-neutral content
 * vocabulary and ACP `ContentBlock`s (both directions).
 *
 * @module @dsh-ear/adapter-acp/protocol/content
 */

import type {
  ContentBlock,
  EmbeddedResource,
  ImageContent as AcpImageContent,
  ToolCallContent as AcpToolCallContent,
} from '@agentclientprotocol/sdk'
import type { InputContent, InputItem, OutputContent, ToolCallContent } from '@dsh-ear/contracts'
import { RuntimeError } from '@dsh-ear/contracts'

function invalidInput(message: string): RuntimeError {
  return new RuntimeError('INVALID_INPUT', message)
}

function toImageBlock(content: Extract<InputContent, { type: 'image' }>): ContentBlock {
  // ACP requires inline base64 `data`; a uri-only image has no wire form.
  if (content.data === undefined) {
    throw invalidInput('image content requires inline data; uri-only images are not supported over ACP')
  }
  const block: AcpImageContent & { type: 'image' } = {
    type: 'image',
    data: content.data,
    mimeType: content.mimeType,
    ...(content.uri === undefined ? {} : { uri: content.uri }),
  }
  return block
}

function toAudioBlock(content: Extract<InputContent, { type: 'audio' }>): ContentBlock {
  return { type: 'audio', data: content.data, mimeType: content.mimeType }
}

function toResourceLinkBlock(content: Extract<InputContent, { type: 'resource-link' }>): ContentBlock {
  return {
    type: 'resource_link',
    uri: content.uri,
    name: content.name,
    ...(content.mimeType === undefined ? {} : { mimeType: content.mimeType }),
  }
}

function toResourceBlock(content: Extract<InputContent, { type: 'resource' }>): ContentBlock {
  const resource: EmbeddedResource['resource'] =
    content.text !== undefined
      ? {
          uri: content.uri,
          text: content.text,
          ...(content.mimeType === undefined ? {} : { mimeType: content.mimeType }),
        }
      : content.blob !== undefined
        ? {
            uri: content.uri,
            blob: content.blob,
            ...(content.mimeType === undefined ? {} : { mimeType: content.mimeType }),
          }
        : (() => {
            throw invalidInput('embedded resource content requires text or blob')
          })()
  return { type: 'resource', resource }
}

function toContentBlock(content: InputContent): ContentBlock {
  switch (content.type) {
    case 'text':
      return { type: 'text', text: content.text }
    case 'image':
      return toImageBlock(content)
    case 'audio':
      return toAudioBlock(content)
    case 'resource-link':
      return toResourceLinkBlock(content)
    case 'resource':
      return toResourceBlock(content)
  }
}

/**
 * Flatten turn items into the `prompt` array of `session/prompt`. Throws
 * {@link RuntimeError} `INVALID_INPUT` for content ACP cannot carry.
 */
export function toPromptBlocks(items: readonly InputItem[]): ContentBlock[] {
  const blocks: ContentBlock[] = []
  for (const item of items) {
    for (const content of item.content) {
      blocks.push(toContentBlock(content))
    }
  }
  return blocks
}

function fromImageBlock(block: AcpImageContent & { type: 'image' }): OutputContent {
  return {
    type: 'image',
    mimeType: block.mimeType,
    ...(block.data === undefined || block.data === '' ? {} : { data: block.data }),
    ...(block.uri === undefined || block.uri === null ? {} : { uri: block.uri }),
  }
}

function fromResourceBlock(block: Extract<ContentBlock, { type: 'resource' }>): OutputContent {
  const resource = block.resource
  if ('text' in resource && resource.text !== undefined) {
    return {
      type: 'resource',
      uri: resource.uri,
      text: resource.text,
      ...(resource.mimeType === undefined || resource.mimeType === null
        ? {}
        : { mimeType: resource.mimeType }),
    }
  }
  if ('blob' in resource && resource.blob !== undefined) {
    return {
      type: 'resource',
      uri: resource.uri,
      blob: resource.blob,
      ...(resource.mimeType === undefined || resource.mimeType === null
        ? {}
        : { mimeType: resource.mimeType }),
    }
  }
  return { type: 'resource', uri: resource.uri }
}

/** ACP `ContentBlock` → framework `OutputContent`. */
export function contentBlockToOutput(block: ContentBlock): OutputContent {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'image':
      return fromImageBlock(block)
    case 'audio':
      return { type: 'audio', mimeType: block.mimeType, data: block.data }
    case 'resource_link':
      return {
        type: 'resource-link',
        uri: block.uri,
        name: block.name,
        ...(block.mimeType === undefined || block.mimeType === null ? {} : { mimeType: block.mimeType }),
      }
    case 'resource':
      return fromResourceBlock(block)
  }
}

function toolContentToContract(item: AcpToolCallContent): ToolCallContent | undefined {
  switch (item.type) {
    case 'content':
      return { type: 'content', content: contentBlockToOutput(item.content) }
    case 'diff':
      return {
        type: 'diff',
        path: item.path,
        newText: item.newText,
        ...(item.oldText === undefined || item.oldText === null ? {} : { oldText: item.oldText }),
      }
    case 'terminal':
      return { type: 'terminal', terminalId: item.terminalId }
    case 'session':
      return { type: 'session', sessionId: item.sessionId }
  }
}

/** Map ACP tool-call content entries; unrepresentable kinds are dropped. */
export function toolCallContentsToContract(
  items: readonly AcpToolCallContent[] | null | undefined,
): ToolCallContent[] {
  if (items === null || items === undefined) return []
  const out: ToolCallContent[] = []
  for (const item of items) {
    const mapped = toolContentToContract(item)
    if (mapped !== undefined) out.push(mapped)
  }
  return out
}
