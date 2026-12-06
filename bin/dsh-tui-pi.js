#!/usr/bin/env node
// Launcher: start the TUI on our own cordis root, with PI as the kernel.
// No dsh install, no profile, nothing from the dsh command or its host.
import { startBridge } from '../lib/bridge/main.js'
import { SetupError } from '../lib/bridge/host.js'

let ctx
try {
  ctx = await startBridge({ cwd: process.cwd() })
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  // Missing or mismatched peers are a setup problem, not a crash: the message
  // already carries the command that fixes it, so no stack goes with it.
  const setup = error instanceof SetupError
  process.stderr.write(`dsh-tui-pi: ${setup ? message : `cannot start: ${message}`}\n`)
  if (!setup) process.stderr.write(`${error instanceof Error ? error.stack ?? '' : ''}\n`)
  process.exit(1)
}

const stop = async (code = 0) => {
  try {
    await ctx.dispose?.()
  } finally {
    process.exit(code)
  }
}
process.once('SIGINT', () => void stop(130))
process.once('SIGTERM', () => void stop(143))
