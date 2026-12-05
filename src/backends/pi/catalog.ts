/**
 * The PI session browser: what is on disk, one row per stored session.
 *
 * This is the offline half — no child process, no network. It reads PI's own
 * session files (see `storage.ts` for where they are), derives a row from the
 * header plus a scan of the entries, and answers the same questions the other
 * backends answer: list, one row, a preview, rename, delete.
 *
 * Rename appends a `session_info` entry, which is the entry PI itself writes
 * when a session is named; the file stays PI's, the format stays append-only.
 * Delete removes the file, which is PI's own documented way and what the user
 * asked for; the channel asks for confirmation before calling this.
 */
import { randomBytes } from 'node:crypto'
import { appendFile, stat, unlink } from 'node:fs/promises'
import { basename } from 'node:path'
import type { SessionCatalog, SessionListScope } from '../../agent/backend.js'
import type { PreviewEntry, SessionSummary } from '../../agent/index.js'
import { historyFromEntries } from './history.js'
import type { PiPrefs } from './prefs.js'
import { rec, str } from './narrow.js'
import { piStorage, readSessionFile, sessionFilesFor, type PiSessionFile } from './storage.js'
import { PI_BACKEND_ID } from './contract.js'
import { piText } from './text.js'

export interface PiCatalogDeps {
  /** The working directory whose bucket the list defaults to. */
  readonly cwd: () => string
  /** This install's notes; absent means nothing was used here before. */
  readonly prefs?: () => PiPrefs | undefined
  readonly debug?: (message: string) => void
  readonly env?: NodeJS.ProcessEnv
}

/** The display name a stored session carries: the last `session_info` entry
 *  wins, else its first prompt stands in, else the directory's name. */
function titleOf(file: PiSessionFile, cwd: string): SessionSummary['title'] {
  let named: string | undefined
  let firstPrompt: string | undefined
  for (const entry of file.entries) {
    const type = str(entry.type)
    if (type === 'session_info') {
      const name = str(entry.name)
      if (name !== undefined && name.trim() !== '') named = name
      continue
    }
    if (firstPrompt !== undefined || type !== 'message') continue
    const message = rec(entry.message)
    if (str(message?.role) !== 'user') continue
    const content = message?.content
    const text = typeof content === 'string'
      ? content
      : contentBlocksText(content)
    if (text.trim() !== '') firstPrompt = text.trim()
  }
  if (named !== undefined) return { text: named, source: 'renamed' }
  if (firstPrompt !== undefined) {
    const oneLine = firstPrompt.replace(/\s+/gu, ' ').trim()
    return { text: oneLine.length > 60 ? `${oneLine.slice(0, 59)}…` : oneLine, source: 'prompt' }
  }
  const name = basename(cwd)
  return { text: name === '' ? cwd : name, source: 'fallback' }
}

/** Text of a stored user message's content array (blocks of `text` only). */
function contentBlocksText(value: unknown): string {
  if (!Array.isArray(value)) return ''
  return value.map(block => {
    const record = rec(block)
    return str(record?.type) === 'text' ? str(record?.text) ?? '' : ''
  }).join('')
}

/** Whether the session ever recorded a human message: the picker hides the
 *  rows that only ever wrote their own boot policy. */
function hasPromptOf(file: PiSessionFile): boolean {
  return file.entries.some(entry => {
    const type = str(entry.type)
    if (type === 'message') return str(rec(entry.message)?.role) === 'user'
    if (type === 'custom_message') return entry.display !== false
    return false
  })
}

/** The model last seen in the log: the latest model change or assistant
 *  message, whichever came last. */
function modelOf(file: PiSessionFile): string | undefined {
  let model: string | undefined
  for (const entry of file.entries) {
    if (str(entry.type) === 'model_change') model = str(entry.modelId) ?? model
    else if (str(entry.type) === 'message' && str(rec(entry.message)?.role) === 'assistant') model = str(rec(entry.message)?.model) ?? model
  }
  return model
}

function rowOf(file: PiSessionFile, lastUsed: number | undefined): SessionSummary | undefined {
  const header = file.header
  const id = str(header?.id)
  if (header === undefined || id === undefined) return undefined
  const cwd = str(header.cwd) ?? ''
  const parent = str(header.parentSession)
  const createdAt = Date.parse(str(header.timestamp) ?? '')
  const title = titleOf(file, cwd)
  return {
    id,
    backendId: PI_BACKEND_ID,
    kind: parent === undefined || parent === '' ? { kind: 'root' } : { kind: 'fork', parent },
    title,
    cwd,
    createdAt: Number.isFinite(createdAt) ? createdAt : file.modifiedAt,
    updatedAt: Math.max(file.modifiedAt, lastUsed ?? 0),
    bytes: file.bytes,
    hasPrompt: hasPromptOf(file),
    agentPreset: undefined,
    model: modelOf(file),
    label: undefined,
    branch: undefined,
    childCount: 0,
  }
}

/** The stored file of one session id, searched in one directory's bucket or
 *  (without a directory) across every bucket. */
