import type { AgentKey, TeamConfig } from './roster'
import type { SlackMessage } from './slack'

// Pure: should this agent answer this Slack message? (lib/aiTeam)
//
// - Only people on AI_TEAM_HUMANS and the other agents count. Anyone else is ignored.
// - Channels: a DM from a listed person, or a channel on AI_TEAM_CHANNELS.
// - @mention = answer. A mention of only another agent = stay quiet.
// - A person replying in a thread with no mention = the agent that spoke last there answers.
// - Agents talk to each other only by @mention, and at most MAX_AGENT_RUN agent
//   messages in a row before a person speaks again, so two agents can't loop.

export const MAX_AGENT_RUN = 6

export interface IncomingEvent {
  type: string
  channel: string
  channel_type?: string
  user?: string
  bot_id?: string
  text?: string
  ts: string
  thread_ts?: string
  subtype?: string
}

export interface DecideInput {
  self: AgentKey
  selfUserId: string
  event: IncomingEvent
  /** Slack user id -> agent, for every agent with a token. */
  agentIds: Map<string, AgentKey>
  team: TeamConfig
  /** The thread so far (oldest first), when the message is in a thread. */
  thread: SlackMessage[]
}

export interface Decision {
  respond: boolean
  reason: string
  /** The conversation this belongs to (thread root, or the message itself). */
  threadTs: string
  /** Where to post the reply: a thread ts, or undefined to post right in the chat (DMs with dmThreads off). */
  postTs?: string
  senderKind: 'human' | 'agent' | null
}

const OK_SUBTYPES = new Set([undefined, 'file_share', 'thread_broadcast'])

export function mentions(text: string | undefined, userId: string): boolean {
  return !!text && text.includes(`<@${userId}>`)
}

/** Agent messages since the last person spoke, at the end of the thread (not counting `beforeTs` and later). */
export function agentRunLength(thread: SlackMessage[], agentIds: Map<string, AgentKey>, beforeTs: string): number {
  let n = 0
  for (let i = thread.length - 1; i >= 0; i--) {
    const m = thread[i]
    if (Number(m.ts) >= Number(beforeTs)) continue
    if (m.user && agentIds.has(m.user)) n++
    else break
  }
  return n
}

/** The agent that spoke last in the thread before `beforeTs`, if any. */
export function lastAgentInThread(thread: SlackMessage[], agentIds: Map<string, AgentKey>, beforeTs: string): AgentKey | null {
  for (let i = thread.length - 1; i >= 0; i--) {
    const m = thread[i]
    if (Number(m.ts) >= Number(beforeTs)) continue
    if (m.user && agentIds.has(m.user)) return agentIds.get(m.user) ?? null
  }
  return null
}

export function decide(input: DecideInput): Decision {
  const { self, selfUserId, event, agentIds, team, thread } = input
  const threadTs = event.thread_ts ?? event.ts
  const no = (reason: string, senderKind: Decision['senderKind'] = null): Decision => ({ respond: false, reason, threadTs, postTs: threadTs, senderKind })

  if (!OK_SUBTYPES.has(event.subtype)) return no(`subtype ${event.subtype}`)
  const sender = event.user
  if (!sender) return no('no sender')
  if (sender === selfUserId) return no('own message')
  const senderKind: Decision['senderKind'] = team.humans.includes(sender) ? 'human' : agentIds.has(sender) ? 'agent' : null
  if (!senderKind) return no('sender not on the team')

  const isDm = event.channel_type === 'im'
  if (isDm) {
    if (senderKind !== 'human') return no('agents do not DM each other', senderKind)
    const inline = !team.dmThreads && !event.thread_ts
    return { respond: true, reason: 'DM', threadTs, postTs: inline ? undefined : threadTs, senderKind }
  }
  if (!team.channels.includes(event.channel)) return no('channel not on AI_TEAM_CHANNELS', senderKind)

  if (senderKind === 'agent' && agentRunLength(thread, agentIds, event.ts) + 1 >= MAX_AGENT_RUN) {
    return no('agent loop limit: waiting for a person', senderKind)
  }

  if (mentions(event.text, selfUserId)) return { respond: true, reason: 'mentioned', threadTs, postTs: threadTs, senderKind }
  const mentionsAnotherAgent = [...agentIds.keys()].some((id) => id !== selfUserId && mentions(event.text, id))
  if (mentionsAnotherAgent) return no('another agent was mentioned', senderKind)

  if (senderKind === 'human' && event.thread_ts && lastAgentInThread(thread, agentIds, event.ts) === self) {
    return { respond: true, reason: 'reply in my thread', threadTs, postTs: threadTs, senderKind }
  }
  return no('not for me', senderKind)
}
