/**
 * PI's RPC records → Agent Domain events: the stateful half of the translator.
 *
 * One instance per session, because PI speaks in deltas and boundaries: a turn
 * number, the open step, the open attempt, and the tool calls still running
 * are facts this module holds, not facts the caller re-derives.
 *
 * Division of labour with `../session/`:
 * - here: what a record means on screen (turns, deltas, cards, usage, notices);
 * - there: the connection, the queue of submitted inputs, cancellation and
 *   disposal.
 *
 * Unknown record types are ignored: PI's wire can grow fields and variants,
 * and a client that throws on the unknown cannot survive an upgrade.
 */
import type { AgentEvent, AgentEventMeta } from '../../../agent/events.js'
import type { AgentSessionStatus } from '../../../agent/session.js'
import { firstLine, num, rec, str } from '../narrow.js'
import type { PiTextKey } from '../text.js'
import { contentBlocks, textOf } from './content.js'
import { notice, retryNotice } from './notices.js'
import { costOf, usageOf } from './usage.js'

export interface PiTranslatorDeps {
  readonly t: (key: PiTextKey, params?: Readonly<Record<string, string | number>>) => string
}

export interface PiReadyInfo {
  readonly cwd: string
  readonly version?: string
}

export interface PiRecordResult {
  readonly events: readonly AgentEvent[]
  readonly wake?: AgentEventMeta['wake']
}

export interface PiTranslator {
  readonly status: AgentSessionStatus
  readonly model: string | undefined
  readonly provider: string | undefined
  readonly effort: string | undefined
  /** The input that opened the turn about to start: its channel id and the
   *  text that was sent. PI does not echo user messages back, so the turn's
   *  own row is built here. */
  expectInput(clientMessageId: string, text: string): void
  /** The input did not open a turn after all (queued, or refused): drop it. */
  forgetInput(): void
  /** The settle that follows is an interruption this client asked for. */
  markInterrupted(): void
  /** `get_state` after the child answered: identity and starting settings. */
  ready(state: Record<string, unknown>, info: PiReadyInfo): AgentEvent[]
  /** One record from the child's stdout. */
  record(record: Record<string, unknown>): PiRecordResult
  /** The child disappeared: close what is open instead of leaving a spinner. */
  abandon(): AgentEvent[]
}

const NOTHING: PiRecordResult = { events: [] }

