import { db } from '../db'
import { revenueSql } from './metrics/storeRevenue'
import { computeTrueProfit, MarginConfig } from './margin'
import { addDays, todayIn } from './recommendations/performance'

// Pace engine (2026-12-08). One source for every "on pace" number: the
// Overview revenue trend card, the Data Export, pace alerts and the client
// report emails all read this, so they always agree.
//
// A range is split into the range itself plus earlier periods of the same
// length (or calendar months). Direction (change, trend) is judged on values
// PER COMPLETE DAY, so a period that includes the client's today, or a
// shorter month, never reads as a drop. Projections ("on pace for") are
// per-complete-day x period length.
//
// ROAS here is always BLENDED: store revenue (non-refunded) / total ad spend
// (ad platforms + custom costs). Never platform-reported ROAS.

export type PaceMode = 'days' | 'months'
// returningCustomers = orders from customers who had already ordered before.
// Lead and service businesses (2026-12-26): leads = form fills Kado tracked
// (leads table), metaLeads = leads Meta reports (instant forms included),
// bookedCalls = Meta-reported schedules, calls = tracked phone calls.
export const METRICS = ['revenue', 'profit', 'orders', 'newCustomers', 'returningCustomers', 'spend', 'leads', 'metaLeads', 'bookedCalls', 'calls'] as const
// Every metric that is summed per day (profit is worked out from these).
const SUMMED = ['revenue', 'orders', 'newCustomers', 'returningCustomers', 'spend', 'leads', 'metaLeads', 'bookedCalls', 'calls'] as const
type Summed = Record<(typeof SUMMED)[number], number>
const zero = (): Summed => Object.fromEntries(SUMMED.map((k) => [k, 0])) as Summed
export type PaceMetric = (typeof METRICS)[number]
type Values = Record<PaceMetric, number>

export interface PacePeriod {
  from: string
  to: string
  days: number
  completeDays: number
  partial: boolean
  totals: Values
  blendedRoas: number | null
  perDay: Values | null
  projected: Values | null // only for a partial period
  projectedBlendedRoas: number | null
  revenueGoal: number | null
}

export interface PaceGoal {
  monthly: number
  period: number
  soFar: number
  projected: number
  pctOfGoal: number
  remainingDays: number
  neededPerDay: number | null
  status: 'hit' | 'missed' | 'ahead' | 'on_track' | 'behind'
}

export interface PaceReport {
  mode: PaceMode
  today: string
  periods: PacePeriod[]
  current: PacePeriod
  previous: PacePeriod
  change: Record<PaceMetric, number | null> // per-day % vs previous period
  trend: Record<PaceMetric, number | null> // least-squares slope, % of mean per period
  goal: PaceGoal | null
  daily: PaceDay[] // every day across all periods, oldest first
}

export interface PaceDay {
  date: string
  revenue: number
  spend: number
  orders: number
  leads: number
  metaLeads: number
  bookedCalls: number
  profit: number
}

const DAYS_PER_MONTH = 365.25 / 12
const MAX_HISTORY_DAYS = 400

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1
}

export function periodsFor(length: number): number {
  const wanted = length <= 14 ? 4 : length <= 62 ? 6 : 4
  return Math.max(2, Math.min(wanted, Math.floor(MAX_HISTORY_DAYS / length)))
}

// `to` is the last day with data in range; `end` is the period's real end
// (the month end for a month in progress), which projections run to.
export function buildPeriods(from: string, to: string, mode: PaceMode): { from: string; to: string; end: string }[] {
  if (mode === 'months') {
    const [y, m] = to.split('-').map(Number)
    return Array.from({ length: 6 }, (_, i) => {
      const start = new Date(Date.UTC(y, m - 1 - (5 - i), 1))
      const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0))
      const monthEnd = end.toISOString().slice(0, 10)
      return { from: start.toISOString().slice(0, 10), to: i === 5 && to < monthEnd ? to : monthEnd, end: monthEnd }
    })
  }
  const length = daysBetween(from, to)
  const count = periodsFor(length)
  return Array.from({ length: count }, (_, i) => {
    const pTo = addDays(to, -(count - 1 - i) * length)
    return { from: addDays(pTo, -(length - 1)), to: pTo, end: pTo }
  })
}

