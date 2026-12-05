/**
 * One PI session: the child process, the queue of inputs this client handed
 * over, cancellation and disposal.
 *
 * What a record *means* is the translator's business (`../translate/live.ts`);
 * this file owns the connection, the listener fan-out and the ids the channel
 * needs for its dock (PI's queue snapshot carries text only, so the ids are
 * matched back to what was submitted).
 */
import type { BackendHost, OpenTarget } from '../../../agent/backend.js'
import type { AgentSession, AgentInput, AgentSessionStatus, CancelCause, CancelReceipt, SubmitPlacement } from '../../../agent/session.js'
import type { AgentEvent, AgentEventMeta } from '../../../agent/events.js'
import type { AgentSessionRef } from '../../../agent/refs.js'
import { PI_BACKEND_ID, VALIDATED_PI_VERSION, piVersionDrift } from '../contract.js'
import { PI_IMAGE_LIMITS, piImagePayloads } from '../images.js'
import { piStorage } from '../storage.js'
import { PiConnection } from '../rpc/connection.js'
import { arr, firstLine, rec, str } from '../narrow.js'
import { installPiLocale, piText } from '../text.js'
import { createPiControls } from './controls.js'
import { createPiTranslator } from '../translate/live.js'
import { historyFromEntries } from '../history.js'

type Listener = (batch: readonly AgentEvent[], meta: AgentEventMeta) => void

export interface PiSessionOptions {
  readonly target: OpenTarget
  readonly host: BackendHost
  /** Detected `pi` version, when the caller already knows it. */
  readonly version?: string
  /** The executable to spawn (defaults to `pi` on PATH). */
  readonly executable?: string
  /** Extra argv after `--mode rpc` (model selection in tests, for example). */
  readonly args?: readonly string[]
  /** The stored session to load; absent opens a fresh one. */
  readonly sessionPath?: string
}

