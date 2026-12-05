/**
 * PI session entries → Agent Domain events, for the replay that a resumed
 * session shows before anything live arrives.
 *
 * Two places feed this: the entries PI answers to `get_entries` on a live
 * child, and the entries read off a stored file by the catalog. Same shape,
 * same mapping, so a resumed transcript and the list's preview cannot drift.
 *
 * The active branch is the chain from `leafId` back through `parentId`: a
 * session is a tree, and only one path of it is the conversation the user
 * left. Orphaned entries (a broken parent chain) are simply not on the path.
 */
import type { AgentEvent, ContentBlockView } from '../../agent/events.js'
import { rec, str } from './narrow.js'
import { contentBlocks, textOf, toolCallsOf } from './translate/content.js'
import { usageOf } from './translate/usage.js'

/** The chain from the header's leaf back to the root, oldest first. */
export function activePath(entries: readonly Record<string, unknown>[], leafId: string | null | undefined): readonly Record<string, unknown>[] {
  const byId = new Map<string, Record<string, unknown>>()
  for (const entry of entries) {
    const id = str(entry.id)
    if (id !== undefined) byId.set(id, entry)
  }
  const path: Record<string, unknown>[] = []
  let cursor = leafId ?? undefined
  if (cursor === undefined) {
    // No leaf named: the last entry is the only honest guess.
    const last = entries[entries.length - 1]
    cursor = last === undefined ? undefined : str(last.id)
  }
  const guard = new Set<string>()
  while (cursor !== undefined && byId.has(cursor) && !guard.has(cursor)) {
    guard.add(cursor)
    const entry = byId.get(cursor) as Record<string, unknown>
    path.push(entry)
    const parent = entry.parentId
    cursor = typeof parent === 'string' ? parent : undefined
  }
  return path.reverse()
}

/** The text a user message carried, whichever shape PI stored it in. */
function userTextOf(message: Record<string, unknown>): { text: string; blocks: readonly ContentBlockView[] } {
  const raw = message.content
  if (typeof raw === 'string') return { text: raw, blocks: [{ type: 'text', text: raw }] }
  const blocks = contentBlocks(raw)
  return { text: textOf(blocks), blocks }
}

export function historyFromEntries(entries: readonly Record<string, unknown>[], leafId: string | null | undefined): AgentEvent[] {
  const events: AgentEvent[] = []
  let seq = 0
  let turn = 0
  let model: string | undefined
  for (const entry of activePath(entries, leafId)) {
    const type = str(entry.type)
    const id = str(entry.id) ?? ''
    const time = Date.parse(str(entry.timestamp) ?? '') || Date.now()
    if (type === 'message') {
      const message = rec(entry.message)
      const role = str(message?.role)
      if (role === 'user') {
        turn += 1
        const { text, blocks } = userTextOf(message ?? {})
        events.push({ type: 'user.message', id, anchor: id, seq: ++seq, turn, time, source: 'user', text, blocks })
        continue
      }
      if (role === 'assistant') {
        const content = message?.content
        for (const call of toolCallsOf(content)) {
          events.push({ type: 'tool.call', seq: ++seq, anchor: id, turn, step: 1, callId: call.id, name: call.name, argsJson: call.argsJson, time })
        }
        const blocks = contentBlocks(content)
        model = str(message?.model) ?? model
        const usage = usageOf(message?.usage)
        events.push({
          type: 'assistant.message',
          seq: ++seq,
          anchor: id,
          turn,
          step: 1,
          attemptId: `pi-history-${id}`,
          time,
          blocks,
          ...(model === undefined ? {} : { model }),
          ...(usage === undefined ? {} : { usage }),
          canonical: true,
        })
        continue
      }
      if (role === 'toolResult') {
        const callId = str(message?.toolCallId) ?? ''
        const blocks = contentBlocks(message?.content)
        const text = textOf(blocks)
        const isError = message?.isError === true
        events.push({
          type: 'tool.result',
          seq: ++seq,
          turn: Math.max(turn, 1),
          step: 1,
          callId,
          isError,
          time,
          content: blocks,
          text,
          ...(isError ? { errorText: text === '' ? (str(message?.toolName) ?? 'tool') + ' failed' : text } : {}),
        })
        continue
      }
      continue
    }
    if (type === 'compaction') {
      const summary = str(entry.summary) ?? ''
      events.push({
        type: 'user.message',
        id,
        anchor: id,
        seq: ++seq,
        turn: Math.max(turn, 1),
        time,
        source: 'compaction',
        text: summary,
        blocks: [{ type: 'text', text: summary }],
      })
      continue
    }
    if (type === 'model_change') {
      const changed = str(entry.modelId)
      if (changed === undefined) continue
      model = changed
      events.push({ type: 'model.changed', model: changed, ...(str(entry.provider) === undefined ? {} : { provider: str(entry.provider) as string }), source: 'resume' })
      continue
    }
    if (type === 'thinking_level_change') {
      const level = str(entry.thinkingLevel)
      if (level !== undefined) events.push({ type: 'effort.changed', effort: level })
      continue
    }
    if (type === 'session_info') {
      events.push({ type: 'session.title', title: str(entry.name) ?? '', source: 'user' })
      continue
    }
    // Everything else (custom entries, branch summaries, usage rows, context
    // edits) changes model context or accounting, not the transcript.
  }
  return events
}
