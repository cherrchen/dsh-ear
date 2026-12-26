/**
 * Content vocabulary for input submitted to a harness and output observed
 * from it. Protocol-neutral: adapters translate to and from their wire forms.
 *
 * @module @dsh-ear/contracts/content
 */

/** Plain text. */
export interface TextContent {
  readonly type: 'text'
  readonly text: string
}

/** An image, inline (base64) or by URI. */
export interface ImageContent {
  readonly type: 'image'
  readonly mimeType: string
  readonly data?: string
  readonly uri?: string
}

/** Audio, inline (base64). */
export interface AudioContent {
  readonly type: 'audio'
  readonly mimeType: string
  readonly data: string
}

/** A reference the harness resolves itself. */
export interface ResourceLinkContent {
  readonly type: 'resource-link'
  readonly uri: string
  readonly name: string
  readonly mimeType?: string
}

/** Resource content embedded inline. Exactly one of `text` / `blob` is present. */
export interface EmbeddedResourceContent {
  readonly type: 'resource'
  readonly uri: string
  readonly mimeType?: string
  readonly text?: string
  readonly blob?: string
}

/** Content accepted as user input. */
export type InputContent =
  TextContent | ImageContent | AudioContent | ResourceLinkContent | EmbeddedResourceContent

/** Content observed in harness output. */
export type OutputContent = InputContent

/** One file change the harness reported for a tool call. */
export interface DiffContent {
  readonly type: 'diff'
  readonly path: string
  /** Absent for a newly created file. */
  readonly oldText?: string | null
  readonly newText: string
}

/** A reference to a host terminal the harness attached to a tool call (only with the terminal opt-in). */
export interface TerminalContent {
  readonly type: 'terminal'
  readonly terminalId: string
}

/** A reference to a session a tool call operates on; display only, never an ownership claim. */
export interface SessionReferenceContent {
  readonly type: 'session'
  readonly sessionId: string
}

/** Content attached to an observed tool call. */
export type ToolCallContent =
  | { readonly type: 'content'; readonly content: OutputContent }
  | DiffContent
  | TerminalContent
  | SessionReferenceContent
