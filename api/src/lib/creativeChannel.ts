import { db } from '../db'
import { findChannelId, invite, slackCall } from './slackChannels'

// The creative strategists' channel (2026-12-16, Jayden). Giving someone the
// Creative strategist role in Kado (on any client) adds them to #gcg-creative
// in Slack. Nobody is ever removed automatically, and client channels are
// left alone: strategists are added to those by hand.

export const CREATIVE_CHANNEL = (process.env.KADO_CREATIVE_CHANNEL ?? 'gcg-creative').replace(/^#/, '')

export interface ChannelAddResult {
  added: string[]
  skipped: { email: string; reason: string }[]
  error: string | null
}

/** Invites these Kado users to the creative channel. Never throws. */
export async function addToCreativeChannel(userIds: string[]): Promise<ChannelAddResult> {
  const out: ChannelAddResult = { added: [], skipped: [], error: null }
  const ids = [...new Set(userIds)].filter(Boolean)
  if (!ids.length) return out
  try {
    const { rows } = await db.query<{ email: string }>(`SELECT LOWER(email) AS email FROM users WHERE id = ANY($1::uuid[])`, [ids])
    if (!rows.length) return out
    const channel = await findChannelId(CREATIVE_CHANNEL)
    if (!channel) {
      out.error = `Kado can't find #${CREATIVE_CHANNEL} or isn't in it. Add the Kado app to #${CREATIVE_CHANNEL} in Slack.`
      return out
    }
    const slackIds: string[] = []
    for (const { email } of rows) {
      const r = await slackCall('users.lookupByEmail', { email }, true).catch((err: Error) => ({ error: err.message }))
      const id = (r as { user?: { id?: string } }).user?.id
      if (id) {
        slackIds.push(id)
        out.added.push(email)
      } else out.skipped.push({ email, reason: 'No Slack account uses this email.' })
    }
    await invite(channel, slackIds)
  } catch (err) {
    out.error = (err as Error).message
  }
  if (out.error || out.skipped.length) console.warn('[creative-channel]', JSON.stringify({ error: out.error, skipped: out.skipped }))
  return out
}

/** Call after any role write. Only the Creative strategist role triggers it; runs after the response. */
export function afterRoleSet(userIds: string | string[], role: string, add: (ids: string[]) => Promise<unknown> = addToCreativeChannel): void {
  if (role !== 'creative_strategist') return
  const ids = Array.isArray(userIds) ? userIds : [userIds]
  setImmediate(() => {
    add(ids).catch((err) => console.warn('[creative-channel] add failed', err))
  })
}