export async function findPiSessionPath(env: NodeJS.ProcessEnv, sessionId: string, cwd: string | undefined): Promise<string | undefined> {
  const paths = piStorage(env, cwd ?? process.cwd())
  for (const path of sessionFilesFor(paths, cwd ?? process.cwd(), cwd === undefined)) {
    const file = await readSessionFile(path)
    if (file !== undefined && str(file.header?.id) === sessionId) return path
  }
  return undefined
}

export function createPiCatalog(deps: PiCatalogDeps): SessionCatalog {
  const env = deps.env ?? process.env
  const lastUsed = (): Readonly<Record<string, number>> => deps.prefs?.()?.read().lastUsed ?? {}

  /** Parsed files, keyed by size and mtime: opening the picker twice must not
   *  re-parse every transcript on disk (a bucket can hold hundreds). */
  const cache = new Map<string, PiSessionFile>()

  const readCached = async (path: string): Promise<PiSessionFile | undefined> => {
    let size = 0
    let modifiedAt = 0
    try {
      const info = await stat(path)
      size = info.size
      modifiedAt = info.mtimeMs
    } catch {
      return undefined
    }
    const hit = cache.get(path)
    if (hit !== undefined && hit.bytes === size && hit.modifiedAt === modifiedAt) return hit
    const file = await readSessionFile(path)
    if (file !== undefined) cache.set(path, file)
    return file
  }

  const filesFor = async (scope: SessionListScope | undefined): Promise<readonly PiSessionFile[]> => {
    const cwd = scope?.cwd ?? deps.cwd()
    const allProjects = scope?.allProjects === true
    const storage = piStorage(env, cwd)
    const files: PiSessionFile[] = []
    for (const path of sessionFilesFor(storage, cwd, allProjects)) {
      const file = await readCached(path)
      if (file === undefined || file.header === undefined) continue
      // An explicitly configured directory holds every project's files side by
      // side; a scoped listing still means this working directory only.
      if (!allProjects && storage.layout === 'flat' && scope?.cwd !== undefined && str(file.header.cwd) !== scope.cwd) continue
      files.push(file)
    }
    return files
  }

  const find = async (sessionId: string, cwd: string | undefined): Promise<PiSessionFile | undefined> => {
    for (const file of await filesFor(cwd === undefined ? { allProjects: true } : { cwd })) {
      if (str(file.header?.id) === sessionId) return file
    }
    return undefined
  }

  return {
    async list(scope: SessionListScope = {}): Promise<readonly SessionSummary[]> {
      const used = lastUsed()
      return (await filesFor(scope))
        .map(file => rowOf(file, used[file.path] ?? used[str(file.header?.id) ?? '']))
        .filter((row): row is SessionSummary => row !== undefined)
        .sort((a, b) => b.updatedAt - a.updatedAt)
    },
    async info(sessionId: string, cwd?: string): Promise<SessionSummary | undefined> {
      const file = await find(sessionId, cwd)
      if (file === undefined) return undefined
      return rowOf(file, lastUsed()[file.path])
    },
    async preview(sessionId: string, options: { readonly cwd?: string; readonly limit?: number } = {}): Promise<readonly PreviewEntry[]> {
      const file = await find(sessionId, options.cwd)
      if (file === undefined) return []
      const events = historyFromEntries(file.entries, str(file.entries[file.entries.length - 1]?.id))
      const rows: PreviewEntry[] = []
      for (const event of events) {
        if (event.type !== 'user.message' && event.type !== 'assistant.message') continue
        const text = event.type === 'user.message' ? event.text : event.blocks.map(block => block.text ?? '').join('')
        if (text.trim() === '') continue
        rows.push({ role: event.type === 'user.message' ? 'user' : 'assistant', text, at: event.time })
      }
      const limit = options.limit ?? 6
      return rows.slice(Math.max(0, rows.length - limit))
    },
    async rename(sessionId: string, title: string, cwd?: string): Promise<void> {
      const file = await find(sessionId, cwd)
      if (file === undefined) throw new Error(piText('pi-session-missing', { id: sessionId }))
      const leaf = file.entries[file.entries.length - 1]
      let id = randomBytes(4).toString('hex')
      const taken = new Set(file.entries.map(entry => str(entry.id)).filter((value): value is string => value !== undefined))
      while (taken.has(id)) id = randomBytes(4).toString('hex')
      const entry = {
        type: 'session_info',
        id,
        parentId: str(leaf?.id) ?? null,
        timestamp: new Date().toISOString(),
        name: title,
      }
      // A crashed append can leave a line without its newline; writing straight
      // onto it would glue two records into one unparsable line.
      await appendFile(file.path, `${file.endsWithNewline ? '' : '\n'}${JSON.stringify(entry)}\n`)
      cache.delete(file.path)
    },
    async delete(sessionId: string, cwd?: string): Promise<void> {
      const file = await find(sessionId, cwd)
      if (file === undefined) throw new Error(piText('pi-session-missing', { id: sessionId }))
      await unlink(file.path)
      cache.delete(file.path)
      deps.prefs?.()?.forget(file.path)
    },
  }
}
