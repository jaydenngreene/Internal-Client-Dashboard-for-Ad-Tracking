import { dailyCapUsd } from './cost'
import { IncomingEvent } from './decide'
import { AgentKey, AGENT_KEYS } from './roster'

// A deploy or crash can stop Kado mid-reply. The message was already claimed in
// ai_team_seen, so Slack's retry is ignored and nobody answers. A few minutes
// after startup (so the old container has stopped), find messages claimed just
// before this start that never got a turn logged, release each claim and handle
// the message again. Releasing is atomic, so two containers can't both answer.

export const RECOVER_DELAY_MS = 3 * 60_000
export const RECOVER_WINDOW_MS = 30 * 60_000

export interface OrphanClaim {
  agent: string
  channel: string
  ts: string
}

export interface RecoverDeps {
  orphanedClaims: (from: Date, to: Date) => Promise<OrphanClaim[]>
  releaseClaim: (agent: AgentKey, channel: string, ts: string) => Promise<boolean>
  messageAt: (agent: AgentKey, channel: string, ts: string) => Promise<{ ts: string; thread_ts?: string; user?: string; bot_id?: string; text?: string; subtype?: string } | null>
  spentTodayUsd: () => Promise<number>
  handle: (agent: AgentKey, event: IncomingEvent) => Promise<void>
}

export async function recoverInterrupted(startedAt: Date, deps: RecoverDeps, capUsd = dailyCapUsd()): Promise<number> {
  const claims = await deps.orphanedClaims(new Date(startedAt.getTime() - RECOVER_WINDOW_MS), startedAt)
  let redone = 0
  for (const c of claims) {
    if (!(AGENT_KEYS as readonly string[]).includes(c.agent)) continue
    const agent = c.agent as AgentKey
    // Over budget, the first try only posted the budget notice. Don't repeat it.
    if ((await deps.spentTodayUsd()) >= capUsd) break
    const msg = await deps.messageAt(agent, c.channel, c.ts)
    if (!msg) continue
    if (!(await deps.releaseClaim(agent, c.channel, c.ts))) continue
    const event: IncomingEvent = {
      type: 'message',
      channel: c.channel,
      channel_type: c.channel.startsWith('D') ? 'im' : 'channel',
      ts: msg.ts,
      ...(msg.thread_ts && msg.thread_ts !== msg.ts ? { thread_ts: msg.thread_ts } : {}),
      ...(msg.user ? { user: msg.user } : {}),
      ...(msg.bot_id ? { bot_id: msg.bot_id } : {}),
      ...(msg.text ? { text: msg.text } : {}),
      ...(msg.subtype ? { subtype: msg.subtype } : {}),
    }
    try {
      await deps.handle(agent, event)
      redone++
    } catch (e) {
      console.error(`[ai-team] recovering ${agent} ${c.ts} failed`, e instanceof Error ? e.message : e)
    }
  }
  return redone
}

/** Called once at startup. */
export function startAiTeamRecovery(startedAt = new Date()): void {
  setTimeout(() => {
    void (async () => {
      const [store, slack, handle] = await Promise.all([import('./store'), import('./slack'), import('./handle')])
      const n = await recoverInterrupted(startedAt, {
        orphanedClaims: store.orphanedClaims,
        releaseClaim: store.releaseClaim,
        messageAt: slack.messageAt,
        spentTodayUsd: store.spentTodayUsd,
        handle: handle.handleTeamEvent,
      })
      if (n) console.log(`[ai-team] re-answered ${n} message(s) a restart cut off`)
    })().catch((e) => console.error('[ai-team] restart recovery failed', e))
  }, RECOVER_DELAY_MS).unref()
}
