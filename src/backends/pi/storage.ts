/**
 * Where PI keeps its sessions, worked out the way PI works it out.
 *
 * PI resolves the session directory from four sources, in this order:
 * `--session-dir` (this backend never passes it), `PI_CODING_AGENT_SESSION_DIR`,
 * the `sessionDir` setting, then `<agentDir>/sessions`. The agent directory
 * itself is `PI_CODING_AGENT_DIR` or `~/.pi/agent`.
 *
 * Under that root, sessions live in one bucket per working directory:
 * `--<cwd with the leading separator dropped and / \ : replaced by ->--`.
 * Reading the buckets instead of asking PI keeps the list available before any
 * child runs. The layout is PI's own and stable across releases; a bucket we
 * cannot parse is skipped, never fatal.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { rec, str } from './narrow.js'

export interface PiStoragePaths {
  readonly agentDir: string
  readonly sessionsRoot: string
  /** Where the session directory came from, for `/doctor`. */
  readonly sessionRootSource: 'env' | 'project-settings' | 'settings' | 'default'
  /**
   * `flat` when the directory was named outright (environment, settings): PI
   * writes the `.jsonl` files directly there. `bucket` for the default root,
   * where each working directory gets its own `--<cwd>--` subdirectory.
   */
  readonly layout: 'flat' | 'bucket'
}

/** `~` and `$HOME` at the head of a configured path, as PI expands them. */
function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/** The `sessionDir` a settings file declares, if it declares one. */
function sessionDirOf(path: string): string | undefined {
  try {
    const settings = rec(JSON.parse(readFileSync(path, 'utf8')))
    const dir = str(settings?.sessionDir)
    return dir === undefined || dir.trim() === '' ? undefined : expandHome(dir)
  } catch {
    return undefined
  }
}

export function piStorage(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): PiStoragePaths {
  const configuredAgent = env.PI_CODING_AGENT_DIR?.trim()
  const agentDir = configuredAgent !== undefined && configuredAgent !== '' ? expandHome(configuredAgent) : join(homedir(), '.pi', 'agent')
  const fromEnv = env.PI_CODING_AGENT_SESSION_DIR?.trim()
  if (fromEnv !== undefined && fromEnv !== '') {
    return { agentDir, sessionsRoot: expandHome(fromEnv), sessionRootSource: 'env', layout: 'flat' }
  }
  // Project settings load before trust and may redirect sessions, so they are
  // consulted before the user-level file (PI's own rule for `sessionDir`).
  const project = sessionDirOf(join(cwd, '.pi', 'settings.json'))
  if (project !== undefined) return { agentDir, sessionsRoot: isAbsolute(project) ? project : join(cwd, project), sessionRootSource: 'project-settings', layout: 'flat' }
  const user = sessionDirOf(join(agentDir, 'settings.json'))
  if (user !== undefined) return { agentDir, sessionsRoot: user, sessionRootSource: 'settings', layout: 'flat' }
  return { agentDir, sessionsRoot: join(agentDir, 'sessions'), sessionRootSource: 'default', layout: 'bucket' }
}

/** The bucket directory name for one working directory (PI's encoding). */
export function sessionBucket(cwd: string): string {
  const stripped = cwd.replace(/^[/\\]+/u, '')
  return `--${stripped.replace(/[/\\:]/gu, '-')}--`
}

/** One session file's path, from its bucket and name. */
export function sessionFilePath(sessionsRoot: string, cwd: string, fileName: string): string {
  return join(sessionsRoot, sessionBucket(cwd), fileName)
}

/** `.jsonl` files of one directory, newest name first (names start with an
 *  ISO timestamp, so name order is creation order). */
export function listSessionFiles(dir: string): readonly string[] {
  try {
    return readdirSync(dir)
      .filter(name => name.endsWith('.jsonl'))
      .sort((a, b) => b.localeCompare(a))
      .map(name => join(dir, name))
  } catch {
    return []
  }
}

/** The session files of one working directory. */
export function listBucket(sessionsRoot: string, cwd: string): readonly string[] {
  return listSessionFiles(join(sessionsRoot, sessionBucket(cwd)))
}

/**
 * Every stored session file in scope. A flat root (an explicitly configured
 * directory) holds one project's files; the default root holds one bucket per
 * working directory, and `allProjects` crosses all of them.
 */
export function sessionFilesFor(paths: PiStoragePaths, cwd: string, allProjects: boolean): readonly string[] {
  if (paths.layout === 'flat') return listSessionFiles(paths.sessionsRoot)
  return allProjects ? listAllBuckets(paths.sessionsRoot).flatMap(bucket => listSessionFiles(bucket)) : listBucket(paths.sessionsRoot, cwd)
}

/** Every bucket PI knows, for `allProjects` listings. */
export function listAllBuckets(sessionsRoot: string): readonly string[] {
  try {
    return readdirSync(sessionsRoot)
      .filter(name => name.startsWith('--') && name.endsWith('--'))
      .map(name => join(sessionsRoot, name))
  } catch {
    return []
  }
}

/** How much of one transcript is read. A session larger than this is listed
 *  from its header alone: parsing a 100 MB log on every picker refresh costs
 *  more than the row is worth. */
export const MAX_SESSION_BYTES = 64 * 1024 * 1024

/** One parsed session file: its header and every entry line. */
export interface PiSessionFile {
  readonly path: string
  readonly header: Record<string, unknown> | undefined
  readonly entries: readonly Record<string, unknown>[]
  readonly bytes: number
  readonly modifiedAt: number
  /** Whether the file ends on a line break: a crashed append can leave a
   *  half-written tail, and the next writer has to repair the boundary. */
  readonly endsWithNewline: boolean
}

/** Read a session file line by line, off the render thread. A line that is not
 *  JSON is skipped: a half-written tail (PI crashed mid-append) must not hide
 *  the rest. An unreadable file reads as absent, and a file past
 *  {@link MAX_SESSION_BYTES} is reported by its header only. */
export async function readSessionFile(path: string): Promise<PiSessionFile | undefined> {
  let text: string
  let bytes: number
  let modifiedAt: number
  try {
    const info = await stat(path)
    bytes = info.size
    modifiedAt = info.mtimeMs
    if (bytes > MAX_SESSION_BYTES) return { path, header: undefined, entries: [], bytes, modifiedAt, endsWithNewline: true }
    text = await readFile(path, 'utf8')
  } catch {
    return undefined
  }
  let header: Record<string, unknown> | undefined
  const entries: Record<string, unknown>[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { continue }
    const record = rec(parsed)
    if (record === undefined) continue
    if (header === undefined && str(record.type) === 'session') {
      header = record
      continue
    }
    if (str(record.id) !== undefined) entries.push(record)
  }
  return { path, header, entries, bytes, modifiedAt, endsWithNewline: text === '' || text.endsWith('\n') }
}
