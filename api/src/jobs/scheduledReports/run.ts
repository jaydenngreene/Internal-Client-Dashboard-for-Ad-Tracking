import { db } from '../../db'
import { getOverviewSummary } from '../../lib/overviewSummary'
import { sendScheduledReportEmail } from '../../lib/email'
import { getPaceReport, paceSummaryLines } from '../../lib/pace'
import { hasSpend } from '../../lib/liveAds'
import { todayIn } from '../../lib/recommendations/performance'
import { previousMonth, windowEndingYesterday } from '../../lib/metrics/windows'

interface ScheduledClient {
  id: string
  name: string
  currency: string
  email: string
}

// Report period vs the periods before it, plus this calendar month's pace
// (and the monthly revenue goal, if one is set). Monthly reports cover a whole
// calendar month, so they compare it with the month before instead. Never
// blocks the email.
async function paceLinesFor(client: ScheduledClient, from: string, to: string, frequency: 'weekly' | 'monthly'): Promise<string[]> {
  try {
    const fmt = (n: number) =>
      new Intl.NumberFormat('en-US', { style: 'currency', currency: client.currency || 'USD', maximumFractionDigits: 0 }).format(n)
    if (frequency === 'monthly') {
      const m = await getPaceReport(client.id, from, to, 'months')
      const lines = paceSummaryLines(m, fmt)
      return [lines[0], ...(m.goal ? [lines[lines.length - 1]] : []), ...lines.slice(1, 3)].map((l) => l.replace(/^This month/, 'Last month').replace(/for this month/, 'for last month'))
    }
    const period = await getPaceReport(client.id, from, to, 'days')
    const lines = paceSummaryLines(period, fmt).slice(1, 3) // change vs previous + trend
    const today = todayIn()
    const month = await getPaceReport(client.id, `${today.slice(0, 7)}-01`, today, 'months')
    const monthLines = paceSummaryLines(month, fmt)
    return [monthLines[0], ...(month.goal ? [monthLines[monthLines.length - 1]] : []), ...lines]
  } catch (err) {
    console.error(`[scheduledReports] pace failed for client ${client.id}:`, (err as Error).message)
    return []
  }
}


// Step 57 — sends to the owning user's email (clients has no dedicated contact-
// email column; users.email is the only structurally-typed address on the
// account, same choice password-reset/verification emails already made).
async function getScheduledClients(frequency: 'weekly' | 'monthly'): Promise<ScheduledClient[]> {
  const { rows } = await db.query<ScheduledClient>(
    `SELECT clients.id, clients.name, clients.currency, users.email
     FROM clients JOIN users ON users.id = clients.owner_user_id
     WHERE clients.report_schedule_frequency = $1 AND NOT clients.is_demo`,
    [frequency]
  )
  return rows
}

// Per-client try/catch so one bad email address or a transient DB hiccup on one
// client's summary doesn't block every other client's report that run — same
// isolation convention as jobs/adCosts/run.ts.
async function sendReportsFor(frequency: 'weekly' | 'monthly', from: string, to: string): Promise<number> {
  const clients = await getScheduledClients(frequency)
  let sent = 0
  for (const client of clients) {
    try {
      if (!(await hasSpend(client.id, from, to))) continue // not running ads: nothing to report
      const summary = await getOverviewSummary(client.id, from, to)
      await sendScheduledReportEmail(client.email, {
        clientName: client.name,
        from,
        to,
        cost: summary.cost,
        revenue: summary.revenue,
        profit: summary.trueProfit,
        roas: summary.blendedRoas,
        leads: summary.leads,
        sales: summary.sales,
        currency: client.currency,
        paceLines: await paceLinesFor(client, from, to, frequency),
      })
      sent++
    } catch (err) {
      console.error(`[scheduledReports] failed to send ${frequency} report for client ${client.id}:`, (err as Error).message)
    }
  }
  return sent
}

export async function sendWeeklyReports(): Promise<number> {
  // The 7 ET days ending ET yesterday (today is still incomplete).
  const w = windowEndingYesterday(7)
  return sendReportsFor('weekly', w.from, w.to)
}

/** The calendar month before `today` (2026-12-14, Jayden): on Mar 1 that's Feb 1 to Feb 28. */
export function lastCalendarMonth(today: Date = new Date()): { from: string; to: string } {
  const { from, to } = previousMonth(today) // ET calendar month
  return { from, to }
}

// Sent on the 1st (lib/scheduler.ts), so it covers the month that just ended.
export async function sendMonthlyReports(): Promise<number> {
  const { from, to } = lastCalendarMonth()
  return sendReportsFor('monthly', from, to)
}
