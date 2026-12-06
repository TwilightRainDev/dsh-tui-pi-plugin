/**
 * Self-hosted entry: run the TUI without dsh, with PI as the kernel.
 *
 * No profile, no `dsh` command, no dsh package: a cordis root of our own, the
 * one service the frontend cannot start without (an empty command line), the PI
 * backend registered straight into the host registry, and the frontend mounted
 * on top. Everything the frontend would have taken from dsh is either absent
 * (the frontend degrades) or owned by the frontend itself.
 */
import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { requirePeers, hostModule } from './host.js'

interface Manifest {
  readonly id: string
  readonly [key: string]: unknown
}

interface HostRegistry {
  registerBackend(entry: { manifest: Manifest; load?: () => Promise<Record<string, unknown>> }): void
}

interface HostLiteProfile {
  ENTRY_ROW_DEFAULTS: Record<string, unknown>
}

interface HostContribution {
  backendManifestOf(spec: unknown): Manifest
}

interface HostPlugin {
  apply(ctx: Context, config: unknown, configOwner: Context, runtimeOptions: Record<string, unknown>): Promise<void>
}

interface HostRoot {
  Config(config: Record<string, unknown>): unknown
}

export interface BridgeOptions {
  /** Kernel id to start; PI is the only backend this package registers. */
  readonly kernel?: string
  /** Directory the session and its tools run in. */
  readonly cwd?: string
}

/** The backend spec this package declares for dsh, reused as the registry entry. */
function pluginSpec(): unknown {
  const file = new URL('../../dsh-plugin.json', import.meta.url)
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as {
    contributes?: Record<string, { spec?: unknown }[]>
  }
  const contribution = manifest.contributes?.['x-dsh-tui']?.[0]
  if (contribution?.spec === undefined) throw new Error('dsh-plugin.json declares no TUI backend contribution')
  return contribution.spec
}

export async function startBridge(options: BridgeOptions = {}): Promise<Context> {
  // Before any peer is imported: the check has to be able to answer with the
  // install command, which a failed static import never gets the chance to do.
  requirePeers()
  const kernel = options.kernel ?? 'pi'
  const [cordis, plugin, host, lite, registry, contribution, owned] = await Promise.all([
    import('@deepseek-ai/cordis'),
    hostModule<HostPlugin>('plugin.js'),
    import('@deepseek-harness-tui/dsh-tui') as Promise<HostRoot>,
    hostModule<HostLiteProfile>('lite-profile.js'),
    hostModule<HostRegistry>('backend-registry.js'),
    hostModule<HostContribution>('backend-contribution.js'),
    import('../index.js'),
  ])
  registry.registerBackend({
    manifest: contribution.backendManifestOf(pluginSpec()),
    load: async () => ({ backend: owned.backend }),
  })

  const ctx = new cordis.Context()
  // The frontend reads this before anything else; an empty list means "no command line".
  ctx.provide('cmdlineArgs', [])
  const config = host.Config({
    ...lite.ENTRY_ROW_DEFAULTS,
    backend: kernel,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  })
  await plugin.apply(ctx, config, ctx, {
    deferBackendOpen: true,
    profile: 'dsh-tui-pi',
    entryKernel: kernel,
    exitSeam: {},
  })
  return ctx
}
