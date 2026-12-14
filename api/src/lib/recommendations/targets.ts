import { db } from '../../db'
import { revenueSql } from '../metrics/storeRevenue'

// The bar every recommendation judges against. Before this, recommendations
// only compared an entity to its own past or to other campaigns, so "1.4x
// ROAS" meant nothing on its own. One number, ROAS, resolved in this order:
//
//   1. manual target ROAS (Settings)
//   2. manual target CPA, converted via AOV (ROAS = AOV / CPA)
//   3. HISTORICAL (default, user decision 2026-12-04): the brand's own blended
//      ROAS over the trailing 30 or 60 days, whichever is BETTER, so the goal
//      is "hold what we've already proven, or improve on it". Per-item margins
//      differ across every client's catalog, so past real numbers are a more
//      honest bar than a guessed margin. Floored at break-even ROAS when
//      margins are configured (never target a loss). Because the windows
//      trail, the bar ratchets up on its own as performance improves.
//   4. break-even ROAS from margins alone (no ad history yet)
//
// Alongside the target: a revenue baseline (monthly revenue in the chosen
// window) and the current pace. The goal is to keep revenue at or above what
// the brand already did while staying efficient, so budget cuts are held back
// while revenue is pacing below baseline unless the entity is below break-even.

export type TargetSource = 'manual_roas' | 'manual_cpa' | 'historical' | 'break_even' | 'none'

export interface ClientTarget {
  targetRoas: number | null
  targetCpa: number | null // equivalent CPA at the target ROAS (AOV / targetRoas)
  source: TargetSource
  breakEvenRoas: number | null
  aov: number | null
  // Historical baseline (null without enough history).
  baselineWindowDays: 30 | 60 | null
  baselineRoas: number | null
  baselineMonthlyRevenue: number | null
  // Last 14 days of revenue scaled to 30 days, vs the baseline.
  revenuePace30d: number | null
  label: string
}

export interface HistoryWindow {
  days: 30 | 60
  revenue: number
  spend: number
}

interface TargetInputs {
  manualRoas: number | null
  manualCpa: number | null
  cogsPercent: number
  feePercent: number
  fulfillmentFlat: number
  aov: number | null
  history: HistoryWindow[] // only windows the client actually has full spend data for
  revenueLast14: number | null
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = parseFloat(String(v))
  return Number.isFinite(n) ? n : null
}

// Break-even ROAS: revenue R must cover COGS, fees and fulfillment plus ad
// spend S. Profit = R(1 - cogs - fee) - (fulfillment/AOV)R - S = 0
//   => R/S = 1 / (1 - cogs - fee - fulfillment/AOV)
// Null when no margin is configured or the margin is (near) zero/negative,
// which would make every ad look like a loser.
export function breakEvenRoas(cogsPercent: number, feePercent: number, fulfillmentFlat: number, aov: number | null): number | null {
  if (cogsPercent <= 0 && feePercent <= 0 && fulfillmentFlat <= 0) return null
  const fulfillmentShare = fulfillmentFlat > 0 && aov && aov > 0 ? fulfillmentFlat / aov : 0
  const margin = 1 - cogsPercent / 100 - feePercent / 100 - fulfillmentShare
  if (margin <= 0.05) return null
  return 1 / margin
}

// Better (higher blended ROAS) of the available trailing windows.
export function pickBaseline(history: HistoryWindow[]): { days: 30 | 60; roas: number; monthlyRevenue: number } | null {
  let best: { days: 30 | 60; roas: number; monthlyRevenue: number } | null = null
  for (const w of history) {
    if (w.spend <= 0 || w.revenue <= 0) continue
    const roas = w.revenue / w.spend
    if (!best || roas > best.roas) best = { days: w.days, roas, monthlyRevenue: (w.revenue / w.days) * 30 }
  }
  return best
}

