/**
 * The PI backend: it drives the user's own `pi` executable in its RPC mode
 * (JSONL over stdio), the same way the Codex backend drives `codex app-server`
 * — no npm package, no generated protocol types.
 *
 * Three pieces hang off this one object: detection (one `--version` probe),
 * opening (a fresh session, or a stored one by id), and the offline catalog of
 * stored sessions with the launcher's remembered-session notes.
 */
import type { AgentBackend, BackendDetection, BackendHost, OpenTarget } from '../../agent/backend.js'
import type { AgentSession } from '../../agent/session.js'
import { createPiCatalog, findPiSessionPath } from './catalog.js'
import { PI_BACKEND_ID, PI_BACKEND_LABEL, piResumeCommand } from './contract.js'
import { detectPi, piExecutable, readPiVersion } from './detect.js'
import { filePiPrefs, memoryPiPrefs, type PiPrefs } from './prefs.js'
import { openPiSession } from './session/session.js'
import { installPiLocale, piText } from './text.js'

/**
 * The host of the most recent detect / open. The catalog is a static property
 * of the backend and is asked before any session exists, so it cannot be handed
 * a host the way `open()` is; it reads the one captured here. A host with no
 * data directory remembers nothing rather than this backend guessing a path.
 */
let catalogHost: BackendHost | undefined

const rememberHost = (host: BackendHost): void => {
  catalogHost = host
  installPiLocale(host.locale)
}

const catalogPrefs = (): PiPrefs | undefined => {
  const dir = catalogHost?.dataDir
  const host = catalogHost
  return dir === undefined || host === undefined ? undefined : filePiPrefs(dir, message => host.debug(message))
}

const prefsOf = (host: BackendHost): PiPrefs =>
  host.dataDir === undefined ? memoryPiPrefs() : filePiPrefs(host.dataDir, message => host.debug(message))

export const backend: AgentBackend = {
  id: PI_BACKEND_ID,
  descriptor: { label: PI_BACKEND_LABEL },
  catalog: createPiCatalog({
    cwd: () => catalogHost?.cwd ?? process.cwd(),
    prefs: catalogPrefs,
    debug: message => catalogHost?.debug(message),
  }),
  launch: {
    sessionPrefs: host => prefsOf(host),
    resumeCommand: sessionId => piResumeCommand(sessionId),
  },
  detect(host: BackendHost): Promise<BackendDetection> {
    rememberHost(host)
    return detectPi(host)
  },
  async open(target: OpenTarget, host: BackendHost): Promise<AgentSession> {
    rememberHost(host)
    const executable = piExecutable()
    const version = await readPiVersion(executable)
    if (version === undefined) {
      // Say why, instead of letting the spawn failure surface as a bare ENOENT.
      throw new Error(piText('pi-not-installed'))
    }
    if (target.kind === 'create') {
      const session = await openPiSession({ target, host, executable, version })
      prefsOf(host).touch(session.ref.sessionId)
      return session
    }
    const sessionPath = await findPiSessionPath(process.env, target.sessionId, target.cwd ?? host.cwd)
    if (sessionPath === undefined) throw new Error(piText('pi-session-missing', { id: target.sessionId }))
    const session = await openPiSession({ target, host, executable, version, sessionPath })
    prefsOf(host).touch(session.ref.sessionId)
    prefsOf(host).setLastSession(sessionPath)
    return session
  },
}
