/**
 * Narrowing helpers for PI's RPC records. The wire is JSON the other process
 * writes; every field is read defensively and a wrong shape reads as "absent"
 * rather than throwing inside an event handler.
 */

export function rec(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function arr(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

export function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/** The first line of a message a child process wrote, clipped: PI's errors can
 *  carry multi-line hints and documentation paths that do not belong on a
 *  status row. The full text stays in the debug log. */
export function firstLine(value: unknown, max = 200): string {
  const text = str(value) ?? ''
  const line = text.split(/\r?\n/u)[0]?.trim() ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}
