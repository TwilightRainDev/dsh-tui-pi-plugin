/**
 * PI token usage → the channel's usage and cost shapes (`turn_end.message`
 * and every `message_update` carry the same provider-reported numbers).
 */
import type { CostReport, UsageDelta } from '../../../agent/events.js'
import { num, rec, str } from '../narrow.js'

export function usageOf(value: unknown): UsageDelta | undefined {
  const usage = rec(value)
  if (usage === undefined) return undefined
  const input = num(usage.input)
  const output = num(usage.output)
  const cacheRead = num(usage.cacheRead)
  const cacheWrite = num(usage.cacheWrite)
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) return undefined
  return {
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  }
}

/** PI reports a cost per request in USD; a zero total is "not priced", not
 *  a free call, so it is left out rather than drawn as 0. */
export function costOf(value: unknown): CostReport | undefined {
  const total = num(rec(rec(value)?.cost)?.total)
  if (total === undefined || total <= 0) return undefined
  return { amount: total, currency: str(rec(value)?.currency) ?? 'USD', source: 'backend' }
}