const pct = (now: number | null | undefined, before: number | null | undefined): number | null =>
  now === null || now === undefined || before === null || before === undefined || before === 0
    ? null
    : ((now - before) / Math.abs(before)) * 100

function slopePct(ys: (number | null)[]): number | null {
  const pts = ys.map((y, x) => ({ x, y })).filter((p): p is { x: number; y: number } => p.y !== null)
  if (pts.length < 3) return null
  const mx = pts.reduce((s, p) => s + p.x, 0) / pts.length
  const my = pts.reduce((s, p) => s + p.y, 0) / pts.length
  const den = pts.reduce((s, p) => s + (p.x - mx) ** 2, 0)
  if (den === 0 || my === 0) return null
  const slope = pts.reduce((s, p) => s + (p.x - mx) * (p.y - my), 0) / den
  return (slope / Math.abs(my)) * 100
}

function profitOf(margin: MarginConfig, v: Summed): number {
  return computeTrueProfit(margin, v.revenue, v.spend, v.orders).trueProfit
}

export async function getPaceReport(clientId: string, from: string, to: string, mode: PaceMode): Promise<PaceReport> {
  const { rows: clientRows } = await db.query<
    MarginConfig & { monthly_revenue_goal: string | null }
  >(
    `SELECT monthly_revenue_goal, cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE id = $1`,
    [clientId]
  )
  const client = clientRows[0]
  if (!client) throw new Error('Client not found')
  const margin: MarginConfig = client
  const monthlyGoal = Number(client.monthly_revenue_goal) || 0
  const today = todayIn()

  const spans = buildPeriods(from, to, mode)
  const start = spans[0].from
  const end = spans[spans.length - 1].to

  const { rows } = await db.query<{
    date: string; spend: string; revenue: string; orders: string; new_customers: string; returning_customers: string
    leads: string; meta_leads: string; booked_calls: string; calls: string
  }>(
    `WITH days AS (SELECT generate_series($2::date, $3::date, '1 day')::date AS date),
     spend AS (
       SELECT date, SUM(spend) s FROM (
         SELECT date, spend FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3
         UNION ALL
         SELECT date, spend FROM custom_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3
       ) x GROUP BY date
     ),
     firsts AS (
       SELECT COALESCE(NULLIF(email, ''), phone) AS ckey, MIN(purchased_at) AS first_at
       FROM purchases WHERE client_id = $1 AND NOT refunded AND COALESCE(NULLIF(email, ''), phone) IS NOT NULL GROUP BY 1
     ),
     meta AS (
       SELECT date, SUM(COALESCE(platform_leads, 0)) ml, SUM(COALESCE(platform_schedules, 0)) bc
       FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3 GROUP BY date
     ),
     lead_days AS (
       SELECT created_at::date AS d, COUNT(*) n FROM leads WHERE client_id = $1 AND created_at::date BETWEEN $2 AND $3 GROUP BY 1
     ),
     call_days AS (
       SELECT started_at::date AS d, COUNT(*) n FROM calls WHERE client_id = $1 AND started_at::date BETWEEN $2 AND $3 GROUP BY 1
     ),
     store AS (
       SELECT p.purchased_at::date AS d, SUM(${revenueSql('p')}) rev, COUNT(*) o,
              COUNT(*) FILTER (WHERE f.first_at = p.purchased_at) nc,
              COUNT(*) FILTER (WHERE f.first_at < p.purchased_at) rc
       FROM purchases p LEFT JOIN firsts f ON f.ckey = COALESCE(NULLIF(p.email, ''), p.phone)
       WHERE p.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3 AND NOT p.refunded
       GROUP BY 1
     )
     SELECT days.date::text AS date, COALESCE(spend.s, 0) spend, COALESCE(store.rev, 0) revenue,
            COALESCE(store.o, 0) orders, COALESCE(store.nc, 0) new_customers, COALESCE(store.rc, 0) returning_customers,
            COALESCE(lead_days.n, 0) leads, COALESCE(meta.ml, 0) meta_leads, COALESCE(meta.bc, 0) booked_calls, COALESCE(call_days.n, 0) calls
     FROM days LEFT JOIN spend ON spend.date = days.date LEFT JOIN store ON store.d = days.date
       LEFT JOIN meta ON meta.date = days.date LEFT JOIN lead_days ON lead_days.d = days.date LEFT JOIN call_days ON call_days.d = days.date
     ORDER BY days.date`,
    [clientId, start, end]
  )
  const valuesOf = (r: (typeof rows)[number] | undefined): Summed => ({
    revenue: Number(r?.revenue ?? 0),
    orders: Number(r?.orders ?? 0),
    newCustomers: Number(r?.new_customers ?? 0),
    returningCustomers: Number(r?.returning_customers ?? 0),
    spend: Number(r?.spend ?? 0),
    leads: Number(r?.leads ?? 0),
    metaLeads: Number(r?.meta_leads ?? 0),
    bookedCalls: Number(r?.booked_calls ?? 0),
    calls: Number(r?.calls ?? 0),
  })
  const byDate = new Map(rows.map((r) => [r.date, r]))
  const daily: PaceDay[] = rows.map((r) => {
    const v = valuesOf(r)
    return { date: r.date, revenue: v.revenue, spend: v.spend, orders: v.orders, leads: v.leads, metaLeads: v.metaLeads, bookedCalls: v.bookedCalls, profit: profitOf(margin, v) }
  })

  const periods: PacePeriod[] = spans.map((s) => {
    const days = daysBetween(s.from, s.end)
    const all = zero()
    const complete = zero()
    let completeDays = 0
    for (let d = s.from; d <= s.to; d = addDays(d, 1)) {
      const v = valuesOf(byDate.get(d))
      for (const k of SUMMED) all[k] += v[k]
      if (d < today) {
        completeDays++
        for (const k of SUMMED) complete[k] += v[k]
      }
    }
    const partial = s.to >= today || s.to < s.end
    const totals: Values = { ...all, profit: profitOf(margin, all) }
    const perDay: Values | null =
      completeDays > 0
        ? ({
            ...Object.fromEntries(SUMMED.map((k) => [k, complete[k] / completeDays])),
            profit: profitOf(margin, complete) / completeDays,
          } as Values)
        : null
    const projected: Values | null =
      partial && perDay
        ? (Object.fromEntries(METRICS.map((k) => [k, perDay[k] * days])) as Values)
        : null
    const revenueGoal = monthlyGoal > 0 ? (mode === 'months' ? monthlyGoal : (monthlyGoal * days) / DAYS_PER_MONTH) : null
    return {
      from: s.from,
      to: s.to,
      days,
      completeDays,
      partial,
      totals,
      blendedRoas: totals.spend > 0 ? totals.revenue / totals.spend : null,
      perDay,
      projected,
      projectedBlendedRoas: projected && projected.spend > 0 ? projected.revenue / projected.spend : null,
      revenueGoal,
    }
  })

  const current = periods[periods.length - 1]
  const previous = periods[periods.length - 2]
  const change = Object.fromEntries(METRICS.map((k) => [k, pct(current.perDay?.[k], previous.perDay?.[k])])) as Record<
    PaceMetric,
    number | null
  >
  const trend = Object.fromEntries(METRICS.map((k) => [k, slopePct(periods.map((p) => p.perDay?.[k] ?? null))])) as Record<
    PaceMetric,
    number | null
  >

  let goal: PaceGoal | null = null
  if (current.revenueGoal) {
    const soFar = current.totals.revenue
    const projected = current.projected?.revenue ?? soFar
    const remainingDays = current.partial ? current.days - current.completeDays : 0
    const pctOfGoal = (projected / current.revenueGoal) * 100
    goal = {
      monthly: monthlyGoal,
      period: current.revenueGoal,
      soFar,
      projected,
      pctOfGoal,
      remainingDays,
      neededPerDay: remainingDays > 0 ? Math.max(0, current.revenueGoal - soFar) / remainingDays : null,
      status: !current.partial
        ? soFar >= current.revenueGoal
          ? 'hit'
          : 'missed'
        : pctOfGoal >= 105
          ? 'ahead'
          : pctOfGoal >= 95
            ? 'on_track'
            : 'behind',
    }
  }

  return { mode, today, periods, current, previous, change, trend, goal, daily }
}

