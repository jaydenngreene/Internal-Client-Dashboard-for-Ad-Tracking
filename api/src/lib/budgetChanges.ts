import { db } from '../db'
import { postChange } from './changeLog'
import { scheduleCutFollowup } from './recFollowups'

// Who changed a budget through Kado (2026-12-11). Each team member has their
// own Kado login, and Slack clicks carry the Slack user, so a stale
// recommendation can name the person instead of "the budget changed".

export interface Actor {
  label: string
  /** ads_manager: a change Kado found in Meta that it didn't make (2026-12-14). */
  via: 'slack' | 'dashboard' | 'ads_manager'
}

const slackNames = new Map<string, string>()

/** A Slack user's display name (falls back to the id). */
export async function slackActor(slackUserId: string): Promise<Actor> {
  let name = slackNames.get(slackUserId)
  const token = process.env.KADO_SLACK_BOT_TOKEN
  if (!name && token) {
    const res = await fetch(`https://slack.com/api/users.info?user=${encodeURIComponent(slackUserId)}`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null)
    const json = (await res?.json().catch(() => null)) as { ok?: boolean; user?: { real_name?: string; profile?: { display_name?: string; real_name?: string } } } | null
    name = json?.ok ? json.user?.profile?.display_name || json.user?.profile?.real_name || json.user?.real_name || undefined : undefined
    if (name) slackNames.set(slackUserId, name)
  }
  return { label: name ?? slackUserId, via: 'slack' }
}

/** A Kado user's name (first + last, else username, else email). */
export async function kadoActor(userId: string | null | undefined): Promise<Actor> {
  if (!userId) return { label: 'Someone', via: 'dashboard' }
  const { rows } = await db.query<{ first_name: string | null; last_name: string | null; username: string | null; email: string | null }>(
    `SELECT first_name, last_name, username, email FROM users WHERE id = $1`,
    [userId]
  )
  const u = rows[0]
  const full = [u?.first_name, u?.last_name].filter(Boolean).join(' ')
  return { label: full || u?.username || u?.email || 'Someone', via: 'dashboard' }
}

/**
 * Log a budget change (Kado's own, or one found in Ads Manager), post it to the
 * change log in the team channel, and book the 3-day follow-up when it was a
 * cut (2026-12-14). Never throws: the Meta change already happened.
 */
export async function recordBudgetChange(c: {
  clientId: string; platform: string; objectId: string; beforeDaily: number | null; afterDaily: number | null; by: Actor
  objectName?: string | null; level?: 'adset' | 'campaign'; note?: string | null
  /** False = no 3-day cut follow-up (a pause to fund a new ad set is not a cut to re-check). */
  followup?: boolean
}): Promise<string | null> {
  const { rows } = await db
    .query<{ id: string }>(
      `INSERT INTO budget_changes (client_id, platform, object_id, before_daily, after_daily, changed_by, via, object_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [c.clientId, c.platform, c.objectId, c.beforeDaily, c.afterDaily, c.by.label, c.by.via, c.objectName ?? null]
    )
    .catch((err) => {
      console.warn('[budget-changes] record failed', err)
      return { rows: [] as { id: string }[] }
    })
  const id = rows[0]?.id ?? null
  await postChange({
    clientId: c.clientId, action: 'budget', level: c.level, objectId: c.objectId, objectName: c.objectName ?? null,
    before: c.beforeDaily, after: c.afterDaily, by: c.by, note: c.note ?? null,
  })
  if (c.followup !== false && c.beforeDaily !== null && c.afterDaily !== null && c.afterDaily < c.beforeDaily) {
    await scheduleCutFollowup({
      clientId: c.clientId, platform: c.platform, objectId: c.objectId, objectName: c.objectName ?? null, level: c.level ?? 'adset',
      budgetChangeId: id, beforeDaily: c.beforeDaily, afterDaily: c.afterDaily,
    }).catch((err) => console.warn('[budget-changes] cut follow-up failed', err))
  }
  return id
}

const etTime = (d: Date) =>
  d.toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET'

/**
 * Why a budget no longer matches the recommendation: "<name> changed it in
 * Kado on Dec 11, 3:05 PM ET (from Slack)", or, with no Kado change on
 * record since the recommendation, a change made outside Kado.
 */
export async function whoChangedBudget(platform: string, objectId: string, since: Date | string | null): Promise<string> {
  const { rows } = await db.query<{ changed_by: string; via: string; created_at: Date }>(
    `SELECT changed_by, via, created_at FROM budget_changes
     WHERE platform = $1 AND object_id = $2 AND ($3::timestamptz IS NULL OR created_at >= $3)
     ORDER BY created_at DESC LIMIT 1`,
    [platform, objectId, since]
  )
  const r = rows[0]
  if (!r) return 'It was changed outside Kado (in Meta Ads Manager)'
  if (r.via === 'ads_manager') return `It was changed in Meta Ads Manager (Kado saw it on ${etTime(new Date(r.created_at))})`
  return `${r.changed_by} changed it in Kado on ${etTime(new Date(r.created_at))}${r.via === 'slack' ? ' (from Slack)' : ''}`
}
