import { db } from '../../db'
import { sendAlert } from '../../lib/alerts'
import { getPaceReport } from '../../lib/pace'
import { addDays, todayIn } from '../../lib/recommendations/performance'

// Pace alerts (2026-12-08). Daily, for the client's current calendar month,
// once at least a week of it is complete and while 3+ days are left to act:
//   - revenue per day 15%+ below last month's (last month $1k+)
//   - on pace for under 90% of the monthly revenue goal (only if a goal is set)
//   - profit on pace to be negative for the month
// Each kind fires at most once per client per week (pace_alerts dedupe), so a
// month that stays behind gets a weekly reminder, not a daily one.

const MIN_COMPLETE_DAYS = 7
const MIN_REMAINING_DAYS = 3
const REVENUE_DROP_PCT = -15
const GOAL_PCT = 90
const MIN_PREV_MONTH_REVENUE = 1000 // ignore tiny stores where % swings are noise

function money(v: number): string {
  return `${v < 0 ? '-' : ''}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`
}

// Monday of the week containing `iso` (dedupe key).
export function weekStart(iso: string): string {
  const dow = new Date(`${iso}T00:00:00Z`).getUTCDay()
  return addDays(iso, -((dow + 6) % 7))
}

async function record(clientId: string, kind: string, periodStart: string, message: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO pace_alerts (client_id, kind, period_start, message) VALUES ($1, $2, $3, $4)
     ON CONFLICT (client_id, kind, period_start) DO NOTHING`,
    [clientId, kind, periodStart, message]
  )
  return (rowCount ?? 0) > 0
}

export interface PaceAlert {
  kind: 'revenue_vs_last_month' | 'revenue_vs_goal' | 'profit_negative'
  title: string
  message: string
}

// Pure: which alerts apply to a client right now (no writes, no sends).
export async function evaluatePaceAlerts(client: { id: string; name: string; timezone: string | null }): Promise<PaceAlert[]> {
  const today = todayIn(client.timezone)
  const monthStart = `${today.slice(0, 7)}-01`
  const r = await getPaceReport(client.id, monthStart, today, 'months')
  const cur = r.current
  const remaining = cur.days - cur.completeDays
  if (cur.completeDays < MIN_COMPLETE_DAYS || remaining < MIN_REMAINING_DAYS || !cur.perDay || !cur.projected) return []
  const left = `${remaining} day${remaining === 1 ? '' : 's'} left in the month`
  const alerts: PaceAlert[] = []

  const drop = r.change.revenue
  if (drop !== null && drop <= REVENUE_DROP_PCT && r.previous.perDay && r.previous.totals.revenue >= MIN_PREV_MONTH_REVENUE) {
    alerts.push({
      kind: 'revenue_vs_last_month',
      title: 'Revenue pacing below last month',
      message:
        `${client.name} is pacing ${Math.abs(drop).toFixed(0)}% below last month's revenue per day ` +
        `(${money(cur.perDay.revenue)}/day vs ${money(r.previous.perDay.revenue)}/day). ` +
        `On pace for ${money(cur.projected.revenue)} this month vs ${money(r.previous.totals.revenue)} last month, ${left}.`,
    })
  }

  if (r.goal && r.goal.pctOfGoal < GOAL_PCT) {
    const g = r.goal
    alerts.push({
      kind: 'revenue_vs_goal',
      title: 'Revenue pacing below goal',
      message:
        `${client.name} is on pace for ${money(g.projected)}, ${g.pctOfGoal.toFixed(0)}% of the ${money(g.period)} monthly revenue goal. ` +
        `Needs ${money(g.neededPerDay ?? 0)}/day for the remaining ${g.remainingDays} days (currently ${money(cur.perDay.revenue)}/day).`,
    })
  }

  if (cur.projected.profit < 0) {
    alerts.push({
      kind: 'profit_negative',
      title: 'Profit pacing negative',
      message:
        `${client.name}'s profit is on pace for ${money(cur.projected.profit)} this month after ad spend and margins ` +
        `(${money(cur.projected.revenue)} revenue on ${money(cur.projected.spend)} spend, blended ROAS ${cur.projectedBlendedRoas?.toFixed(2) ?? 'n/a'}x), ${left}.`,
    })
  }
  return alerts
}

export async function detectPaceAlerts(): Promise<number> {
  const { rows: clients } = await db.query<{ id: string; name: string; timezone: string | null }>(
    `SELECT c.id, c.name, c.timezone FROM clients c
     WHERE c.monthly_revenue_goal > 0
        OR EXISTS (SELECT 1 FROM purchases p WHERE p.client_id = c.id AND p.purchased_at > NOW() - INTERVAL '60 days')`
  )
  let sent = 0
  for (const client of clients) {
    try {
      const week = weekStart(todayIn(client.timezone))
      for (const a of await evaluatePaceAlerts(client)) {
        if (await record(client.id, a.kind, week, a.message)) {
          await sendAlert(client.id, a.title, a.message)
          sent++
        }
      }
    } catch (err) {
      console.error(`[paceAlerts] client ${client.id} failed:`, (err as Error).message)
    }
  }
  return sent
}
