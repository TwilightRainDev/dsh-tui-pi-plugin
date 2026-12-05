/**
 * Where the published `@deepseek-harness-tui/dsh-tui` keeps the pieces the
 * self-hosted entry needs. Its `exports` map publishes the package root only, so
 * the internal modules are reached through the resolved root instead of a
 * subpath import; the dependency is pinned to one version for that reason.
 */
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
