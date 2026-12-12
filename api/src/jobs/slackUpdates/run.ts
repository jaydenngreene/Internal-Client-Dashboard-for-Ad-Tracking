import { db } from '../../db'
import { sendAlert } from '../../lib/alerts'
import { SLACK_COLORS } from '../../lib/slackPost'
import { getPaceReport } from '../../lib/pace'
import { deliverClientMessage, getSlackConfig, sendWeeklyUpdate } from '../../lib/slackUpdates'
import { addDays, getDaysLiveMaps, getWindowPerformance, revenueOf, roasOf, salesOf, todayIn } from '../../lib/recommendations/performance'
import { sendPaceAlertsFor, weekStart } from '../paceAlerts/run'
import { hasSpend } from '../../lib/liveAds'
import { sendDiagnosticAlertsFor } from '../../lib/diagnosticAlerts'

// 8am (each client's own timezone) Slack runner, checked hourly (2026-12-08):
//   - Mondays: weekly update (team message + client-ready message).
//   - Every day: alerts. Goal hit, record day / record week and new winning
//     ad go to the team AND get a plain-language client version (see
//     deliverClientMessage). Spend runaway (vs the monthly ad budget) and
//     reminders for recommendations waiting 3+ days are team only. Each
//     fires once (pace_alerts dedupe).
//
// New winning ad = an ad live 21 days or less (since its first spend) that,
// over the last 14 days, has spent at least max(3x the account's cost per
// order, $50), has 5+ sales, and runs at a blended ROAS of at least 2.5x AND
// 1.25x the account's blended ROAS (whichever is higher)
// for the same 14 days. Announced once per ad.
//   - Every day: pace alerts (jobs/paceAlerts: below last month / goal,
//     profit pacing negative).

const WIN_MIN_ROAS = 2.5 // winning-ad blended ROAS floor
// Good-news team alerts get the green bar in Slack; everything else is red.
// (Their client versions are posted plain.)
const WIN_KINDS = /^(goal_hit|record_day|record_week|winning_ad:)/

const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`

function localHourAndDay(timeZone: string | null): { hour: number; weekday: string } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timeZone || 'UTC', hour: '2-digit', hour12: false, weekday: 'short' }).formatToParts(new Date())
    return { hour: Number(parts.find((p) => p.type === 'hour')?.value) % 24, weekday: parts.find((p) => p.type === 'weekday')?.value ?? '' }
  } catch {
    const d = new Date()
    return { hour: d.getUTCHours(), weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()] }
  }
}

// Insert-first dedupe: true if this key hasn't fired before.
async function claim(clientId: string, kind: string, periodStart: string, message: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO pace_alerts (client_id, kind, period_start, message) VALUES ($1, $2, $3, $4)
     ON CONFLICT (client_id, kind, period_start) DO NOTHING`,
    [clientId, kind, periodStart, message]
  )
  return (rowCount ?? 0) > 0
}

async function release(clientId: string, kind: string, periodStart: string): Promise<void> {
  await db.query(`DELETE FROM pace_alerts WHERE client_id = $1 AND kind = $2 AND period_start = $3`, [clientId, kind, periodStart])
}

export interface TeamAlert {
  kind: string
  periodStart: string
  title: string
  message: string
  clientMessage?: string // set = also client-facing
}

interface ClientRow {
  id: string
  name: string
  timezone: string | null
  monthly_revenue_goal: string | null
  monthly_budget_target: string | null
}

