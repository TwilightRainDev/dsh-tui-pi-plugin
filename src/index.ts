/**
 * The published entry of the PI backend plugin.
 *
 * The host imports this module only when a session actually selects the
 * backend, so nothing here runs at import time. The declared export name is
 * `backend`; `spec.id` in `dsh-plugin.json` must match `backend.id`.
 */
export { backend } from './backends/pi/backend.js'
