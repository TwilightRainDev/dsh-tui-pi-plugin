/**
 * Where the published `@deepseek-harness-tui/dsh-tui` keeps the pieces the
 * self-hosted entry needs, and the version this package was written against.
 *
 * The frontend is not a dependency of this package: it is the host, installed
 * next to it, so both sides can be upgraded on their own. Its `exports` map
 * publishes the package root only, which is why the internal modules are
 * reached through the resolved root and why the version has to match exactly.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** The frontend version whose internals this package imports. */
export const HOST_VERSION = '0.20.2'

/** The installed frontend version, or undefined when it is not installed. */
export function hostVersion(): string | undefined {
  try {
    const entry = fileURLToPath(import.meta.resolve('@deepseek-harness-tui/dsh-tui'))
    const manifest = JSON.parse(readFileSync(join(dirname(entry), '..', '..', 'package.json'), 'utf8')) as { version?: string }
    return manifest.version
  } catch {
    return undefined
  }
}

/** Refuse to mount a frontend this package cannot drive. */
export function requireHost(): void {
  const version = hostVersion()
  if (version === undefined) {
    throw new Error(
      `the frontend is not installed. Run: npm install @deepseek-harness-tui/dsh-tui@${HOST_VERSION}`,
    )
  }
  if (version !== HOST_VERSION) {
    throw new Error(
      `the installed frontend is ${version}; this package drives ${HOST_VERSION}. Install that version, or upgrade this package: npm install @deepseek-harness-tui/dsh-tui@${HOST_VERSION}`,
    )
  }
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
