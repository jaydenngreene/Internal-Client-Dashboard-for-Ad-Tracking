import { db } from '../db'
import { getClientRole, type EffectiveRole } from './access'
import { fitRaise, headroom, monthlyBudgetRaise, NO_AD_BUDGET, type Headroom, type RaiseFit } from './rulebook'
import { addDays, etToday, monthStart } from './metrics/etDate'
import { makeWindow } from './metrics/windows'
import { getAccountRunRate, getAdSpend } from './metrics/spend'
import { slackCall } from './slackChannels'
import { postChange } from './changeLog'
import { dailyAfterRaise } from './dailyBudget'

// Budget-aware cards (SOP 2026-12-14, 7b). The monthly ad budget
// (clients.monthly_budget_target) sets the headroom: what can still be added
// per day this month and land on budget. Every raise, cut and shift card shows
// a headroom line; a raise that doesn't fit offers Shift / Raise the monthly
// budget and do it / Dismiss; a cut says how much it frees and where that
// money could go. Only account leads and up raise the monthly budget.
// The math is rulebook/budget.ts (headroom, fitRaise, monthlyBudgetRaise).

const usd0 = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`
const usd2 = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export async function getHeadroom(clientId: string, now: Date = new Date()): Promise<Headroom> {
  const today = etToday(now)
  const [{ rows }, spentMtd, runRateDaily] = await Promise.all([
    db.query<{ monthly_budget_target: string | null }>(`SELECT monthly_budget_target FROM clients WHERE id = $1`, [clientId]),
    // Ad spend this month through ET yesterday (0 on the 1st).
    today === monthStart(today) ? Promise.resolve(0) : getAdSpend(clientId, makeWindow(monthStart(today), addDays(today, -1), now)),
    getAccountRunRate(clientId).then((r) => r.dailyTotal),
  ])
  const raw = rows[0]?.monthly_budget_target
  return headroom({ monthlyBudget: raw === null || raw === undefined ? null : Number(raw), spentMtd, runRateDaily, today })
}

/** The line on every budget card. */
export function headroomLine(h: Headroom): string {
  if (!h.known || h.headroomDaily === null || h.monthlyBudget === null) return `Ad budget: ${NO_AD_BUDGET}`
  const room = h.headroomDaily >= 0 ? `${usd2(h.headroomDaily)}/day of headroom left this month` : `over the monthly budget by ${usd2(-h.headroomDaily)}/day`
  return `Ad budget: ${room} (${usd0(h.spentMtd)} spent of ${usd0(h.monthlyBudget)}, on pace for ${usd0(h.projectedMonth)}).`
}

/** The pacing note in the morning brief. */
export function pacingNote(h: Headroom): string | null {
  if (!h.known || h.monthlyBudget === null || h.pacing === null) return null
  const base = `on pace for ${usd0(h.projectedMonth)} of the ${usd0(h.monthlyBudget)} monthly ad budget at ${usd2(h.runRateDaily)}/day`
  if (h.pacing === 'over') return `Ad budget: ${base}. Over by ${usd0(h.projectedMonth - h.monthlyBudget)}: cut or shift before raising.`
  if (h.pacing === 'under') return `Ad budget: ${base}. ${usd2(h.headroomDaily ?? 0)}/day of headroom for raises.`
  return `Ad budget: ${base}. On track.`
}

/** Monthly budget needed so a raise of `shortByDaily` fits for the rest of the month (rounded up to $10). */
export function monthlyRaiseFor(shortByDaily: number, h: Headroom): number {
  return Math.ceil((shortByDaily * h.daysLeft) / 10) * 10
}

export function fitFor(increaseDaily: number, h: Headroom): RaiseFit {
  return fitRaise(Math.round(increaseDaily * 100) / 100, h)
}

export interface FreedUse {
  id: string
  name: string
  increaseDaily: number
}

/** Pure: "Frees $X/day. It could fund: A (+$Y/day), B (+$Z/day)." */
export function freedLine(freedDaily: number, uses: FreedUse[]): string {
  const base = `Frees ${usd2(freedDaily)}/day.`
  const fits = uses.filter((u) => u.increaseDaily > 0).slice(0, 2)
  if (!fits.length) return base
  return `${base} It could fund: ${fits.map((u) => `${u.name} (+${usd2(u.increaseDaily)}/day)`).join(', ')}.`
}

/** Open raise suggestions for this client: what freed money could go to. */
export async function pendingRaises(clientId: string): Promise<FreedUse[]> {
  const { rows } = await db.query<{ id: string; name: string | null; daily: string | null; step: string | null }>(
    `SELECT id, COALESCE(to_campaign_name, to_campaign_id) AS name, current_daily_budget AS daily, step_percent AS step
     FROM budget_reallocation_suggestions
     WHERE client_id = $1 AND status = 'pending' AND kind = 'increase' AND platform = 'facebook_ads'
     ORDER BY created_at DESC LIMIT 5`,
    [clientId]
  )
  return rows
    .filter((r) => r.daily !== null)
    .map((r) => ({ id: r.id, name: r.name ?? r.id, increaseDaily: Math.round(Number(r.daily) * Number(r.step ?? 0.2) * 100) / 100 }))
}

// ---------- who may raise the monthly budget ----------

/** The Kado role of a Slack user on this client, matched by email. Null = no Kado login. */
export async function slackUserRole(clientId: string, slackUserId: string): Promise<EffectiveRole | null> {
  if (!slackUserId) return null
  const info = await slackCall('users.info', { user: slackUserId }, true).catch(() => null)
  const email = (info?.user?.profile?.email as string | undefined)?.trim().toLowerCase()
  if (!email) return null
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1`, [email])
  if (!rows[0]) return null
  return getClientRole(clientId, rows[0].id)
}