export function resolveTarget(i: TargetInputs): ClientTarget {
  const be = breakEvenRoas(i.cogsPercent, i.feePercent, i.fulfillmentFlat, i.aov)
  const baseline = pickBaseline(i.history)
  const base = {
    breakEvenRoas: be,
    aov: i.aov,
    baselineWindowDays: baseline?.days ?? null,
    baselineRoas: baseline?.roas ?? null,
    baselineMonthlyRevenue: baseline?.monthlyRevenue ?? null,
    revenuePace30d: i.revenueLast14 !== null ? (i.revenueLast14 / 14) * 30 : null,
  }
  const cpaFor = (roas: number) => (i.aov && roas > 0 ? i.aov / roas : null)

  if (i.manualRoas && i.manualRoas > 0) {
    return { ...base, targetRoas: i.manualRoas, targetCpa: i.manualCpa ?? cpaFor(i.manualRoas), source: 'manual_roas', label: `your target ROAS of ${i.manualRoas.toFixed(2)}x` }
  }
  if (i.manualCpa && i.manualCpa > 0 && i.aov && i.aov > 0) {
    const roas = i.aov / i.manualCpa
    return { ...base, targetRoas: roas, targetCpa: i.manualCpa, source: 'manual_cpa', label: `your target CPA of $${i.manualCpa.toFixed(2)} (= ${roas.toFixed(2)}x ROAS at $${i.aov.toFixed(2)} AOV)` }
  }
  if (baseline) {
    if (be !== null && be > baseline.roas) {
      return { ...base, targetRoas: be, targetCpa: cpaFor(be), source: 'break_even', label: `break-even ROAS of ${be.toFixed(2)}x (recent ${baseline.roas.toFixed(2)}x is below break-even)` }
    }
    return {
      ...base,
      targetRoas: baseline.roas,
      targetCpa: cpaFor(baseline.roas),
      source: 'historical',
      label: `the brand's best recent blended ROAS, ${baseline.roas.toFixed(2)}x (last ${baseline.days} days)`,
    }
  }
  if (be !== null) {
    return { ...base, targetRoas: be, targetCpa: cpaFor(be), source: 'break_even', label: `break-even ROAS of ${be.toFixed(2)}x (from your margin settings)` }
  }
  return { ...base, targetRoas: null, targetCpa: null, source: 'none', label: 'no target yet (not enough sales history; set a target ROAS in Settings)' }
}

// True when revenue is pacing below the historical baseline, so budget cuts
// should be held back unless the entity is losing money outright.
export function revenueBelowBaseline(t: ClientTarget): boolean {
  return t.baselineMonthlyRevenue !== null && t.revenuePace30d !== null && t.revenuePace30d < t.baselineMonthlyRevenue
}

export async function getClientTarget(clientId: string): Promise<ClientTarget> {
  const [clientRes, storeRes, spendRes, firstRes] = await Promise.all([
    db.query<{ target_roas: string | null; target_cpa: string | null; cogs_percent: string | null; payment_fee_percent: string | null; fulfillment_cost_flat: string | null }>(
      `SELECT target_roas, target_cpa, cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE id = $1`,
      [clientId]
    ),
    // Trailing windows end yesterday (today is partial).
    db.query<{ rev30: string; orders30: string; rev60: string; rev14: string }>(
      `SELECT
         COALESCE(SUM(${revenueSql()}) FILTER (WHERE purchased_at::date >= CURRENT_DATE - 30), 0) AS rev30,
         COUNT(*) FILTER (WHERE purchased_at::date >= CURRENT_DATE - 30) AS orders30,
         COALESCE(SUM(${revenueSql()}), 0) AS rev60,
         COALESCE(SUM(${revenueSql()}) FILTER (WHERE purchased_at::date >= CURRENT_DATE - 14), 0) AS rev14
       FROM purchases
       WHERE client_id = $1 AND purchased_at::date >= CURRENT_DATE - 60 AND purchased_at::date < CURRENT_DATE
         AND NOT COALESCE(refunded, false)`,
      [clientId]
    ),
    db.query<{ spend30: string; spend60: string }>(
      `SELECT COALESCE(SUM(spend) FILTER (WHERE date >= CURRENT_DATE - 30), 0) AS spend30, COALESCE(SUM(spend), 0) AS spend60
       FROM ad_costs WHERE client_id = $1 AND date >= CURRENT_DATE - 60 AND date < CURRENT_DATE`,
      [clientId]
    ),
    db.query<{ first: string | null }>(`SELECT MIN(date)::text AS first FROM ad_costs WHERE client_id = $1 AND spend > 0`, [clientId]),
  ])
  const c = clientRes.rows[0]
  const st = storeRes.rows[0]
  const sp = spendRes.rows[0]
  const rev30 = parseFloat(st.rev30)
  const orders30 = parseInt(st.orders30, 10)
  const firstSpend = firstRes.rows[0]?.first ? new Date(`${firstRes.rows[0].first}T00:00:00Z`) : null
  const daysOfHistory = firstSpend ? Math.floor((Date.now() - firstSpend.getTime()) / 86400000) : 0
  // A window only counts once the client has spent across (nearly) all of it,
  // so a brand-new account's "60-day" number isn't really a 20-day one.
  const history: HistoryWindow[] = []
  if (daysOfHistory >= 28) history.push({ days: 30, revenue: rev30, spend: parseFloat(sp.spend30) })
  if (daysOfHistory >= 58) history.push({ days: 60, revenue: parseFloat(st.rev60), spend: parseFloat(sp.spend60) })

  return resolveTarget({
    manualRoas: num(c?.target_roas),
    manualCpa: num(c?.target_cpa),
    cogsPercent: num(c?.cogs_percent) ?? 0,
    feePercent: num(c?.payment_fee_percent) ?? 0,
    fulfillmentFlat: num(c?.fulfillment_cost_flat) ?? 0,
    aov: orders30 > 0 ? rev30 / orders30 : null,
    history,
    revenueLast14: daysOfHistory >= 14 ? parseFloat(st.rev14) : null,
  })
}
