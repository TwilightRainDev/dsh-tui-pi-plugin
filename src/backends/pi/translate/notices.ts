/**
 * Everything the PI translator puts on screen as a `notice`: the one place
 * that decides how loud each of PI's background conditions is.
 *
 * Copy comes from the backend's own dictionary (`../text.ts`), never the
 * host's; `notice()` builds the event so the translator stays declarative.
 */
import type { AgentEvent } from '../../../agent/events.js'

export type NoticeLevel = 'info' | 'notice' | 'warning' | 'error'

export function notice(level: NoticeLevel, text: string, key?: string): AgentEvent {
  return { type: 'notice', level, text, ...(key === undefined ? {} : { key }) }
}

/** A retry PI started on its own: the failure is worth one line, and the
 *  retry may still succeed, so it is a warning and not an error. `text` is the
 *  already-filled sentence; this helper only decides how loud it is. */
export function retryNotice(text: string): AgentEvent {
  return notice('warning', text)
}
