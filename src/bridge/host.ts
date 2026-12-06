/**
 * Where the published `@deepseek-harness-tui/dsh-tui` keeps the pieces the
 * self-hosted entry needs — and everything else that entry wants beside this
 * package.
 *
 * None of these are dependencies of this package, on purpose. In plugin mode
 * the dsh profile supplies all of them; in self-hosted mode the user does.
 * Declaring them here would put a second copy of the frontend and of the
 * DeepSeek data-model libraries inside every profile that installs this plugin:
 * ~220 MB for a plugin whose own code is ~1 MB. So this file only *checks* for
 * them, and answers a missing or mismatched one with the command that fixes it.
 *
 * The versions in `PEERS` are the ones the frontend and this package were
 * verified together against; `scripts/selfcheck.ts` keeps them equal to the
 * `peerDependencies` in `package.json`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, parse as parsePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** A setup problem: one line and the command that fixes it, not a stack. */
export class SetupError extends Error {
  override readonly name = 'SetupError'
}

/** The frontend version whose internals this package imports. */
export const HOST_VERSION = '0.20.2'

/** Everything the self-hosted entry wants installed beside this package. */
export const PEERS: ReadonlyArray<readonly [name: string, range: string]> = [
  ['@deepseek-ai/cordis', '^4.0.1'],
  ['@deepseek-ai/dsh-agent', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-agent-instructions', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-atomic-write', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-llm', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-llm-pi-ai', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-scope', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-session', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-session-persistence-jsonl', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-skill', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-system-prompt', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-tool-ask-user', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-user-questions', '0.2.2-rc.5'],
  ['@deepseek-ai/schemastery', '^3.18.1'],
  ['@deepseek-harness-tui/dsh-tui', HOST_VERSION],
]

/** Whether an installed version satisfies the two range forms used above. */
function satisfies(installed: string, range: string): boolean {
  if (!range.startsWith('^')) return installed === range
  const wanted = range.slice(1).split('.').map(Number)
  const found = installed.split('-')[0]?.split('.').map(Number) ?? []
  if (wanted[0] !== found[0] || wanted[0] === undefined) return false
  for (let index = 1; index < 3; index += 1) {
    const a = found[index] ?? 0
    const b = wanted[index] ?? 0
    if (a !== b) return a > b
  }
  return true
}

/** The installed version of a package visible from here, or undefined. */
function installedVersion(name: string): string | undefined {
  let entry: string
  try {
    entry = fileURLToPath(import.meta.resolve(name))
  } catch {
    return undefined
  }
  let dir = dirname(entry)
  const root = parsePath(dir).root
  while (dir !== root) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }
        if (parsed.version !== undefined) return parsed.version
      } catch {
        // A broken manifest reads as "not the version we wanted" either way.
      }
    }
    dir = dirname(dir)
  }
  return undefined
}

/** Peers that are absent or not the version this package was verified with. */
export function peerProblems(): string[] {
  const problems: string[] = []
  for (const [name, range] of PEERS) {
    const found = installedVersion(name)
    if (found === undefined) problems.push(`${name}@${range} (not installed)`)
    else if (!satisfies(found, range)) problems.push(`${name}@${range} (found ${found})`)
  }
  return problems
}

/** The one command that installs this package with the peers beside it. */
export function installCommand(): string {
  return `npm install -g @twilightrain/dsh-tui-pi ${PEERS.map(([name, range]) => `${name}@${range}`).join(' ')}`
}

/** Refuse to mount a frontend this package cannot drive, or peers it lacks. */
export function requirePeers(): void {
  const problems = peerProblems()
  if (problems.length === 0) return
  throw new SetupError(
    `the self-hosted entry needs ${problems.length} package(s) beside this one:\n  ${problems.join('\n  ')}\nInstall them, then run again:\n  ${installCommand()}`,
  )
}

/** The installed frontend version, or undefined when it is not installed. */
export function hostVersion(): string | undefined {
  return installedVersion('@deepseek-harness-tui/dsh-tui')
}

/** Directory holding the package's compiled `dsh-adapter/` modules. */
export function adapterDir(): string {
  // The root export resolves to `<package>/lib/types/index.js`.
  const entry = fileURLToPath(import.meta.resolve('@deepseek-harness-tui/dsh-tui'))
  return join(dirname(entry), 'dsh-adapter')
}

/** Import one compiled module of the host by its file name. */
export async function hostModule<T>(file: string): Promise<T> {
  return import(pathToFileURL(join(adapterDir(), file)).href) as Promise<T>
}
