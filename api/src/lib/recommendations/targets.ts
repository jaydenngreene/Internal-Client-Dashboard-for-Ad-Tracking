import { db } from '../../db'

// The bar every recommendation judges against. Before this, recommendations
// only compared an entity to its own past or to other campaigns, so "1.4x
// ROAS" meant nothing: for a 70%-margin client that's profitable, for a
// 30%-margin one it loses money. One number, ROAS, resolved in priority order:
//
//   1. manual target ROAS (Settings)
//   2. manual target CPA, converted via AOV (ROAS = AOV / CPA)
//   3. break-even ROAS from the client's margin settings
//      (COGS %, payment fee %, fulfillment $/order) and trailing AOV
//   4. the account's own trailing blended ROAS (weakest: "below average")

export type TargetSource = 'manual_roas' | 'manual_cpa' | 'break_even' | 'account_average' | 'none'

export interface ClientTarget {
  targetRoas: number | null
  targetCpa: number | null // equivalent CPA at the target ROAS (AOV / targetRoas)
  source: TargetSource
  breakEvenRoas: number | null
  aov: number | null
  accountRoas: number | null
  label: string
}

interface TargetInputs {
  manualRoas: number | null
  manualCpa: number | null
  cogsPercent: number
  feePercent: number
  fulfillmentFlat: number
  aov: number | null
  accountRoas: number | null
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

export function resolveTarget(i: TargetInputs): ClientTarget {
  const be = breakEvenRoas(i.cogsPercent, i.feePercent, i.fulfillmentFlat, i.aov)
  const base = { breakEvenRoas: be, aov: i.aov, accountRoas: i.accountRoas }
  const cpaFor = (roas: number) => (i.aov && roas > 0 ? i.aov / roas : null)

  if (i.manualRoas && i.manualRoas > 0) {
    return { ...base, targetRoas: i.manualRoas, targetCpa: i.manualCpa ?? cpaFor(i.manualRoas), source: 'manual_roas', label: `your target ROAS of ${i.manualRoas.toFixed(2)}x` }
  }
  if (i.manualCpa && i.manualCpa > 0 && i.aov && i.aov > 0) {
    const roas = i.aov / i.manualCpa
    return { ...base, targetRoas: roas, targetCpa: i.manualCpa, source: 'manual_cpa', label: `your target CPA of $${i.manualCpa.toFixed(2)} (= ${roas.toFixed(2)}x ROAS at $${i.aov.toFixed(2)} AOV)` }
  }
  if (be !== null) {
    return { ...base, targetRoas: be, targetCpa: cpaFor(be), source: 'break_even', label: `break-even ROAS of ${be.toFixed(2)}x (from your margin settings)` }
  }
  if (i.accountRoas !== null && i.accountRoas > 0) {
    return { ...base, targetRoas: i.accountRoas, targetCpa: cpaFor(i.accountRoas), source: 'account_average', label: `the account's 30-day blended ROAS of ${i.accountRoas.toFixed(2)}x (no target or margins set)` }
  }
  return { ...base, targetRoas: null, targetCpa: null, source: 'none', label: 'no target (set a target ROAS or margins in Settings)' }
}

export async function getClientTarget(clientId: string): Promise<ClientTarget> {
  const [clientRes, storeRes, spendRes] = await Promise.all([
    db.query<{ target_roas: string | null; target_cpa: string | null; cogs_percent: string | null; payment_fee_percent: string | null; fulfillment_cost_flat: string | null }>(
      `SELECT target_roas, target_cpa, cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE id = $1`,
      [clientId]
    ),
    db.query<{ revenue: string; orders: string }>(
      `SELECT COALESCE(SUM(revenue), 0) AS revenue, COUNT(*) AS orders FROM purchases
       WHERE client_id = $1 AND purchased_at >= NOW() - INTERVAL '30 days' AND NOT COALESCE(refunded, false)`,
      [clientId]
    ),
    db.query<{ spend: string }>(
      `SELECT COALESCE(SUM(spend), 0) AS spend FROM ad_costs WHERE client_id = $1 AND date >= (NOW() - INTERVAL '30 days')::date`,
      [clientId]
    ),
  ])
  const c = clientRes.rows[0]
  const revenue = parseFloat(storeRes.rows[0].revenue)
  const orders = parseInt(storeRes.rows[0].orders, 10)
  const spend = parseFloat(spendRes.rows[0].spend)
  return resolveTarget({
    manualRoas: num(c?.target_roas),
    manualCpa: num(c?.target_cpa),
    cogsPercent: num(c?.cogs_percent) ?? 0,
    feePercent: num(c?.payment_fee_percent) ?? 0,
    fulfillmentFlat: num(c?.fulfillment_cost_flat) ?? 0,
    aov: orders > 0 ? revenue / orders : null,
    accountRoas: spend > 0 ? revenue / spend : null,
  })
}
