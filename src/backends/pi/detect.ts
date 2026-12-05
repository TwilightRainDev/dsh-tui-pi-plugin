/**
 * PI backend detection: is a usable `pi` on this machine, and which version.
 *
 * Cheap on purpose: one `pi --version`, no RPC session, no network, and it
 * never throws. The version is informational (`contract.ts`): a version this
 * build has not been exercised against comes back as `drift`, which the picker
 * and `/doctor` show as a warning rather than a stop.
 */
import { spawn } from 'node:child_process'
import type { BackendDetection, BackendHost } from '../../agent/backend.js'
import { PI_BIN_ENV, piVersionDrift } from './contract.js'
import { installPiLocale, piText } from './text.js'

/** The executable to probe: `DSH_TUI_PI_BIN` when set, else `pi` on `PATH`. */
export function piExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[PI_BIN_ENV]?.trim()
  return configured !== undefined && configured !== '' ? configured : 'pi'
}

/** `pi --version` output, or undefined when the executable is not runnable.
 *  A hard 10s cap: a hung binary must not hold the picker frozen. */
export async function readPiVersion(executable: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  return new Promise(resolve => {
    let settled = false
    const done = (value: string | undefined) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let child
    try {
      child = spawn(executable, ['--version'], { env, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' })
    } catch {
      done(undefined)
      return
    }
    let stdout = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { stdout += chunk })
    child.on('error', () => done(undefined))
    child.on('close', code => {
      // Only a zero exit carries a version; anything else is "not usable".
      done(code === 0 ? /\d+\.\d+\.\d+/u.exec(stdout)?.[0] : undefined)
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      done(undefined)
    }, 10_000)
    timer.unref?.()
    child.on('close', () => clearTimeout(timer))
  })
}

export async function detectPi(host: BackendHost, env: NodeJS.ProcessEnv = process.env): Promise<BackendDetection> {
  installPiLocale(() => host.locale())
  const executable = piExecutable(env)
  const version = await readPiVersion(executable, env)
  if (version === undefined) return { installed: false, hint: piText('pi-not-installed') }
  // `auth` stays `unknown`: PI resolves its own credentials while it starts, and
  // guessing at its config files would be a second source of truth.
  const drift = piVersionDrift(version)
  return { installed: true, auth: 'unknown', version, ...(drift === undefined ? {} : { drift }) }
}
