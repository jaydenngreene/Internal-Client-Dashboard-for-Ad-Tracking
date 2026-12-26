import type { AgentKey } from './roster'
import { AGENTS } from './roster'
import type { SlackMessage } from './slack'

// Pure text helpers for the AI team.

/** House style for anything an agent posts: no em or en dashes, Slack bold, no stray secrets. */
export function cleanReply(text: string): string {
  return text
    .replace(/\s+[\u2014\u2013]\s+/g, ', ')
    .replace(/[\u2014\u2013]/g, '-')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\bxox[abposr]-[A-Za-z0-9-]+/g, '[REDACTED]')
    .replace(/\bpk_[A-Za-z0-9]{20,}/g, '[REDACTED]')
    .replace(/\bsk-ant-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/https:\/\/hooks\.slack\.com\/\S+/g, '[REDACTED]')
    .trim()
}

const SLACK_MAX = 3900

/** Slack caps a message; long replies are split on paragraph breaks. */
export function splitForSlack(text: string, max = SLACK_MAX): string[] {
  if (text.length <= max) return [text]
  const out: string[] = []
  let cur = ''
  for (const para of text.split(/\n\n/)) {
    const piece = cur ? `${cur}\n\n${para}` : para
    if (piece.length <= max) {
      cur = piece
      continue
    }
    if (cur) out.push(cur)
    if (para.length <= max) cur = para
    else {
      for (let i = 0; i < para.length; i += max) out.push(para.slice(i, i + max))
      cur = ''
    }
  }
  if (cur) out.push(cur)
  return out
}

export interface Speaker {
  /** Display name shown to the model. */
  name: string
  kind: 'self' | 'agent' | 'human' | 'boss' | 'other'
}

/** Replace <@U123> mentions with @Name so the model reads names, not ids. */
export function readableMentions(text: string, names: Map<string, string>): string {
  return text.replace(/<@([A-Z0-9]+)>/g, (_m, id: string) => `@${names.get(id) ?? id}`)
}

/**
 * The thread as one transcript for the model. The agent's own past messages
 * are labeled as its own, so it keeps its voice; everyone else is quoted.
 */
export function threadTranscript(thread: SlackMessage[], speakers: Map<string, Speaker>, names: Map<string, string>): string {
  return thread
    .filter((m) => m.text && m.text.trim())
    .map((m) => {
      const s = (m.user && speakers.get(m.user)) || { name: m.user ?? 'unknown', kind: 'other' as const }
      const label = s.kind === 'self' ? `${s.name} (you)` : s.kind === 'boss' ? `${s.name} (Jayden, the owner: final say)` : s.name
      return `[${label}]: ${readableMentions(m.text ?? '', names)}`
    })
    .join('\n\n')
}

/** Turn "@Ava" or "@Marcus" in an agent's reply into a real Slack mention. */
export function linkAgentMentions(text: string, agentIds: Map<AgentKey, string>): string {
  let out = text
  for (const [key, id] of agentIds) {
    const name = AGENTS[key].name
    out = out.replace(new RegExp(`(^|[^<\\w])@${name}\\b`, 'g'), `$1<@${id}>`)
  }
  return out
}