export async function openPiSession(options: PiSessionOptions): Promise<AgentSession & { readonly pid?: number }> {
  const { target, host } = options
  if (target.kind === 'resume' && options.sessionPath === undefined) {
    throw new Error(piText('pi-session-missing', { id: target.sessionId }))
  }
  installPiLocale(() => host.locale())
  // A resumed session runs where it was recorded; the caller may not know that
  // directory, so the host's is the fallback.
  const sessionCwd = target.kind === 'create' ? target.cwd : (target.cwd ?? host.cwd)
  const resumePath = target.kind === 'resume' ? options.sessionPath as string : undefined
  const args = [...(options.args ?? []), ...(resumePath === undefined ? [] : ['--session', resumePath])]

  const executable = options.executable ?? 'pi'
  const connection = await PiConnection.start({
    executable,
    cwd: sessionCwd,
    ...(args.length === 0 ? {} : { args }),
    onEvent: record => handle(record),
    onStderr: line => host.stderr?.(line),
    debug: message => host.debug(message),
  })

  const translator = createPiTranslator({ t: (key, params) => piText(key, params) })
  let disposed = false
  let sessionFile: string | undefined
  const listeners = new Set<Listener>()
  const backlog: Array<readonly [readonly AgentEvent[], AgentEventMeta]> = []
  const pending = new Map<string, { readonly text: string; readonly placement: 'steer' | 'followup' }>()

  const emit = (events: readonly AgentEvent[], wake?: 'sync' | 'frame' | 'none'): void => {
    if (events.length === 0) return
    const meta: AgentEventMeta = { replay: false, ...(wake === undefined ? {} : { wake }) }
    if (listeners.size === 0) {
      backlog.push([events, meta])
      return
    }
    for (const listener of listeners) listener(events, meta)
  }

  /** PI's queue snapshot carries text only, no message ids. The ids here are
   *  the ones this client handed over, matched by text and placement in
   *  arrival order; two identical queue texts in the same lane can therefore
   *  be matched to the wrong id. */
  function emitPending(steering: readonly string[], followUp: readonly string[]): void {
    const wanted = [
      ...steering.map(text => ({ text, placement: 'steer' as const })),
      ...followUp.map(text => ({ text, placement: 'followup' as const })),
    ]
    const items: Array<{ id: string; text: string; placement: 'steer' | 'followup' }> = []
    const remaining = new Map(pending)
    for (const want of wanted) {
      const match = [...remaining.entries()].find(([, value]) => value.text === want.text && value.placement === want.placement)
      if (match === undefined) continue
      remaining.delete(match[0])
      items.push({ id: match[0], ...match[1] })
    }
    const claimed = [...remaining.keys()]
    for (const id of claimed) pending.delete(id)
    emit([{ type: 'pending.changed', items, ...(claimed.length === 0 ? {} : { claimed }) }])
  }

  function handle(record: Record<string, unknown>): void {
    if (disposed) return
    if (str(record.type) === 'queue_update') {
      // A record missing a lane is not "that lane is empty": treating it as
      // empty would claim every queued input at once, and the user's parked
      // rows would vanish as if they had run.
      if (!Array.isArray(record.steering) || !Array.isArray(record.followUp)) {
        host.debug('pi: queue_update without both lanes; ignored')
        return
      }
      emitPending(arr(record.steering).map(item => str(item) ?? ''), arr(record.followUp).map(item => str(item) ?? ''))
      return
    }
    const translated = translator.record(record)
    emit(translated.events, translated.wake)
  }

  const close = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    // PI answers `abort` only once the session is idle; a long tool call would
    // eat the whole budget, and the stdin close below ends it anyway.
    try { await connection.call({ type: 'abort' }, { timeoutMs: 1_500 }) } catch { /* best effort */ }
    await connection.close()
    emit([{ type: 'session.status', status: 'disposed' }], 'none')
    listeners.clear()
    backlog.length = 0
  }

  // Open the session before handing it over: the channel subscribes and reads
  // `session.ready` from the backlog, so a failure to start is a rejected
  // promise (a startup line), never an empty transcript.
  // A slow or hung child must not be left running when the open fails: the
  // caller only ever gets a promise, never the handle.
  let state
  try {
    state = await connection.call({ type: 'get_state' })
  } catch (error) {
    await connection.close()
    throw new Error(piText('pi-open-failed', { err: error instanceof Error ? error.message : String(error) }))
  }
  if (!state.success) {
    await connection.close()
    throw new Error(piText('pi-open-failed', { err: state.error ?? 'get_state failed' }))
  }
  const data = rec(state.data) ?? {}
  const sessionId = str(data.sessionId) ?? ''
  sessionFile = str(data.sessionFile)
  emit(translator.ready(data, { cwd: sessionCwd, ...(options.version === undefined ? {} : { version: options.version }) }))

  // A resumed session shows its stored conversation before anything live; the
  // entries are read from the child that just loaded them, so the active
  // branch is PI's own answer and not a second guess from the file.
  let replay: readonly AgentEvent[] | undefined
  if (resumePath !== undefined) {
    try {
      const stored = await connection.call({ type: 'get_entries' })
      const entries = arr(rec(stored.data)?.entries).map(entry => rec(entry)).filter((entry): entry is Record<string, unknown> => entry !== undefined)
      replay = historyFromEntries(entries, str(rec(stored.data)?.leafId) ?? null)
    } catch (error) {
      // An unreadable history is a failed resume, not an empty conversation:
      // showing a blank transcript reads as "my session was wiped".
      await connection.close()
      throw new Error(piText('pi-open-failed', { err: error instanceof Error ? firstLine(error.message) : String(error) }))
    }
  }

  const remote: AgentSessionRef = { backendId: PI_BACKEND_ID, sessionId }
  const controls = createPiControls({
    call: (command, options) => connection.call(command, options),
    ref: () => remote,
    sessionPath: () => sessionFile,
    cwd: sessionCwd,
    model: () => translator.model,
    provider: () => translator.provider,
    effort: () => translator.effort,
    executable: options.executable ?? 'pi',
    ...(options.version === undefined ? {} : { version: options.version }),
    emit: events => emit(events),
    text: (key, params) => piText(key, params),
    debug: message => host.debug(message),
  })
  await controls.refresh()
  connection.exited.then(() => {
    if (disposed) return
    disposed = true
    emit(translator.abandon())
    emit([{ type: 'notice', level: 'error', text: piText('pi-process-exited') }], 'none')
    listeners.clear()
  }).catch(() => {})

  const session: AgentSession & { readonly pid?: number } = {
    ref: remote,
    cwd: sessionCwd,
    ...(connection.pid === undefined ? {} : { pid: connection.pid }),
    get status(): AgentSessionStatus {
      return disposed ? 'disposed' : translator.status
    },
    capabilities: {
      native: {},
      ...controls,
      rename: {
        async rename(title: string): Promise<void> {
          const response = await connection.call({ type: 'set_session_name', name: title })
          if (!response.success) throw new Error(piText('rename-failed', { err: response.error ?? '' }))
        },
      },
      images: { limits: PI_IMAGE_LIMITS },
      diagnostics: {
        lines: (): readonly string[] => {
          const storage = piStorage(process.env, sessionCwd)
          const drift = piVersionDrift(options.version)
          return [
            piText('pi-doctor-version', { path: executable, version: options.version ?? piText('doctor-unknown') }),
            ...(drift === undefined ? [] : [piText('pi-doctor-drift', { version: drift, validated: VALIDATED_PI_VERSION })]),
            ...(sessionFile === undefined ? [] : [piText('pi-doctor-session', { file: sessionFile })]),
            piText('pi-doctor-storage', { root: storage.sessionsRoot, source: storage.sessionRootSource }),
            piText('pi-doctor-model', { model: translator.model ?? piText('doctor-unknown'), effort: translator.effort ?? piText('doctor-unknown') }),
          ]
        },
      },
    },
    history(): Promise<readonly AgentEvent[]> {
      const events = replay ?? []
      replay = undefined
      return Promise.resolve(events)
    },
    subscribe(listener: Listener): () => void {
      listeners.add(listener)
      if (backlog.length > 0) {
        queueMicrotask(() => {
          if (!listeners.has(listener)) return
          for (const [events, meta] of backlog.splice(0)) listener(events, meta)
        })
      }
      return () => { listeners.delete(listener) }
    },
    async submit(input: AgentInput, placement: SubmitPlacement): Promise<{ readonly accepted: boolean; readonly reason?: string }> {
      if (disposed) throw new Error(piText('pi-session-closed'))
      // Pasted images arrive as facades next to their blocks: read them back
      // and send base64 blocks after the text. A block without its facade
      // refuses the message rather than sending the text with part missing.
      const staged = input.images ?? []
      const imageBlocks = (input.blocks ?? []).filter(block => block.type === 'image').length
      if (imageBlocks > staged.length) throw new Error(piText('pi-image-gone'))
      const images = staged.length === 0 ? [] : await piImagePayloads(staged)
      // The channel expands `@` mentions, IDE selections and other injected
      // context into text blocks; PI's RPC does not expand `@file` itself, so
      // sending only the typed text would drop everything the user attached.
      const textBlocks = (input.blocks ?? []).flatMap(block => block.type === 'text' && typeof block.text === 'string' && block.text !== '' ? [block.text] : [])
      const message = textBlocks.length === 0 ? input.text : textBlocks.join('\n\n')
      const command: Record<string, unknown> = { type: 'prompt', message, ...(images.length === 0 ? {} : { images }) }
      const running = translator.status === 'running'
      if (placement === 'now' && running) {
        translator.markInterrupted()
        await connection.call({ type: 'abort' }, { timeoutMs: 10_000 })
      }
      if (placement === 'steer') command.streamingBehavior = 'steer'
      else if (placement === 'followup' || (placement === 'turn' && running)) command.streamingBehavior = 'followUp'
      // Marked before the send: PI can open the turn before this call returns,
      // and the turn's own row is written from what was marked.
      translator.expectInput(input.clientMessageId, message)
      const response = await connection.call(command)
      if (!response.success) {
        translator.forgetInput()
        return { accepted: false, reason: piText('pi-message-refused', { err: firstLine(response.error) || piText('pi-no-detail') }) }
      }
      const disposition = str(rec(response.data)?.disposition)
      // PI answers `started`, `queued` or `handled`. A version that drops the
      // field still queues whatever carried a streaming behavior, and that is
      // the one case where the client must record an id.
      const queued = disposition === 'queued' || (disposition === undefined && command.streamingBehavior !== undefined)
      if (queued) {
        translator.forgetInput()
        pending.set(input.clientMessageId, { text: input.text, placement: command.streamingBehavior === 'steer' ? 'steer' : 'followup' })
      } else {
        // PI took it: `started` opens a run, `handled` means an extension
        // command consumed it. Either way the channel's preview row is done,
        // and leaving it pending would turn the next Esc into a dock.
        emit([{ type: 'pending.changed', items: [], claimed: [input.clientMessageId] }])
      }
      return { accepted: true, reason: disposition }
    },
    async cancel(cause: CancelCause): Promise<CancelReceipt> {
      if (disposed) return { stillQueued: [], outcome: 'unknown' }
      if (cause === 'switch' || cause === 'dispose') {
        const ids = [...pending.keys()]
        pending.clear()
        return { stillQueued: ids, outcome: 'unknown' }
      }
      translator.markInterrupted()
      if (cause === 'user') {
        await connection.call({ type: 'abort' }, { timeoutMs: 10_000 })
        return { stillQueued: [...pending.keys()], outcome: 'unknown' }
      }
      let confirmed = false
      try {
        const cleared = await connection.call({ type: 'clear_queue' }, { timeoutMs: 10_000 })
        confirmed = cleared.success
      } catch { confirmed = false }
      await connection.call({ type: 'abort' }, { timeoutMs: 10_000 }).catch(() => undefined)
      if (!confirmed) return { stillQueued: [...pending.keys()], outcome: 'unknown' }
      const discarded = [...pending.keys()]
      pending.clear()
      if (discarded.length > 0) emit([{ type: 'pending.changed', items: [], discarded }])
      return { stillQueued: [], outcome: 'confirmed' }
    },
    dispose(): Promise<void> {
      return close()
    },
  }
  return session
}