/** Lead, call, SaaS and info product clients: judged on leads and booked calls, not orders (2026-12-26). */
export const LEAD_BUSINESS_NICHES = ['lead_gen', 'call', 'saas', 'info_product']
export function isLeadBusiness(niche: string | null | undefined): boolean {
  return LEAD_BUSINESS_NICHES.includes(niche ?? '')
}

/** Which lead count to report: Kado's own form fills when the pixel saw any, else what Meta reports (instant forms). */
export function leadKey(periods: PacePeriod[]): 'leads' | 'metaLeads' {
  const sum = (k: 'leads' | 'metaLeads') => periods.reduce((s, p) => s + p.totals[k], 0)
  return sum('leads') > 0 || sum('metaLeads') === 0 ? 'leads' : 'metaLeads'
}

// Plain-English lines shared by the export README and report emails.
export function paceSummaryLines(r: PaceReport, money: (v: number) => string): string[] {
  const c = r.current
  const sign = (v: number | null) => (v === null ? 'n/a' : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`)
  const lines: string[] = []
  const unit = r.mode === 'months' ? 'month' : `${c.days}-day period`
  if (c.partial && c.projected) {
    lines.push(
      `This ${unit} so far (${c.completeDays} of ${c.days} days complete): revenue ${money(c.totals.revenue)}, on pace for ${money(c.projected.revenue)}; profit on pace for ${money(c.projected.profit)}; ${Math.round(c.projected.orders)} orders, ${Math.round(c.projected.newCustomers)} new and ${Math.round(c.projected.returningCustomers)} returning customers projected; blended ROAS on pace for ${c.projectedBlendedRoas !== null ? c.projectedBlendedRoas.toFixed(2) + 'x' : 'n/a'}.`
    )
  } else {
    lines.push(
      `This ${unit}: revenue ${money(c.totals.revenue)}, profit ${money(c.totals.profit)}, ${c.totals.orders} orders, ${c.totals.newCustomers} new and ${c.totals.returningCustomers} returning customers, blended ROAS ${c.blendedRoas !== null ? c.blendedRoas.toFixed(2) + 'x' : 'n/a'}.`
    )
  }
  lines.push(
    `Per day vs the previous ${unit}: revenue ${sign(r.change.revenue)}, profit ${sign(r.change.profit)}, orders ${sign(r.change.orders)}, new customers ${sign(r.change.newCustomers)}, returning customers ${sign(r.change.returningCustomers)}, ad spend ${sign(r.change.spend)}.`
  )
  lines.push(
    `Trend across the last ${r.periods.length} ${r.mode === 'months' ? 'months' : 'periods'} (change per period): revenue ${sign(r.trend.revenue)}, profit ${sign(r.trend.profit)}, orders ${sign(r.trend.orders)}, new customers ${sign(r.trend.newCustomers)}.`
  )
  if (r.goal) {
    const g = r.goal
    lines.push(
      g.status === 'hit' || g.status === 'missed'
        ? `Revenue goal for this ${unit}: ${money(g.period)} (${money(g.monthly)}/month). ${g.status === 'hit' ? 'Hit' : 'Missed'}: ${money(g.soFar)} (${((g.soFar / g.period) * 100).toFixed(0)}%).`
        : `Revenue goal for this ${unit}: ${money(g.period)} (${money(g.monthly)}/month). On pace for ${g.pctOfGoal.toFixed(0)}% of goal${g.neededPerDay !== null ? `; needs ${money(g.neededPerDay)}/day for the remaining ${g.remainingDays} day${g.remainingDays === 1 ? '' : 's'}` : ''}.`
    )
  }
  return lines
}
