/**
 * One `pi --mode rpc` child: JSONL commands out on stdin, JSONL records in on
 * stdout, stderr forwarded line by line.
 *
 * The split of duties: this module knows about lines, ids and process
 * lifetime; what a record *means* is the session's business (`onEvent`).
 *
 * Closing is deliberate. PI ends on its own when stdin closes (verified
 * against 1.6.0), so `close()` ends stdin, waits, and only escalates to
 * signals when the child does not leave.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { LineFramer } from './frame.js'
import { str } from '../narrow.js'

/** A `{ type: 'response' }` record: the answer to one command, matched by id. */
export interface PiResponse {
  readonly command: string
  readonly success: boolean
  readonly data?: unknown
  readonly error?: string
}

export interface PiConnectionOptions {
  readonly executable: string
  /** Extra argv after `--mode rpc`. */
  readonly args?: readonly string[]
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  /** Every non-response record, in arrival order. */
  readonly onEvent: (record: Record<string, unknown>) => void
  readonly onStderr?: (line: string) => void
  readonly debug?: (message: string) => void
}

/** How long a command may take before it is a failure (a hung child must not
 *  leave a caller waiting forever). */
const DEFAULT_CALL_TIMEOUT_MS = 30_000
/** Signs that a shutdown did not go as planned; the socket is still readable,
 *  so the exit event is the evidence used. */
const STDIN_CLOSE_GRACE_MS = 3_000
const TERM_GRACE_MS = 3_000

interface Pending {
  readonly resolve: (response: PiResponse) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

export class PiConnection {
  readonly #options: PiConnectionOptions
  readonly #child: ChildProcess
  readonly #pending = new Map<string, Pending>()
  #counter = 0
  #closed = false
  #closePromise: Promise<void> | undefined
  readonly #exited: Promise<{ readonly code: number | null; readonly signal: string | null }>

  private constructor(options: PiConnectionOptions, child: ChildProcess) {
    this.#options = options
    this.#child = child
    this.#exited = new Promise(resolve => {
      child.once('exit', (code, signal) => resolve({ code, signal }))
    })
  }

  /** Start the child and wait until the process exists (or fails to). */
  static async start(options: PiConnectionOptions): Promise<PiConnection> {
    const child = spawn(
      options.executable,
      ['--mode', 'rpc', ...(options.args ?? [])],
      {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // A `.cmd` shim on Windows resolves only through the shell.
        shell: process.platform === 'win32',
      },
    )
    const connection = new PiConnection(options, child)
    connection.#wire()
    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => { cleanup(); resolve() }
      const onError = (error: Error) => { cleanup(); reject(error) }
      const cleanup = () => {
        child.off('spawn', onSpawn)
        child.off('error', onError)
      }
      child.once('spawn', onSpawn)
      child.once('error', onError)
    })
    return connection
  }

  /** Settles when the child has exited. */
  get exited(): Promise<{ readonly code: number | null; readonly signal: string | null }> {
    return this.#exited
  }

  get pid(): number | undefined {
    return this.#child.pid
  }

  get closed(): boolean {
    return this.#closed
  }

  /** Send one command and wait for its `{ type: 'response' }`. */
  call(command: Record<string, unknown>, options: { readonly timeoutMs?: number } = {}): Promise<PiResponse> {
    if (this.#closed) return Promise.reject(new Error('PI connection is closed'))
    const id = `c${++this.#counter}`
    const stdin = this.#child.stdin
    if (stdin === null) return Promise.reject(new Error('PI stdin is not available'))
    return new Promise<PiResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`PI did not answer ${str(command.type) ?? 'a command'} within ${options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS}ms`))
      }, options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS)
      timer.unref?.()
      this.#pending.set(id, { resolve, reject, timer })
      stdin.write(`${JSON.stringify({ ...command, id })}\n`, error => {
        if (error === null || error === undefined) return
        const entry = this.#pending.get(id)
        if (entry === undefined) return
        clearTimeout(entry.timer)
        this.#pending.delete(id)
        entry.reject(error)
      })
    })
  }

  /** End stdin (PI finishes its turn and exits), escalate only if it lingers. */
  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closePromise = this.#shutdown()
    return this.#closePromise
  }

  async #shutdown(): Promise<void> {
    this.#closed = true
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer)
      this.#pending.delete(id)
      entry.reject(new Error('PI connection closed'))
    }
    try { this.#child.stdin?.end() } catch { /* already gone */ }
    if (await this.#waitExit(STDIN_CLOSE_GRACE_MS)) return
    this.#options.debug?.('pi: did not exit after stdin closed, sending SIGTERM')
    try { this.#child.kill('SIGTERM') } catch { /* already gone */ }
    if (await this.#waitExit(TERM_GRACE_MS)) return
    this.#options.debug?.('pi: still running after SIGTERM, sending SIGKILL')
    try { this.#child.kill('SIGKILL') } catch { /* already gone */ }
    // Even a killed child can fail to report its exit (an uninterruptible
    // wait). Closing must stay bounded: the caller is holding a session slot.
    if (!await this.#waitExit(TERM_GRACE_MS)) this.#options.debug?.('pi: no exit after SIGKILL; giving up on it')
  }

  async #waitExit(timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), timeoutMs)
      timer.unref?.()
    })
    const result = await Promise.race([this.#exited.then(() => true as const), timeout])
    if (timer !== undefined) clearTimeout(timer)
    return result
  }

  #wire(): void {
    const framer = new LineFramer()
    const stderrFramer = new LineFramer()
    this.#child.stdout?.on('data', (chunk: Buffer) => {
      for (const line of framer.push(chunk)) this.#record(line)
    })
    this.#child.stdout?.on('end', () => {
      for (const line of framer.flush()) this.#record(line)
    })
    this.#child.stderr?.on('data', (chunk: Buffer) => {
      if (this.#options.onStderr === undefined) return
      for (const line of stderrFramer.push(chunk)) this.#options.onStderr(line)
    })
    this.#child.on('error', error => {
      this.#options.debug?.(`pi: child error: ${error.message}`)
    })
    this.#child.once('exit', (code, signal) => {
      this.#closed = true
      for (const [id, entry] of this.#pending) {
        clearTimeout(entry.timer)
        this.#pending.delete(id)
        entry.reject(new Error(`PI exited (code ${String(code)}${signal === null ? '' : `, signal ${signal}`}) before answering`))
      }
      this.#options.debug?.(`pi: exited code=${String(code)} signal=${String(signal)}`)
    })
  }

  #record(line: string): void {
    let record: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(line)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      record = parsed as Record<string, unknown>
    } catch {
      // A line that is not JSON is worth a line of debug, not a crash: the
      // child's stdout is a stream we do not own.
      this.#options.debug?.(`pi: unparsable line: ${line.slice(0, 200)}`)
      return
    }
    if (record.type === 'response') {
      const id = str(record.id)
      const entry = id === undefined ? undefined : this.#pending.get(id)
      if (entry !== undefined && id !== undefined) {
        clearTimeout(entry.timer)
        this.#pending.delete(id)
        entry.resolve({
          command: str(record.command) ?? '',
          success: record.success === true,
          ...(record.data === undefined ? {} : { data: record.data }),
          ...(str(record.error) === undefined ? {} : { error: str(record.error) as string }),
        })
        return
      }
    }
    this.#options.onEvent(record)
  }
}
