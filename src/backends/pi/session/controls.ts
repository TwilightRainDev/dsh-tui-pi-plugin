/**
 * The PI session's control surface: models, thinking levels, manual
 * compaction, commands, context usage, fork and rewind.
 *
 * Each one is a thin, honest wrapper over a PI RPC command — no local cache of
 * what PI believes, except the thinking-level ladder, which belongs to the
 * selected model and is refreshed whenever the model changes.
 *
 * Fork and rewind run in a short-lived child, not on the live one: PI's `fork`
 * and `clone` commands *switch the running process* to the new session file,
 * and the channel's contract for these two is that the live session is
 * untouched and the caller re-binds from the returned reference.
 */
import type { AgentEvent } from '../../../agent/events.js'
import type { SessionCapabilities, ModelOption, ModelRef, ModelSwitchOutcome, EffortOption, RewindOutcome, ContextUsageView } from '../../../agent/capabilities.js'
import type { CommandInfo } from '../../../agent/events.js'
import type { AgentSessionRef } from '../../../agent/refs.js'
import { PI_BACKEND_ID } from '../contract.js'
import type { PiResponse } from '../rpc/connection.js'
import { PiConnection } from '../rpc/connection.js'
import { arr, bool, firstLine, num, rec, str } from '../narrow.js'
import type { PiTextKey } from '../text.js'

export interface PiControlsDeps {
  readonly call: (command: Record<string, unknown>, options?: { readonly timeoutMs?: number }) => Promise<PiResponse>
  readonly ref: () => AgentSessionRef
  /** The stored file of the live session, from `get_state.sessionFile`. */
  readonly sessionPath: () => string | undefined
  readonly cwd: string
  readonly model: () => string | undefined
  readonly provider: () => string | undefined
  readonly effort: () => string | undefined
  readonly executable: string
  readonly version?: string
  readonly emit: (events: readonly AgentEvent[]) => void
  readonly text: (key: PiTextKey, params?: Readonly<Record<string, string | number>>) => string
  readonly debug: (message: string) => void
}

/** The `ModelOption` a PI model object describes. */
function modelOption(value: unknown): ModelOption | undefined {
  const model = rec(value)
  const id = str(model?.id)
  if (id === undefined) return undefined
  const provider = str(model?.provider)
  const name = str(model?.name)
  const contextWindow = num(model?.contextWindow)
  return {
    id,
    label: name ?? id,
    ...(provider === undefined ? {} : { provider }),
    ...(contextWindow === undefined ? {} : { description: `${contextWindow} tokens` }),
  }
}

export type PiControls = Pick<SessionCapabilities, 'models' | 'effort' | 'compact' | 'commands' | 'context' | 'fork' | 'rewind'> & {
  /** Read the current model's thinking ladder; the session calls this once the
   *  model is known, and a model switch empties the cache again. */
  refresh(): Promise<void>
}

