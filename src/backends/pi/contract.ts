/**
 * Version contract of the PI backend.
 *
 * This backend drives the user's own `pi` executable over its RPC mode; it does
 * not depend on any npm package, so there is no pinned SDK here. The version
 * read at detection time is informational only: a version outside the validated
 * set is reported as drift and never blocks the picker.
 */

/** Backend id of the PI backend (`AgentSessionRef.backendId`). */
export const PI_BACKEND_ID = 'pi'

/** User-facing backend name. */
export const PI_BACKEND_LABEL = 'PI'

/** The `pi` version this backend has been exercised against. */
export const VALIDATED_PI_VERSION = '1.6.0'

/** Environment variable pointing at a `pi` executable outside `PATH`. */
export const PI_BIN_ENV = 'DSH_TUI_PI_BIN'

/** The version when it is outside the validated set, else undefined. */
export function piVersionDrift(version: string | undefined): string | undefined {
  if (version === undefined || version === '') return undefined
  return version === VALIDATED_PI_VERSION ? undefined : version
}

/** How a user re-enters a PI session from a shell. PI's own harness has a
 *  `--session` flag, but the path is what we hold (`sessionFile`), not an id. */
export function piResumeCommand(sessionFile: string): string {
  return `pi --session "${sessionFile}"`
}
