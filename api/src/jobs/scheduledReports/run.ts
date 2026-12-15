import { db } from '../../db'
import { sendScheduledReportEmail } from '../../lib/email'
import { getPaceReport } from '../../lib/pace'
import { getBlendedMer } from '../../lib/metrics/roas'
import { hasSpend } from '../../lib/liveAds'
import { todayIn } from '../../lib/recommendations/performance'
import { makeWindow, previousMonth, windowEndingYesterday } from '../../lib/metrics/windows'

interface ScheduledClient {
  id: string
  name: string
  currency: string
  email: string
}

// The monthly revenue goal, if one is set (2026-12-14: the profit pace lines
// are gone, the report email carries no profit). Never blocks the email.
async function goalLineFor(client: ScheduledClient, from: string, to: string, frequency: 'weekly' | 'monthly'): Promise<string | null> {
  try {
    const fmt = (n: number) =>
      new Intl.NumberFormat('en-US', { style: 'currency', currency: client.currency || 'USD', maximumFractionDigits: 0 }).format(n)
    const today = todayIn()
    const m = frequency === 'monthly' ? await getPaceReport(client.id, from, to, 'months') : await getPaceReport(client.id, `${today.slice(0, 7)}-01`, today, 'months')
    const g = m.goal
    if (!g) return null
    if (g.status === 'hit' || g.status === 'missed') return `Monthly sales goal ${fmt(g.period)}: ${g.status === 'hit' ? 'hit' : 'missed'} (${((g.soFar / g.period) * 100).toFixed(0)}%).`
    return `Monthly sales goal ${fmt(g.period)}: on pace for ${g.pctOfGoal.toFixed(0)}% of it.`
  } catch (err) {
    console.error(`[scheduledReports] goal failed for client ${client.id}:`, (err as Error).message)
    return null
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
      // The one client ROAS (lib/metrics getBlendedMer): no profit, no ROI.
      const mer = await getBlendedMer(client.id, makeWindow(from, to))
      await sendScheduledReportEmail(client.email, {
        clientName: client.name,
        from,
        to,
        adSpend: mer.adSpend,
        sales: mer.netSales,
        roas: mer.mer,
        orders: mer.orders,
        currency: client.currency,
        goalLine: await goalLineFor(client, from, to, frequency),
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