export function createPiControls(deps: PiControlsDeps): PiControls {
  /** The current model's ladder; `undefined` = not read yet. */
  let levelsCache: EffortOption[] | undefined

  const refreshLevels = async (): Promise<EffortOption[]> => {
    const response = await deps.call({ type: 'get_available_thinking_levels' })
    if (!response.success) {
      // Leave the cache untouched: "read failed" and "this model offers no
      // levels" must not look the same to the picker.
      levelsCache = undefined
      deps.debug(`pi: thinking levels unavailable (${firstLine(response.error) || 'no reason given'})`)
      throw new Error(response.error ?? deps.text('pi-no-detail'))
    }
    const levels = arr(rec(response.data)?.levels)
      .map(level => str(level))
      .filter((level): level is string => level !== undefined && level !== '')
      .map(level => ({ id: level, label: level }))
    levelsCache = levels
    return levels
  }

  /** Fork or clone into a short-lived child and report its new session id. */
  const forkAt = async (anchor: string | undefined, title: string | undefined): Promise<AgentSessionRef> => {
    const sessionPath = deps.sessionPath()
    if (sessionPath === undefined) throw new Error(deps.text('pi-fork-unsaved'))
    const child = await PiConnection.start({
      executable: deps.executable,
      cwd: deps.cwd,
      args: ['--session', sessionPath],
      onEvent: () => {},
      debug: deps.debug,
    })
    try {
      const response = anchor === undefined
        ? await child.call({ type: 'clone' })
        : await child.call({ type: 'fork', entryId: anchor })
      const cancelled = bool(rec(response.data)?.cancelled) === true
      if (!response.success || cancelled) throw new Error(response.error ?? deps.text('pi-fork-cancelled'))
      if (title !== undefined && title !== '') {
        const named = await child.call({ type: 'set_session_name', name: title })
        if (!named.success) deps.debug(`pi: fork could not be named (${named.error ?? 'unknown'})`)
      }
      const state = await child.call({ type: 'get_state' })
      const sessionId = str(rec(state.data)?.sessionId)
      if (sessionId === undefined || sessionId === '') throw new Error(deps.text('pi-fork-cancelled'))
      return { backendId: PI_BACKEND_ID, sessionId }
    } finally {
      await child.close()
    }
  }

  return {
    refresh: async () => {
      await refreshLevels().catch(error => { deps.debug(`pi: thinking levels unavailable (${error instanceof Error ? error.message : String(error)})`) })
    },
    models: {
      async list(): Promise<readonly ModelOption[]> {
        const response = await deps.call({ type: 'get_available_models' })
        if (!response.success) {
          deps.debug(`pi: model list failed (${response.error ?? 'unknown'})`)
          return []
        }
        return arr(rec(response.data)?.models).flatMap(entry => {
          const option = modelOption(entry)
          return option === undefined ? [] : [option]
        })
      },
      current(): ModelRef {
        const provider = deps.provider()
        const model = deps.model()
        return { ...(provider === undefined ? {} : { provider }), model: model ?? '' }
      },
      async set(ref: ModelRef): Promise<ModelSwitchOutcome> {
        const response = await deps.call({ type: 'set_model', provider: ref.provider ?? deps.provider(), modelId: ref.model }, { timeoutMs: 60_000 })
        if (!response.success) return { kind: 'refused', reason: response.error ?? deps.text('pi-model-refused') }
        const switched = modelOption(response.data)
        if (switched === undefined) return { kind: 'refused', reason: deps.text('pi-model-refused') }
        levelsCache = undefined
        deps.emit([{ type: 'model.changed', model: switched.id, ...(switched.provider === undefined ? {} : { provider: switched.provider }), source: 'user' }])
        // The ladder belongs to the model: read the new one's straight away, or
        // the level picker stays empty until the session is reopened.
        await refreshLevels().catch(error => { deps.debug(`pi: thinking levels unavailable after a model switch (${error instanceof Error ? error.message : String(error)})`) })
        return { kind: 'switched' }
      },
    },
    effort: {
      get levelsAvailable() { return levelsCache !== undefined },
      levels(): readonly EffortOption[] {
        return levelsCache ?? []
      },
      current(): string | undefined {
        return deps.effort()
      },
      async set(id: string | null): Promise<void> {
        const level = id ?? 'off'
        const response = await deps.call({ type: 'set_thinking_level', level })
        if (!response.success) throw new Error(response.error ?? deps.text('pi-effort-refused'))
      },
    },
    compact: {
      async run(): Promise<void> {
        const response = await deps.call({ type: 'compact' }, { timeoutMs: 300_000 })
        if (!response.success) throw new Error(response.error ?? deps.text('pi-compact-refused'))
      },
    },
    commands: {
      async list(): Promise<readonly CommandInfo[]> {
        const response = await deps.call({ type: 'get_commands' })
        if (!response.success) {
          deps.debug(`pi: command list failed (${response.error ?? 'unknown'})`)
          return []
        }
        return arr(rec(response.data)?.commands).flatMap(entry => {
          const command = rec(entry)
          const name = str(command?.name)
          if (name === undefined) return []
          return [{
            name,
            ...(str(command?.description) === undefined ? {} : { description: str(command?.description) as string }),
            ...(str(command?.argumentHint) === undefined ? {} : { argumentHint: str(command?.argumentHint) as string }),
          }]
        })
      },
    },
    context: {
      async usage(): Promise<ContextUsageView> {
        const response = await deps.call({ type: 'get_session_stats' })
        if (!response.success) {
          // A failed read is not "zero tokens used": say so instead of drawing
          // an empty context bar.
          const detail = firstLine(response.error) || deps.text('pi-no-detail')
          deps.debug(`pi: session stats failed (${detail})`)
          throw new Error(deps.text('pi-stats-failed', { err: detail }))
        }
        const usage = rec(rec(response.data)?.contextUsage)
        const used = num(usage?.tokens) ?? 0
        const max = num(usage?.contextWindow)
        return { used, ...(max === undefined ? {} : { max }), categories: [] }
      },
    },
    fork: {
      async fork(anchor?: string, title?: string): Promise<AgentSessionRef> {
        return forkAt(anchor, title)
      },
    },
    rewind: {
      async rewind(anchor: string, mode: 'conversation' | 'files' | 'both'): Promise<RewindOutcome> {
        if (mode !== 'conversation') return { kind: 'refused', reason: deps.text('pi-rewind-files-unsupported') }
        try {
          return { kind: 'rewound', session: await forkAt(anchor, undefined) }
        } catch (error) {
          return { kind: 'refused', reason: error instanceof Error ? error.message : String(error) }
        }
      },
    },
  }
}
