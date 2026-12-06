/**
 * Package self-check (`npm run selfcheck`): the parts of this plugin that can
 * be checked without a `pi` binary on the machine.
 *
 *  1. Framing: UTF-8 decoding happens before the LF split, so U+2028/U+2029
 *     stay inside one record, a multi-byte character split across two chunks
 *     survives, and a 100k-line stream neither drops nor duplicates a line.
 *  2. Live translation: a recorded turn (text deltas, a tool call and its
 *     result, usage) becomes the events the channel expects, an unknown or
 *     malformed record is ignored, and the turn closes as completed.
 *  3. Stored history: only the active branch (leaf back through `parentId`) is
 *     replayed, and user/assistant/tool entries map to their event types.
 *
 * What this gate cannot see: the child process itself. Driving a real `pi`
 * needs a model endpoint (the sandbox harness replays one locally) and is done
 * by hand; here the wire records are fed in directly, record by record.
 *
 * Run: node --import tsx/esm scripts/selfcheck.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { AgentEvent } from '../src/agent/events.js'
import { installPiLocale, piText } from '../src/backends/pi/text.js'
import { LineFramer } from '../src/backends/pi/rpc/frame.js'
import { contentBlocks, toolCallsOf } from '../src/backends/pi/translate/content.js'
import { piEmits } from '../src/backends/pi/translate/events.js'
import { createPiTranslator } from '../src/backends/pi/translate/live.js'
import { historyFromEntries, activePath } from '../src/backends/pi/history.js'
import { sessionBucket, piStorage } from '../src/backends/pi/storage.js'
import { HOST_VERSION, PEERS, installCommand } from '../src/bridge/host.js'

let passed = 0
const check = (label: string, ok: boolean, detail?: string): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${detail}`)
  passed += 1
  console.log(`PASS ${label}`)
}

// ── 1. framing ──────────────────────────────────────────────────────────
{
  const framer = new LineFramer()
  const tricky = '甲\u2028乙\u2029丙'
  const rows = Array.from({ length: 100_000 }, (_, index) => JSON.stringify({ id: index, text: `${tricky}-${index}` }))
  const payload = Buffer.from(`${rows.join('\n')}\n`, 'utf8')
  const lines: string[] = []
  let cursor = 0
  // Chunk sizes that never line up with a record and cross multi-byte characters.
  while (cursor < payload.length) {
    const size = 1 + ((cursor * 7919) % 37)
    for (const line of framer.push(payload.subarray(cursor, cursor + size))) lines.push(line)
    cursor += size
  }
  for (const line of framer.flush()) lines.push(line)
  check('framing: 100k lines in, 100k out', lines.length === rows.length, `${lines.length}`)
  check('framing: every record parses with U+2028/U+2029 intact', lines.every((line, index) => {
    const parsed = JSON.parse(line) as { id: number; text: string }
    return parsed.id === index && parsed.text === `${tricky}-${index}`
  }))

  const crlf = new LineFramer()
  check('framing: a trailing CR is not part of the record', crlf.push(Buffer.from('{"a":1}\r\n{"b":2}\n', 'utf8')).join('|') === '{"a":1}|{"b":2}')
  check('framing: an unterminated tail survives flush', crlf.flush().length === 0)
}

// ── 2. live translation ─────────────────────────────────────────────────
{
  installPiLocale(() => 'zh')
  const translator = createPiTranslator({ t: (key, params) => piText(key, params) })
  const events: AgentEvent[] = []
  const records: Record<string, unknown>[] = [
    { type: 'agent_start' },
    { type: 'turn_start' },
    { type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '你' } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '好' } },
    { type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command: 'echo hi' } },
    { type: 'tool_execution_update', toolCallId: 'call_1', toolName: 'bash', args: {}, partialResult: { content: [] } },
    { type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'bash', result: { content: [{ type: 'text', text: 'hi\n' }] }, isError: false },
    {
      type: 'turn_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '你好' }],
        model: 'sandbox-model',
        usage: { input: 12, output: 8, cacheRead: 0, cacheWrite: 0 },
      },
    },
    { type: 'agent_settled', aborted: false },
  ]
  for (const record of records) events.push(...translator.record(record).events)
  check('live: the turn opened before any delta', events.findIndex(event => event.type === 'turn.start') < events.findIndex(event => event.type === 'assistant.delta'))
  const text = events.filter(event => event.type === 'assistant.delta' && event.delta.kind === 'text').map(event => event.delta.kind === 'text' ? event.delta.text : '').join('')
  check('live: text deltas arrive in order', text === '你好', text)
  check('live: the tool call became a card event', events.some(event => event.type === 'tool.call' && event.callId === 'call_1' && event.name === 'bash'))
  check('live: the tool result carries its body', events.some(event => event.type === 'tool.result' && event.text === 'hi\n' && !event.isError))
  check('live: the settled message carries usage', events.some(event => event.type === 'assistant.message' && event.usage?.input === 12 && event.usage?.output === 8))
  const end = events.find(event => event.type === 'turn.end')
  check('live: the turn closed as completed', end !== undefined && end.type === 'turn.end' && end.reason.kind === 'completed')
  check('live: exactly one turn.end', events.filter(event => event.type === 'turn.end').length === 1)

  const notices = events.filter(event => event.type === 'notice').map(event => event.type === 'notice' ? event.text : '')
  check('live: no rendered sentence leaks a template placeholder', notices.every(text => !text.includes('{{')), notices.join(' | '))

  const argsTranslator = createPiTranslator({ t: (key, params) => piText(key, params) })
  argsTranslator.record({ type: 'agent_start' })
  argsTranslator.record({ type: 'turn_start' })
  argsTranslator.record({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call_7', toolName: 'bash' } })
  const argsEvents = argsTranslator.record({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '{"command":' } }).events
  const argDelta = argsEvents.find(event => event.type === 'assistant.delta')
  check('live: argument deltas are paired through the block index', argDelta !== undefined && argDelta.type === 'assistant.delta' && argDelta.delta.kind === 'tool-args' && argDelta.delta.callId === 'call_7' && argDelta.delta.partialJson === '{"command":')

  const failed = createPiTranslator({ t: (key, params) => piText(key, params) })
  failed.record({ type: 'agent_start' })
  failed.record({ type: 'turn_start' })
  const failedEvents = failed.record({
    type: 'turn_end',
    message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'No API key found for the selected model.\nSee docs/providers.md for how to sign in.' },
  }).events
  const failureNotice = failedEvents.find(event => event.type === 'notice')
  check('live: a failed turn says why instead of drawing an empty reply',
    failureNotice !== undefined && failureNotice.type === 'notice' && failureNotice.text.includes('No API key found') && !failureNotice.text.includes('docs/providers.md'))
  check('live: a failed turn draws no empty assistant message', !failedEvents.some(event => event.type === 'assistant.message'))

  const retried = createPiTranslator({ t: (key, params) => piText(key, params) }).record({
    type: 'auto_retry_start',
    attempt: 1,
    maxAttempts: 3,
    errorMessage: 'stream ended',
  }).events
  const retryText = retried.find(event => event.type === 'notice')
  check('live: a retry notice carries the reason PI gave', retryText !== undefined && retryText.type === 'notice' && retryText.text.includes('stream ended') && !retryText.text.includes('{{'))

  const malformed = [
    { type: 'invented_event' },
    { type: 'message_update' },
    { type: 'tool_execution_end' },
    { nothing: true },
  ]
  let errors = 0
  let emitted = 0
  for (const record of malformed) {
    try { emitted += translator.record(record).events.length } catch { errors += 1 }
  }
  check('live: unknown or truncated records are ignored, never thrown', errors === 0 && emitted === 0, `${errors} errors, ${emitted} events`)

  const aborted = createPiTranslator({ t: (key, params) => piText(key, params) })
  aborted.record({ type: 'agent_start' })
  aborted.record({ type: 'turn_start' })
  aborted.markInterrupted()
  const abortedEvents = aborted.record({ type: 'agent_settled', aborted: true }).events
  const abortedEnd = abortedEvents.find(event => event.type === 'turn.end')
  check('live: an aborted settle closes the turn as interrupted', abortedEnd !== undefined && abortedEnd.type === 'turn.end' && abortedEnd.reason.kind === 'interrupted')
}

// ── 3. stored history ───────────────────────────────────────────────────
{
  const entries = [
    { type: 'session_info', id: 'n1', parentId: null, timestamp: '2024-12-03T14:00:00.000Z', name: '重命名过' },
    { type: 'message', id: 'u1', parentId: 'n1', timestamp: '2024-12-03T14:00:01.000Z', message: { role: 'user', content: '第一句', timestamp: 1733234401000 } },
    {
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: '2024-12-03T14:00:02.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: '想一想' }, { type: 'toolCall', id: 'call_9', name: 'read', arguments: { path: 'a.ts' } }, { type: 'text', text: '答一句' }],
        usage: { input: 3, output: 4 },
        model: 'sandbox-model',
      },
    },
    { type: 'message', id: 't1', parentId: 'a1', timestamp: '2024-12-03T14:00:03.000Z', message: { role: 'toolResult', toolCallId: 'call_9', toolName: 'read', content: [{ type: 'text', text: 'body' }], isError: false } },
    { type: 'message', id: 'u2-abandoned', parentId: 'u1', timestamp: '2024-12-03T14:00:04.000Z', message: { role: 'user', content: '另一条分支' } },
  ]
  const path = activePath(entries, 't1').map(entry => entry.id)
  check('history: the active branch walks back from the leaf', path.join(',') === 'n1,u1,a1,t1', path.join(','))
  const events = historyFromEntries(entries, 't1')
  check('history: a rename replays as a title', events.some(event => event.type === 'session.title' && event.title === '重命名过'))
  check('history: the user message carries its anchor', events.some(event => event.type === 'user.message' && event.text === '第一句' && event.anchor === 'u1'))
  const assistant = events.find(event => event.type === 'assistant.message')
  check('history: thinking becomes a reasoning block', assistant !== undefined && assistant.type === 'assistant.message' && assistant.blocks.some(block => block.type === 'reasoning' && block.text === '想一想'))
  check('history: a toolCall block does not double as a text block', assistant !== undefined && assistant.type === 'assistant.message' && assistant.blocks.every(block => block.type !== 'toolCall'))
  check('history: the tool call and result pair up', events.some(event => event.type === 'tool.call' && event.callId === 'call_9' && event.argsJson === '{"path":"a.ts"}') && events.some(event => event.type === 'tool.result' && event.callId === 'call_9' && event.text === 'body'))
  check('history: the abandoned branch is not replayed', events.every(event => !(event.type === 'user.message' && event.text === '另一条分支')))
}

// ── 4. declarations ─────────────────────────────────────────────────────
{
  check('declaration: pi answers for the events it serves and declines the rest',
    piEmits('tool.call') && piEmits('user.message') && !piEmits('permission.request') && !piEmits('usage') && !piEmits('context.usage'))
  const blocks = contentBlocks([{ type: 'text', text: 'x' }, { type: 'thinking', thinking: 'y' }, { type: 'toolCall', id: 'c', name: 'n' }])
  check('content: toolCall blocks are dropped from the block view', blocks.length === 2 && blocks[0]?.type === 'text' && blocks[1]?.type === 'reasoning')
  check('content: tool calls are extracted separately', toolCallsOf([{ type: 'toolCall', id: 'c', name: 'n', arguments: { a: 1 } }])[0]?.argsJson === '{"a":1}')
}

// ── 5. storage layout ───────────────────────────────────────────────────
{
  check('storage: a bucket name follows PI encoding', sessionBucket('/home/u/work zone') === '--home-u-work zone--', sessionBucket('/home/u/work zone'))
  const flat = piStorage({ PI_CODING_AGENT_SESSION_DIR: '/tmp/sessions' }, '/tmp/project')
  check('storage: an explicitly configured directory is flat', flat.layout === 'flat' && flat.sessionsRoot === '/tmp/sessions', `${flat.layout} ${flat.sessionsRoot}`)
  const bucket = piStorage({ PI_CODING_AGENT_DIR: '/tmp/agent' }, '/tmp/project')
  check('storage: the default root uses buckets', bucket.layout === 'bucket' && bucket.sessionsRoot === '/tmp/agent/sessions', `${bucket.layout} ${bucket.sessionsRoot}`)
}

// ── 6. install surface ──────────────────────────────────────────────────
{
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
    peerDependenciesMeta?: Record<string, { optional?: boolean }>
  }
  check('install: the plugin itself declares no dependencies',
    Object.keys(manifest.dependencies ?? {}).length === 0,
    Object.keys(manifest.dependencies ?? {}).join(','))

  const byName = (a: readonly [string, string], b: readonly [string, string]): number => a[0].localeCompare(b[0])
  const declared = Object.entries(manifest.peerDependencies ?? {}).sort(byName)
  check('install: the checked peers are exactly the declared peers',
    JSON.stringify(declared) === JSON.stringify([...PEERS].sort(byName)),
    declared.map(([name]) => name).join(','))
  check('install: every peer is optional, so a profile install adds nothing',
    declared.every(([name]) => manifest.peerDependenciesMeta?.[name]?.optional === true),
    declared.filter(([name]) => manifest.peerDependenciesMeta?.[name]?.optional !== true).map(([name]) => name).join(','))
  check('install: the frontend pin follows the version the entry drives',
    manifest.peerDependencies?.['@deepseek-harness-tui/dsh-tui'] === HOST_VERSION)
  check('install: the fix-it command names every peer',
    PEERS.every(([name, range]) => installCommand().includes(`${name}@${range}`)),
    installCommand())
}

console.log(`\nselfcheck OK (${passed} checks)`)
