import { db } from '../../db'
import { revenueSql } from '../../lib/metrics/storeRevenue'
import { sendAlert } from '../../lib/alerts'
import { SLACK_COLORS } from '../../lib/slackPost'
import { getPaceReport } from '../../lib/pace'
import { catchUpClientWeekly, deliverClientMessage, getSlackConfig, sendMonthlyRecap, sendWeeklyUpdate } from '../../lib/slackUpdates'
import { addDays, todayIn } from '../../lib/recommendations/performance'
import type { DraftKind } from '../../lib/clientDrafts'
import { sendPaceAlertsFor, weekStart } from '../paceAlerts/run'
import { hasSpend } from '../../lib/liveAds'
import { sendDiagnosticAlertsFor } from '../../lib/diagnosticAlerts'
import { etClock } from '../../lib/metrics/etDate'
import { getVerdicts } from '../../lib/rulebook/store'
import { factValue, verdictRuleLine, verdictSourceLine } from '../../lib/rulebook/cards'

// 8 AM ET Slack runner, one daily cron (2026-12-14; was hourly per client time zone):
//   - Mondays: weekly update (team message, and the client's own update
//     posted straight to their channel, 2026-12-21). Any day: this week's
//     client update that never reached the client is sent (catch-up).
//   - The 1st: last calendar month recap (team message + client-ready message).
//   - Every day: alerts. Goal hit, record day / record week and new winning
//     ad go to the team AND get a plain-language client draft that waits for
//     Approve & send in the team channel (deliverClientMessage, lib/clientDrafts).
//     Spend runaway (vs the monthly ad budget) is team only. Each fires once
//     (pace_alerts dedupe). 2026-12-14: the new winning ad's team copy is back
//     and posts first; its client draft has facts only (no ad name, no ROAS,
//     no budget promise).
//
// New winning ad = the rulebook's new_winner verdict (lib/rulebook, isNewWinningAd:
// a winner live 21 days or less). Announced once per ad.
//   - Every day: pace alerts (jobs/paceAlerts: below last month / goal,
//     profit pacing negative).

// Good-news team alerts get the green bar in Slack; everything else is red.
// (Their client versions are posted plain.)
const WIN_KINDS = /^(goal_hit|record_day|record_week|winning_ad:)/

const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`

const ET_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

// Insert-first dedupe: true if this key hasn't fired before.
export async function claim(clientId: string, kind: string, periodStart: string, message: string): Promise<boolean> {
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
  clientMessage?: string // set = also a client draft
}

/** Which client draft an alert makes (lib/clientDrafts). */
export function draftKindOf(kind: string): DraftKind | null {
  if (kind === 'goal_hit' || kind === 'record_day' || kind === 'record_week') return kind
  if (kind.startsWith('winning_ad:')) return 'winning_ad'
  return null
}

/**
 * The client's version of a new winning ad: facts only. No ad name, no
 * return on ad spend for one ad, no promise about budget. Whole purchases.
 */
export function winningAdClientText(daysLive: number | null, purchases: number, spend: number): string {
  const n = Math.round(purchases)
  const span = daysLive !== null && daysLive <= 14 ? `In its first ${daysLive} day${daysLive === 1 ? '' : 's'}` : 'Over the last 14 days'
  return `🚀 *A new ad is off to a strong start.* ${span} it has brought in ${n} purchase${n === 1 ? '' : 's'} from ${money(spend)} in ad spend.`
}

interface ClientRow {
  id: string
  name: string
  monthly_revenue_goal: string | null
  monthly_budget_target: string | null
}

// Pure evaluation (no writes, no sends) so it can be dry-run.
export async function evaluateTeamAlerts(client: ClientRow, todayOverride?: string): Promise<TeamAlert[]> {
  const today = todayOverride ?? todayIn()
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
    `SELECT d::date::text AS date, COALESCE(SUM(${revenueSql('p')}), 0) AS revenue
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

  // New winning ad (one rulebook, 2026-12-14): today's verdict says so (a
  // winner live 21 days or less, rule new_winner). No second definition here.
  // The team copy keeps the ad name and the rule; the client draft has facts
  // only (winningAdClientText).
  const winners = (await getVerdicts(client.id, { actions: ['winner'] })).filter((v) => v.level === 'ad' && v.newWinner)
  for (const v of winners) {
    const spend = factValue(v, 'spend14day')
    const purchases = factValue(v, 'purchases14day')
    const days = factValue(v, 'daysLive')
    alerts.push({
      kind: `winning_ad:facebook_ads::${v.entityId}`,
      periodStart: '2000-01-01',
      title: '🚀 New winning ad',
      message: `${client.name}: "${v.entityName ?? v.entityId}" (${v.campaignName ?? 'ad'}). ${verdictRuleLine(v)}\n${verdictSourceLine(v)} Worth more budget or variations.`,
      ...(spend !== null && purchases !== null ? { clientMessage: winningAdClientText(days, purchases, spend) } : {}),
    })
  }

  return alerts
}