/** Slack mentions of this client's account leads and admins (found by email). */
export async function accountLeadMentions(clientId: string): Promise<string[]> {
  const { rows } = await db.query<{ email: string }>(
    `SELECT DISTINCT u.email FROM users u
     JOIN clients c ON c.id = $1
     WHERE u.email IS NOT NULL AND (
       u.id = c.owner_user_id
       OR EXISTS (SELECT 1 FROM client_collaborators cc WHERE cc.client_id = c.id AND cc.user_id = u.id AND cc.role IN ('account_lead', 'admin'))
       OR EXISTS (SELECT 1 FROM team_members tm WHERE tm.owner_user_id = c.owner_user_id AND tm.user_id = u.id AND tm.all_clients AND tm.role IN ('account_lead', 'admin')))`,
    [clientId]
  )
  const out: string[] = []
  for (const r of rows) {
    const u = await slackCall('users.lookupByEmail', { email: r.email }, true).catch(() => null)
    if (u?.user?.id) out.push(`<@${u.user.id}>`)
  }
  return out
}

export type MonthlyRaiseAllowed = { allowed: true; role: EffectiveRole } | { allowed: false; message: string; ping: string | null }

/** Account lead and up may raise it. Media buyers get "Ask an account lead..." and the leads get pinged. No Kado login: refused. */
export async function checkMonthlyRaise(clientId: string, slackUserId: string): Promise<MonthlyRaiseAllowed> {
  const role = await slackUserRole(clientId, slackUserId)
  if (role === null) return { allowed: false, message: "Kado couldn't match your Slack account to a Kado login, so it can't raise the monthly budget for you.", ping: null }
  const r = monthlyBudgetRaise(role)
  if (r.allowed) return { allowed: true, role }
  const leads = r.pingAccountLead ? await accountLeadMentions(clientId).catch(() => []) : []
  return {
    allowed: false,
    message: r.message ?? 'Ask an account lead to raise the monthly ad budget.',
    ping: leads.length ? `${leads.join(' ')}: <@${slackUserId}> is asking to raise the monthly ad budget for a raise that doesn't fit.` : null,
  }
}

/**
 * Raise clients.monthly_budget_target by `add` in one transaction; the
 * migration 146 trigger writes monthly_budget_changes with who and why.
 * Returns the before and after amounts.
 */
export async function raiseMonthlyBudget(clientId: string, add: number, by: { label: string; via: string }, reason: string): Promise<{ before: number | null; after: number }> {
  const conn = await db.connect()
  try {
    await conn.query('BEGIN')
    await conn.query(`SELECT set_config('kado.actor', $1, true), set_config('kado.via', $2, true), set_config('kado.reason', $3, true)`, [by.label, by.via, reason])
    const { rows: cur } = await conn.query<{ before: string | null }>(`SELECT monthly_budget_target AS before FROM clients WHERE id = $1 FOR UPDATE`, [clientId])
    if (!cur[0]) throw new Error('Client not found')
    const { rows } = await conn.query<{ after: string }>(
      `UPDATE clients SET monthly_budget_target = COALESCE(monthly_budget_target, 0) + $2,
              daily_budget_target = CASE WHEN daily_budget_target IS NULL THEN NULL ELSE ROUND(daily_budget_target + $3::numeric, 2) END
        WHERE id = $1 RETURNING monthly_budget_target AS after`,
      [clientId, add, dailyAfterRaise(0, add, etToday())]
    )
    await conn.query('COMMIT')
    const before = cur[0].before
    const out = { before: before === null ? null : Number(before), after: Number(rows[0]?.after ?? add) }
    await postChange({ clientId, action: 'monthly_budget', level: 'account', before: out.before, after: out.after, by: { label: by.label, via: by.via === 'slack' ? 'slack' : 'dashboard' }, note: reason })
    return out
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    conn.release()
  }
}

export interface MonthlyBudgetChange {
  id: string
  before: number | null
  after: number | null
  changedBy: string | null
  via: string | null
  reason: string | null
  createdAt: string
}

/** The Settings history panel. */
export async function monthlyBudgetHistory(clientId: string, limit = 20): Promise<MonthlyBudgetChange[]> {
  const { rows } = await db.query<{ id: string; before_amount: string | null; after_amount: string | null; changed_by: string | null; via: string | null; reason: string | null; created_at: Date }>(
    `SELECT id, before_amount, after_amount, changed_by, via, reason, created_at FROM monthly_budget_changes WHERE client_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [clientId, limit]
  )
  const n = (v: string | null) => (v === null ? null : Number(v))
  return rows.map((r) => ({ id: r.id, before: n(r.before_amount), after: n(r.after_amount), changedBy: r.changed_by, via: r.via, reason: r.reason, createdAt: new Date(r.created_at).toISOString() }))
}
