/** Declare which Agent Domain events the PI backend emits. */
import type { AgentEventType } from '../../../agent/events.js'

/**
 * The PI backend's decision for every Agent Domain event type (checked by
 * `verify:agent-domain`): a new `AgentEvent` variant fails `tsc` here until
 * this backend decides whether it emits it.
 *
 * The `false` half is the list of things PI's RPC commands have no
 * counterpart for (approvals, questions, modes, subagents, tasks, MCP) plus
 * the ones this backend serves through another event (queue changes arrive as
 * `pending.changed`, not a task snapshot).
 */
export function piEmits(type: AgentEventType): boolean {
  switch (type) {
    // Served.
    case 'session.ready':
    case 'session.title':
    case 'session.status':
    case 'turn.start':
    case 'turn.end':
    case 'step.start':
    case 'step.end':
    case 'assistant.attempt.start':
    case 'assistant.delta':
    case 'assistant.attempt.end':
    case 'assistant.message':
    case 'tool.call':
    case 'tool.result':
    case 'tool.progress':
    case 'pending.changed':
    case 'notice':
    case 'compaction.start':
    case 'compaction.end':
    case 'model.changed':
    case 'effort.changed':
    // Replay only: the live channel draws its own user bubble.
    case 'user.message':
      return true
    // No native source.
    case 'session.color':
    case 'session.cwd':
    case 'session.reset':
    case 'system.prompt':
    case 'request.header':
    case 'preset.selected':
    case 'commands.changed':
    case 'permission.request':
    case 'permission.settled':
    case 'question.request':
    case 'question.settled':
    case 'mode.changed':
    case 'goal.change':
    case 'todo.write':
    case 'agent.message':
    case 'custom':
    case 'subagent.start':
    case 'subagent.progress':
    case 'subagent.end':
    case 'task.start':
    case 'task.output':
    case 'task.update':
    case 'task.end':
    case 'tasks.snapshot':
    case 'tool.output':
    case 'compaction.progress':
    case 'context.capacity':
    // Token usage rides on `assistant.message` and `turn.end`; context usage is
    // answered by the `context` capability. Neither has a record of its own.
    case 'usage':
    case 'context.usage':
    // A provider rate limit reaches the channel as a notice (the stream error
    // PI reports); the dedicated variant is DSH's own accounting row.
    case 'rate-limit':
      return false
    default: {
      const unhandled: never = type
      return unhandled
    }
  }
}
