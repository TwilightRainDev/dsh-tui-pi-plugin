#!/usr/bin/env node
// Launcher: start the TUI on our own cordis root, with PI as the kernel.
// No dsh install, no profile, nothing from the dsh packages.
import { startBridge } from '../lib/bridge/main.js'

const ctx = await startBridge({ cwd: process.cwd() })

const stop = async (code = 0) => {
  try {
    await ctx.dispose?.()
  } finally {
    process.exit(code)
  }
}
process.once('SIGINT', () => void stop(130))
process.once('SIGTERM', () => void stop(143))
