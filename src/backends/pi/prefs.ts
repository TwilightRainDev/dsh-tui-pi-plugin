/**
 * What this install remembers about PI sessions: the one a bare
 * `--backend pi --resume` opens, and when each was last used here.
 *
 * This file lives under the TUI's own data directory, never inside PI's own
 * store: PI keeps the sessions, this keeps only the notes the launcher needs.
 * A missing or corrupt file reads as "nothing remembered"; a failed write goes
 * to the debug log and is otherwise ignored.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../shared/atomic-file.js'
import { rec, str } from './narrow.js'

export interface PiPrefsData {
  /** The session a bare resume opens (file path, which is what PI accepts). */
  readonly lastSession?: string
  /** This install's last use of each session (epoch ms; newest kept). */
  readonly lastUsed?: Readonly<Record<string, number>>
}

export interface PiPrefs {
  read(): PiPrefsData
  lastSession(): string | undefined
  setLastSession(sessionPath: string): void
  touch(sessionPath: string): void
  forget(sessionPath: string): void
}

const FILE = 'prefs.json'
const LAST_USED_LIMIT = 200

function parse(text: string): PiPrefsData {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return {} }
  const record = rec(parsed)
  if (record === undefined) return {}
  const lastSession = str(record.lastSession)
  const lastUsed: Record<string, number> = {}
  for (const [key, value] of Object.entries(rec(record.lastUsed) ?? {})) {
    if (typeof value === 'number' && Number.isFinite(value)) lastUsed[key] = value
  }
  const kept = Object.entries(lastUsed).sort((a, b) => b[1] - a[1]).slice(0, LAST_USED_LIMIT)
  return {
    ...(lastSession === undefined || lastSession === '' ? {} : { lastSession }),
    ...(kept.length === 0 ? {} : { lastUsed: Object.fromEntries(kept) }),
  }
}

/** An in-memory store: a host that hands over no data directory keeps
 *  nothing rather than this backend guessing a path. */
export function memoryPiPrefs(): PiPrefs {
  let data: PiPrefsData = {}
  return {
    read: () => data,
    lastSession: () => data.lastSession,
    setLastSession: sessionPath => { data = { ...data, lastSession: sessionPath } },
    touch: sessionPath => {
      const lastUsed = { ...(data.lastUsed ?? {}), [sessionPath]: Date.now() }
      data = { ...data, lastUsed }
    },
    forget: sessionPath => {
      const lastUsed = { ...(data.lastUsed ?? {}) }
      delete lastUsed[sessionPath]
      data = { ...data, lastUsed, ...(data.lastSession === sessionPath ? { lastSession: undefined } : {}) }
    },
  }
}

export function filePiPrefs(dataDir: string, debug: (message: string) => void = () => {}): PiPrefs {
  const path = join(dataDir, FILE)
  const read = (): PiPrefsData => {
    try {
      return parse(readFileSync(path, 'utf8'))
    } catch {
      return {}
    }
  }
  const write = (data: PiPrefsData): void => {
    try {
      writeFileAtomic(dataDir, FILE, `${JSON.stringify(data, null, 2)}\n`)
    } catch (error) {
      debug(`pi: prefs write failed (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  return {
    read,
    lastSession: () => read().lastSession,
    setLastSession: sessionPath => { write({ ...read(), lastSession: sessionPath }) },
    touch: sessionPath => {
      const data = read()
      const lastUsed = Object.entries({ ...(data.lastUsed ?? {}), [sessionPath]: Date.now() })
        .sort((a, b) => b[1] - a[1])
        .slice(0, LAST_USED_LIMIT)
      write({ ...data, lastUsed: Object.fromEntries(lastUsed) })
    },
    forget: sessionPath => {
      const data = read()
      const lastUsed = { ...(data.lastUsed ?? {}) }
      delete lastUsed[sessionPath]
      write({ ...data, lastUsed, ...(data.lastSession === sessionPath ? { lastSession: '' } : {}) })
    },
  }
}