// Pure evaluation (no writes, no sends) so it can be dry-run.
export async function evaluateTeamAlerts(client: ClientRow, todayOverride?: string): Promise<TeamAlert[]> {
  const today = todayOverride ?? todayIn(client.timezone)
  const yesterday = addDays(today, -1)
  const monthStart = `${today.slice(0, 7)}-01`
  const alerts: TeamAlert[] = []
  const goal = Number(client.monthly_revenue_goal) || 0
  const budget = Number(client.monthly_budget_target) || 0

  // Goal hit + spend runaway (current month).
  if ((goal > 0 || budget > 0) && today !== monthStart) {
    const m = await getPaceReport(client.id, monthStart, today, 'months')
    const cur = m.current
    if (m.goal && cur.totals.revenue >= m.goal.period) {
      alerts.push({
        kind: 'goal_hit',
        periodStart: monthStart,
        title: '🎯 Monthly revenue goal hit',
        message: `${client.name} hit its ${money(m.goal.period)} revenue goal for the month: ${money(cur.totals.revenue)} with ${cur.days - cur.completeDays} days still to go.`,
        clientMessage: `🎯 *We hit this month's sales goal!* ${money(cur.totals.revenue)} in sales so far against a ${money(m.goal.period)} goal, with ${cur.days - cur.completeDays} days still to go.`,
      })
    }
    if (budget > 0 && cur.projected && cur.completeDays >= 3 && cur.projected.spend > budget * 1.1) {
      alerts.push({
        kind: 'spend_runaway',
        periodStart: weekStart(today),
        title: 'Ad spend running over budget',
        message:
          `${client.name} has spent ${money(cur.totals.spend)} this month and is on pace for ${money(cur.projected.spend)}, ` +
          `${(((cur.projected.spend - budget) / budget) * 100).toFixed(0)}% over the ${money(budget)} monthly budget ` +
          `(${money(cur.perDay?.spend ?? 0)}/day vs ${money(budget / cur.days)}/day to land on budget).`,
      })
    }
  }

  // Record day / record week (revenue, last 90 days).
  const { rows: days } = await db.query<{ date: string; revenue: string }>(
    `SELECT d::date::text AS date, COALESCE(SUM(p.revenue), 0) AS revenue
     FROM generate_series($2::date - 89, $2::date, '1 day') d
     LEFT JOIN purchases p ON p.client_id = $1 AND p.purchased_at::date = d::date AND NOT p.refunded
     GROUP BY d ORDER BY d`,
    [client.id, yesterday]
  )
  const rev = days.map((d) => Number(d.revenue))
  const activeDays = rev.filter((v) => v > 0).length
  if (activeDays >= 60) {
    const last = rev[rev.length - 1]
    const priorMax = Math.max(...rev.slice(0, -1))
    if (last > 0 && last > priorMax) {
      alerts.push({
        kind: 'record_day',
        periodStart: yesterday,
        title: '🏆 Record revenue day',
        message: `${client.name} did ${money(last)} yesterday, its best day in the last 90 days (previous best ${money(priorMax)}).`,
        clientMessage: `🏆 *Record day!* Yesterday brought in ${money(last)} in sales, the best day in the last 90 days.`,
      })
    }
    const weekly = rev.map((_, i) => (i >= 6 ? rev.slice(i - 6, i + 1).reduce((s, v) => s + v, 0) : null)).filter((v): v is number => v !== null)
    const lastWeek = weekly[weekly.length - 1]
    const priorWeekMax = Math.max(...weekly.slice(0, -7)) // windows that don't overlap the current one
    if (lastWeek > 0 && weekly.length > 7 && lastWeek > priorWeekMax) {
      alerts.push({
        kind: 'record_week',
        periodStart: weekStart(today),
        title: '🏆 Record revenue week',
        message: `${client.name} did ${money(lastWeek)} in the last 7 days, its best week in the last 90 days (previous best ${money(priorWeekMax)}).`,
        clientMessage: `🏆 *Record week!* The last 7 days brought in ${money(lastWeek)} in sales, the best week in the last 90 days.`,
      })
    }
  }

  // New winning ad: live 21 days or less, enough spend and sales, blended
  // ROAS well above the account's over the last 14 days.
  const from14 = addDays(yesterday, -13)
  const [perf, live] = await Promise.all([getWindowPerformance(client.id, from14, yesterday), getDaysLiveMaps(client.id)])
  const totalSpend = [...perf.ads.values()].reduce((s, e) => s + e.spend, 0)
  const accountRoas = totalSpend > 0 ? perf.storeRevenue / totalSpend : null
  const accountCpa = perf.storeOrders > 0 ? totalSpend / perf.storeOrders : null
  if (accountRoas && accountCpa) {
    for (const e of perf.ads.values()) {
      const daysLive = live.ads.get(e.key)
      const roas = roasOf(e)
      if (daysLive === undefined || daysLive > 21 || roas === null) continue
      if (e.spend < Math.max(3 * accountCpa, 50) || salesOf(e) < 5 || roas < Math.max(WIN_MIN_ROAS, accountRoas * 1.25)) continue
      alerts.push({
        kind: `winning_ad:${e.key}`,
        periodStart: '2000-01-01',
        title: '🚀 New winning ad',
        message:
          `${client.name}: "${e.adName ?? e.adId}" (${e.adsetName ?? e.campaignName ?? 'ad'}) is ${daysLive} days old and at ${roas.toFixed(2)}x blended ROAS ` +
          `vs ${accountRoas.toFixed(2)}x for the account (last 14 days: ${money(e.spend)} spend, ${salesOf(e).toFixed(0)} sales). Worth more budget or variations.`,
        clientMessage:
          `🚀 *A new ad is taking off.* "${e.adName ?? e.adId}" has brought in about ${money(revenueOf(e))} in sales from ${money(e.spend)} in ad spend ` +
          `($${roas.toFixed(2)} back for every $1) in its first ${daysLive} days, well ahead of the account average ($${accountRoas.toFixed(2)}). We're looking at giving it more budget.`,
      })
    }
  }

  // Recommendations waiting 3+ days.
  const { rows: stale } = await db.query<{ id: string; type: string; label: string; age: string }>(
    `SELECT id, 'pause' AS type, COALESCE(ad_name, adset_name, campaign_name) AS label, EXTRACT(DAY FROM NOW() - created_at)::int AS age
     FROM pause_candidates WHERE client_id = $1 AND status = 'pending' AND created_at < NOW() - INTERVAL '3 days'
     UNION ALL
     SELECT id, 'budget ' || COALESCE(kind, 'change'), COALESCE(to_campaign_name, from_campaign_name), EXTRACT(DAY FROM NOW() - created_at)::int
     FROM budget_reallocation_suggestions WHERE client_id = $1 AND status = 'pending' AND created_at < NOW() - INTERVAL '3 days'`,
    [client.id]
  )
  for (const r of stale) {
    alerts.push({
      kind: `rec_reminder:${r.id}`,
      periodStart: '2000-01-01',
      title: 'Recommendation waiting',
      message: `${client.name}: ${r.type} recommendation for "${r.label}" has been waiting ${r.age} days. Confirm or dismiss it on the Recommendations page.`,
    })
  }
  return alerts
}

