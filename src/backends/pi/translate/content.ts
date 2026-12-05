/**
 * PI message content → the channel's neutral block view.
 *
 * PI writes blocks as `text`, `thinking`, `toolCall` (in an assistant message)
 * and as `text`/`image` inside a tool result. The channel only reads `type`
 * and `text`; a `toolCall` block is dropped here because the tool card comes
 * from the `tool.*` events instead, and keeping it would draw the call twice.
 */
import type { ContentBlockView } from '../../../agent/events.js'
import { arr, rec, str } from '../narrow.js'

export function contentBlocks(value: unknown): readonly ContentBlockView[] {
  return arr(value).flatMap(block => {
    const record = rec(block)
    const type = str(record?.type)
    if (type === undefined) return []
    if (type === 'toolCall') return []
    if (type === 'text') {
      const text = str(record?.text)
      return [{ type, ...(text === undefined ? {} : { text }) }]
    }
    if (type === 'thinking') {
      // PI's assistant thinking block; the channel's vocabulary calls it
      // `reasoning` and renders it as the collapsed thinking lane.
      const text = str(record?.thinking)
      return [{ type: 'reasoning', ...(text === undefined ? {} : { text }) }]
    }
    return [{ type }]
  })
}

/** The joined text blocks: what a transcript row or a tool card body shows. */
export function textOf(blocks: readonly ContentBlockView[]): string {
  return blocks.map(block => block.text ?? '').join('')
}

/** One tool call PI recorded inside an assistant message. */
export interface PiToolCall {
  readonly id: string
  readonly name: string
  readonly argsJson: string
}

/** The tool calls of an assistant message, in the order they were issued. */
export function toolCallsOf(value: unknown): readonly PiToolCall[] {
  return arr(value).flatMap(block => {
    const record = rec(block)
    if (str(record?.type) !== 'toolCall') return []
    const id = str(record?.id)
    const name = str(record?.name)
    if (id === undefined || name === undefined) return []
    return [{ id, name, argsJson: JSON.stringify(record?.arguments ?? {}) }]
  })
}