export async function runSlackUpdates(): Promise<number> {
  const { rows: clients } = await db.query<ClientRow>(
    `SELECT c.id, c.name, c.monthly_revenue_goal, c.monthly_budget_target
     FROM clients c JOIN client_integrations ci ON ci.client_id = c.id AND ci.platform = 'alerts'`
  )
  let sent = 0
  for (const client of clients) {
    // Runs once a day at 8 AM ET (lib/scheduler.ts); claim() keeps a rerun from posting twice.
    const clock = etClock()
    const weekday = ET_WEEKDAYS[clock.weekday]
    const today = clock.date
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

      // This week's client update that never reached the client (catch-up).
      if (cfg.clientUrl) {
        try {
          if ((await catchUpClientWeekly(client.id, today)) === 'sent') sent++
        } catch (err) {
          console.error(`[slackUpdates] weekly catch-up failed for ${client.id}:`, (err as Error).message)
        }
      }

      // The 1st: last calendar month's recap, if it had ad spend.
      const monthStart = `${today.slice(0, 7)}-01`
      const lastMonthStart = `${addDays(monthStart, -1).slice(0, 7)}-01`
      if (today === monthStart && cfg.teamUrl && (await hasSpend(client.id, lastMonthStart, addDays(monthStart, -1))) && (await claim(client.id, 'monthly_recap', monthStart, 'monthly recap'))) {
        try {
          await sendMonthlyRecap(client.id)
          sent++
        } catch (err) {
          await release(client.id, 'monthly_recap', monthStart)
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

      const alerts = await evaluateTeamAlerts(client)
      for (const a of alerts) {
        if (!(await claim(client.id, a.kind, a.periodStart, a.message))) continue
        // Team copy first (2026-12-14: winning ads included again), then the
        // client draft that waits for Approve & send.
        await sendAlert(client.id, a.title, a.message, WIN_KINDS.test(a.kind) ? SLACK_COLORS.win : SLACK_COLORS.urgent)
        sent++
        const draftKind = draftKindOf(a.kind)
        if (a.clientMessage && draftKind) {
          try {
            await deliverClientMessage(client.id, draftKind, `${a.kind}:${a.periodStart}`, a.clientMessage)
          } catch (err) {
            console.error(`[slackUpdates] client message failed for ${client.id}:`, (err as Error).message)
          }
        }
      }
    } catch (err) {
      console.error(`[slackUpdates] client ${client.id} failed:`, (err as Error).message)
    }
  }
  return sent
}

/**
 * On startup (2026-12-21): sends this week's client updates that never
 * reached the client, so a deploy after Monday 8 AM still delivers them.
 * Never resends one that went out (clientDrafts claim).
 */
export async function runClientWeeklyCatchUp(): Promise<number> {
  const { rows: clients } = await db.query<{ id: string }>(
    `SELECT c.id FROM clients c JOIN client_integrations ci ON ci.client_id = c.id AND ci.platform = 'alerts'`
  )
  const today = etClock().date
  let sent = 0
  for (const c of clients) {
    try {
      if ((await catchUpClientWeekly(c.id, today)) === 'sent') sent++
    } catch (err) {
      console.error(`[slackUpdates] weekly catch-up failed for ${c.id}:`, (err as Error).message)
    }
  }
  if (sent) console.log(`[slackUpdates] weekly catch-up: sent ${sent} client update${sent === 1 ? '' : 's'}`)
  return sent
}