export async function runSlackUpdates(): Promise<number> {
  const { rows: clients } = await db.query<ClientRow>(
    `SELECT c.id, c.name, c.timezone, c.monthly_revenue_goal, c.monthly_budget_target
     FROM clients c JOIN client_integrations ci ON ci.client_id = c.id AND ci.platform = 'alerts'`
  )
  let sent = 0
  for (const client of clients) {
    const { hour, weekday } = localHourAndDay(client.timezone)
    if (hour !== 8) continue
    const today = todayIn(client.timezone)
    try {
      const cfg = await getSlackConfig(client.id)

      // No ad spend last week: no weekly update (it would be zeros and empty charts).
      if (weekday === 'Mon' && cfg.teamUrl && (await hasSpend(client.id, addDays(today, -7), addDays(today, -1))) && (await claim(client.id, 'weekly_update', today, 'weekly update'))) {
        try {
          await sendWeeklyUpdate(client.id)
          sent++
        } catch (err) {
          await release(client.id, 'weekly_update', today) // retry next hour? no: 8am only; logged
          throw err
        }
      }

      sent += await sendPaceAlertsFor(client)

      // Diagnostic alerts + warm monitor (lib/diagnosticAlerts.ts): team
      // channel only, each issue once a week, one message per client.
      try {
        sent += await sendDiagnosticAlertsFor(client, claim, release)
      } catch (err) {
        console.error(`[slackUpdates] diagnostic alerts failed for ${client.id}:`, (err as Error).message)
      }

      // Reminders are batched into one message per client per day.
      const alerts = await evaluateTeamAlerts(client)
      const reminders: string[] = []
      for (const a of alerts) {
        if (!(await claim(client.id, a.kind, a.periodStart, a.message))) continue
        if (a.kind.startsWith('rec_reminder:')) reminders.push(a.message)
        else {
          await sendAlert(client.id, a.title, a.message, WIN_KINDS.test(a.kind) ? SLACK_COLORS.win : SLACK_COLORS.urgent)
          sent++
          if (a.clientMessage) {
            try {
              await deliverClientMessage(client.id, a.clientMessage)
            } catch (err) {
              console.error(`[slackUpdates] client message failed for ${client.id}:`, (err as Error).message)
            }
          }
        }
      }
      if (reminders.length > 0) {
        await sendAlert(client.id, `${reminders.length} recommendation${reminders.length === 1 ? '' : 's'} waiting`, reminders.join('\n'))
        sent++
      }
    } catch (err) {
      console.error(`[slackUpdates] client ${client.id} failed:`, (err as Error).message)
    }
  }
  return sent
}