export function createPiTranslator(deps: PiTranslatorDeps): PiTranslator {
  let status: AgentSessionStatus = 'starting'
  let turn = 0
  let step = 0
  let seq = 0
  let attempt: string | undefined
  let attemptText = ''
  let model: string | undefined
  let provider: string | undefined
  let effort: string | undefined
  let pendingUserMessage: { readonly id: string; readonly text: string } | undefined
  let interrupted = false
  let settled = false
  const openTools = new Map<string, { readonly turn: number; readonly step: number; readonly startedAt: number }>()
  const reasonings = new Map<number, string>()
  /** contentIndex → the call a later argument delta belongs to (`toolcall_delta`
   *  carries no id of its own). */
  const pendingCalls = new Map<number, { readonly id: string; readonly name?: string }>()
  let lastUsage: ReturnType<typeof usageOf>
  let lastCost: ReturnType<typeof costOf>

  const openAttempt = (): string => {
    const id = attempt ?? `pi-${turn}.${step}`
    attempt = id
    return id
  }

  const closeAttempt = (outcome: 'committed' | 'abandoned' | 'aborted'): AgentEvent[] => {
    if (attempt === undefined) return []
    const events: AgentEvent[] = [{ type: 'assistant.attempt.end', attemptId: attempt, outcome, turn, step }]
    attempt = undefined
    attemptText = ''
    reasonings.clear()
    return events
  }

  const translator: PiTranslator = {
    get status() { return status },
    get model() { return model },
    get provider() { return provider },
    get effort() { return effort },
    expectInput(clientMessageId, text) {
      pendingUserMessage = { id: clientMessageId, text }
    },
    forgetInput() {
      pendingUserMessage = undefined
    },
    markInterrupted() {
      interrupted = true
    },
    ready(state, info) {
      const sessionId = str(state.sessionId) ?? ''
      model = str(rec(state.model)?.id)
      provider = str(rec(state.model)?.provider)
      effort = str(state.thinkingLevel)
      status = 'idle'
      return [
        {
          type: 'session.ready',
          sessionId,
          cwd: info.cwd,
          model: model ?? '',
          ...(str(rec(state.model)?.provider) === undefined ? {} : { provider: str(rec(state.model)?.provider) as string }),
          ...(effort === undefined ? {} : { effort }),
          ...(info.version === undefined ? {} : { backendVersion: info.version }),
        },
        { type: 'session.status', status },
      ]
    },
    record(record) {
      switch (str(record.type)) {
        case 'agent_start': {
          // A retry that never closed its previous attempt would leave a
          // spinner and a dropped reasoning lane behind.
          const closed = closeAttempt('aborted')
          turn += 1
          step = 0
          interrupted = false
          settled = false
          status = 'running'
          const opened = pendingUserMessage
          pendingUserMessage = undefined
          // PI's records carry no user message, so the row for what the user
          // sent is written here, before the turn it opened.
          const userRow: AgentEvent[] = opened === undefined ? [] : [{
            type: 'user.message',
            id: opened.id,
            anchor: opened.id,
            seq: ++seq,
            turn,
            time: Date.now(),
            source: 'user',
            text: opened.text,
            blocks: [{ type: 'text', text: opened.text }],
          }]
          return {
            wake: 'sync',
            events: [
              ...closed,
              ...userRow,
              { type: 'turn.start', turn, origin: 'user', ...(opened === undefined ? {} : { userMessageId: opened.id }), time: Date.now() },
              { type: 'session.status', status },
            ],
          }
        }
        case 'turn_start': {
          step += 1
          attempt = `pi-${turn}.${step}`
          attemptText = ''
          reasonings.clear()
          return {
            wake: 'sync',
            events: [
              { type: 'step.start', turn, step },
              { type: 'assistant.attempt.start', attemptId: attempt, turn, step, ...(model === undefined ? {} : { model }) },
            ],
          }
        }
        case 'message_update': {
          const event = rec(record.assistantMessageEvent)
          const kind = str(event?.type)
          const index = num(event?.contentIndex) ?? 0
          if (kind === 'text_delta') {
            const delta = str(event?.delta) ?? ''
            if (delta === '') return NOTHING
            attemptText += delta
            return { wake: 'frame', events: [{ type: 'assistant.delta', attemptId: openAttempt(), index, time: Date.now(), delta: { kind: 'text', text: delta } }] }
          }
          if (kind === 'thinking_delta') {
            const delta = str(event?.delta) ?? ''
            if (delta === '') return NOTHING
            reasonings.set(index, (reasonings.get(index) ?? '') + delta)
            return { wake: 'frame', events: [{ type: 'assistant.delta', attemptId: openAttempt(), index, time: Date.now(), delta: { kind: 'reasoning', text: delta } }] }
          }
          if (kind === 'toolcall_start') {
            const callId = str(event?.id)
            if (callId === undefined) return NOTHING
            pendingCalls.set(index, { id: callId, ...(str(event?.toolName) === undefined ? {} : { name: str(event?.toolName) as string }) })
            return NOTHING
          }
          if (kind === 'toolcall_delta') {
            const call = pendingCalls.get(index)
            if (call === undefined) return NOTHING
            return {
              wake: 'frame',
              events: [{
                type: 'assistant.delta',
                attemptId: openAttempt(),
                index,
                time: Date.now(),
                delta: { kind: 'tool-args', callId: call.id, partialJson: str(event?.delta) ?? '', ...(call.name === undefined ? {} : { name: call.name }) },
              }],
            }
          }
          // The provider stream failed: PI reports it here before the turn ends.
          if (kind === 'error') {
            const detail = firstLine(event?.error ?? event?.reason ?? record.error) || deps.t('pi-no-detail')
            return { wake: 'sync', events: [notice('error', deps.t('pi-stream-error', { err: detail }))] }
          }
          return NOTHING
        }
        case 'tool_execution_start': {
          const callId = str(record.toolCallId)
          const name = str(record.toolName)
          if (callId === undefined || name === undefined) return NOTHING
          openTools.set(callId, { turn, step, startedAt: Date.now() })
          return {
            wake: 'sync',
            events: [{ type: 'tool.call', seq: ++seq, turn, step, callId, name, argsJson: JSON.stringify(record.args ?? {}), time: Date.now() }],
          }
        }
        case 'tool_execution_update': {
          const callId = str(record.toolCallId)
          if (callId === undefined) return NOTHING
          const started = openTools.get(callId)
          if (started === undefined) return NOTHING
          return { wake: 'frame', events: [{ type: 'tool.progress', callId, elapsedMs: Date.now() - started.startedAt }] }
        }
        case 'tool_execution_end': {
          const callId = str(record.toolCallId)
          if (callId === undefined) return NOTHING
          // An interrupted turn settles before the tool reports back: the card
          // keeps the position it opened at, not the (now zeroed) current step.
          const started = openTools.get(callId)
          openTools.delete(callId)
          const at = started ?? { turn, step }
          const content = contentBlocks(rec(record.result)?.content)
          const text = textOf(content)
          const isError = record.isError === true
          return {
            wake: 'sync',
            events: [{
              type: 'tool.result',
              seq: ++seq,
              turn: at.turn,
              step: at.step,
              callId,
              isError,
              time: Date.now(),
              content,
              text,
              ...(isError ? { errorText: text === '' ? deps.t('pi-tool-failed', { name: str(record.toolName) ?? '' }) : text } : {}),
            }],
          }
        }
        case 'turn_end': {
          const message = rec(record.message)
          const stopReason = str(message?.stopReason)
          const failure = firstLine(message?.errorMessage)
          const blocks = contentBlocks(message?.content)
          lastUsage = usageOf(message?.usage)
          lastCost = costOf(message?.usage)
          const attemptId = attempt
          const events: AgentEvent[] = []
          if (attemptId !== undefined && (blocks.length > 0 || attemptText !== '')) {
            events.push({
              type: 'assistant.message',
              seq: ++seq,
              anchor: attemptId,
              turn,
              step,
              attemptId,
              time: Date.now(),
              blocks: blocks.length === 0 ? [{ type: 'text', text: attemptText }] : blocks,
              ...(lastUsage === undefined ? {} : { usage: lastUsage }),
              canonical: true,
            })
          }
          events.push(...closeAttempt(stopReason === 'aborted' ? 'aborted' : 'committed'))
          events.push({ type: 'step.end', turn, step })
          // A turn that failed has no "failed" reason in the channel's
          // vocabulary, so the sentence travels as a notice; an empty reply is
          // not drawn as an empty bubble above.
          if (stopReason === 'error') events.push(notice('error', deps.t('pi-stream-error', { err: failure === '' ? deps.t('pi-no-detail') : failure })))
          if (stopReason === 'aborted') interrupted = true
          return { wake: 'sync', events }
        }
        case 'agent_settled': {
          const aborted = record.aborted === true || interrupted
          const events: AgentEvent[] = []
          if (attempt !== undefined) events.push(...closeAttempt(aborted ? 'aborted' : 'committed'))
          if (turn > 0 && !settled) {
            settled = true
            events.push({
              type: 'turn.end',
              turn,
              reason: aborted ? { kind: 'interrupted' } : { kind: 'completed' },
              time: Date.now(),
              ...(lastUsage === undefined ? {} : { usage: lastUsage }),
              ...(lastCost === undefined ? {} : { cost: lastCost }),
            })
            lastUsage = undefined
            lastCost = undefined
          }
          status = 'idle'
          events.push({ type: 'session.status', status })
          interrupted = false
          step = 0
          return { wake: 'sync', events }
        }
        case 'thinking_level_changed': {
          const level = str(record.level)
          if (level === undefined || level === effort) return NOTHING
          effort = level
          return { wake: 'sync', events: [{ type: 'effort.changed', effort: level }] }
        }
        case 'session_info_changed': {
          const title = str(record.name) ?? ''
          return { wake: 'sync', events: [{ type: 'session.title', title, source: 'auto' }] }
        }
        case 'compaction_start': {
          const closed = closeAttempt('aborted')
          const trigger = str(record.reason) === 'manual' ? 'manual' as const : 'auto' as const
          return {
            wake: 'sync',
            events: [
              ...closed,
              { type: 'compaction.start', trigger, cancellable: false, time: Date.now() },
              notice('info', deps.t('pi-compaction-start')),
            ],
          }
        }
        case 'compaction_end': {
          // PI puts the outcome under `result`; the top level only carries the
          // abort/retry flags and an error message.
          const aborted = record.aborted === true
          const error = str(record.errorMessage)
          const result = rec(record.result)
          const ok = !aborted && error === undefined
          const summary = str(result?.summary)
          const preTokens = num(result?.tokensBefore)
          const postTokens = num(result?.estimatedTokensAfter)
          return {
            wake: 'sync',
            events: [
              {
                type: 'compaction.end',
                ok,
                ...(ok ? { contextReplaced: true } : {}),
                ...(summary === undefined ? {} : { summary }),
                ...(preTokens === undefined ? {} : { preTokens }),
                ...(postTokens === undefined ? {} : { postTokens }),
                ...(error === undefined ? {} : { error }),
                time: Date.now(),
              },
              notice(ok ? 'notice' : 'warning', ok ? deps.t('pi-compaction-done') : deps.t('pi-compaction-failed', { err: error ?? '' })),
            ],
          }
        }
        case 'auto_retry_start': {
          const attemptNumber = num(record.attempt) ?? 1
          const max = num(record.maxAttempts) ?? attemptNumber
          const detail = str(record.errorMessage) ?? ''
          return { wake: 'sync', events: [retryNotice(deps.t('pi-retry', { message: detail }))] }
        }
        case 'auto_retry_end': {
          if (record.success === false) {
            const detail = firstLine(record.finalError) || deps.t('pi-no-detail')
            return { wake: 'sync', events: [notice('error', deps.t('pi-stream-error', { err: detail }))] }
          }
          return NOTHING
        }
        case 'agent_end':
          return NOTHING
        case 'error': {
          const closed = closeAttempt('aborted')
          const message = str(record.error) ?? str(record.message) ?? ''
          return { wake: 'sync', events: [...closed, notice('error', deps.t('pi-stream-error', { err: message }))] }
        }
        default:
          return NOTHING
      }
    },
    abandon(): AgentEvent[] {
      if (status === 'disposed') return []
      const events: AgentEvent[] = []
      if (attempt !== undefined) events.push(...closeAttempt('abandoned'))
      if (turn > 0 && !settled) events.push({ type: 'turn.end', turn, reason: { kind: 'aborted' }, time: Date.now() })
      status = 'disposed'
      events.push({ type: 'session.status', status })
      return events
    },
  }
  return translator
}

/** Feed a whole recorded stream through a translator (replay and tests). */
export function translateRecords(records: readonly Record<string, unknown>[], translator: PiTranslator): AgentEvent[] {
  const events: AgentEvent[] = []
  for (const record of records) events.push(...translator.record(record).events)
  return events
}
