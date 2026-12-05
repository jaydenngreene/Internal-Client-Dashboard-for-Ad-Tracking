import { db } from '../../db'
import { computeTrueProfit, MarginConfig } from '../margin'
import { getWindowPerformance, addDays, isoDate, EntityPerf, revenueOf, salesOf } from './performance'
import { outcomeVerdict } from './rules'

// Outcome tracking: every confirmed recommendation is measured 7 days before
// vs 7 days after confirmation, on blended profit (after margins) in the scope
// it affected:
//   pause    -> the paused ad's ad set (its spend moves to sibling ads), or its
//               campaign if it has no ad set
//   increase / decrease -> the budget-owning campaign or ad set itself
//   shift    -> both sides combined
// This is a before/after comparison, not a controlled test: the account-wide
// blended ROAS for the same two windows is stored next to it so a verdict that
// just tracks a whole-account swing (seasonality, a sale) is easy to spot.

const WINDOW_DAYS = 7

export interface OutcomeScope {
  clientId: string
  recType: 'pause' | 'budget'
  recId: string
  action: 'pause' | 'increase' | 'decrease' | 'shift'
  platform: string
  scopeLevel: 'campaign' | 'adset'
  scopeIds: string[]
}

export async function recordConfirmation(s: OutcomeScope): Promise<void> {
  if (s.scopeIds.length === 0) return
  await db.query(
    `INSERT INTO recommendation_outcomes (client_id, rec_type, rec_id, action, platform, scope_level, scope_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (rec_type, rec_id) DO NOTHING`,
    [s.clientId, s.recType, s.recId, s.action, s.platform, s.scopeLevel, s.scopeIds]
  )
}

// Pause scope: look the ad up in ad_costs (works for candidates created before
// campaign/adset ids were stored on the row).
export async function pauseScope(clientId: string, platform: string, adId: string): Promise<{ level: 'campaign' | 'adset'; ids: string[] }> {
  const { rows } = await db.query<{ adset_id: string | null; campaign_id: string | null }>(
    `SELECT adset_id, campaign_id FROM ad_costs WHERE client_id = $1 AND platform = $2 AND ad_id = $3
     ORDER BY date DESC LIMIT 1`,
    [clientId, platform, adId]
  )
  const r = rows[0]
  if (r?.adset_id) return { level: 'adset', ids: [r.adset_id] }
  if (r?.campaign_id) return { level: 'campaign', ids: [r.campaign_id] }
  return { level: 'campaign', ids: [] }
}

interface ScopeTotals {
  spend: number
  revenue: number
  profit: number
  accountRoas: number | null
}

async function scopeTotals(
  clientId: string,
  from: string,
  to: string,
  platform: string,
  level: 'campaign' | 'adset',
  ids: string[],
  margin: MarginConfig | null
): Promise<ScopeTotals> {
  const perf = await getWindowPerformance(clientId, from, to)
  const map = level === 'campaign' ? perf.campaigns : perf.adsets
  const idSet = new Set(ids)
  const inScope: EntityPerf[] = [...map.values()].filter(
    (e) => e.platform === platform && idSet.has((level === 'campaign' ? e.campaignId : e.adsetId) ?? '')
  )
  const spend = inScope.reduce((s, e) => s + e.spend, 0)
  const revenue = inScope.reduce((s, e) => s + revenueOf(e), 0)
  const sales = inScope.reduce((s, e) => s + salesOf(e), 0)
  const accountSpend = [...perf.campaigns.values()].reduce((s, e) => s + e.spend, 0)
  return {
    spend,
    revenue,
    profit: computeTrueProfit(margin, revenue, spend, Math.round(sales)).trueProfit,
    accountRoas: accountSpend > 0 ? perf.storeRevenue / accountSpend : null,
  }
}

// Daily job: evaluate every confirmed recommendation whose 7-day after-window
// has fully elapsed.
export async function evaluateRecommendationOutcomes(): Promise<number> {
  const { rows } = await db.query<{
    id: string
    client_id: string
    platform: string
    scope_level: 'campaign' | 'adset'
    scope_ids: string[]
    confirmed_at: Date
  }>(
    `SELECT id, client_id, platform, scope_level, scope_ids, confirmed_at FROM recommendation_outcomes
     WHERE evaluated_at IS NULL AND confirmed_at < NOW() - INTERVAL '${WINDOW_DAYS + 1} days'`
  )
  let evaluated = 0
  for (const o of rows) {
    try {
      const { rows: marginRows } = await db.query<MarginConfig>(
        `SELECT cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE id = $1`,
        [o.client_id]
      )
      const margin = marginRows[0] ?? null
      const day = isoDate(new Date(o.confirmed_at))
      // The confirmation day itself is excluded from both windows.
      const pre = await scopeTotals(o.client_id, addDays(day, -WINDOW_DAYS), addDays(day, -1), o.platform, o.scope_level, o.scope_ids, margin)
      const post = await scopeTotals(o.client_id, addDays(day, 1), addDays(day, WINDOW_DAYS), o.platform, o.scope_level, o.scope_ids, margin)
      await db.query(
        `UPDATE recommendation_outcomes SET
           pre_spend = $2, pre_revenue = $3, pre_profit = $4, post_spend = $5, post_revenue = $6, post_profit = $7,
           account_roas_pre = $8, account_roas_post = $9, verdict = $10, evaluated_at = NOW(), error = NULL
         WHERE id = $1`,
        [o.id, pre.spend, pre.revenue, pre.profit, post.spend, post.revenue, post.profit, pre.accountRoas, post.accountRoas, outcomeVerdict(pre.profit, post.profit, pre.spend)]
      )
      evaluated++
    } catch (err) {
      await db.query(`UPDATE recommendation_outcomes SET error = $2 WHERE id = $1`, [o.id, err instanceof Error ? err.message : String(err)])
    }
  }
  return evaluated
}

export async function getOutcomeSummary(clientId: string) {
  const { rows } = await db.query<{
    rec_type: string
    rec_id: string
    action: string
    verdict: string | null
    pre_profit: string | null
    post_profit: string | null
    pre_spend: string | null
    post_spend: string | null
    account_roas_pre: string | null
    account_roas_post: string | null
    confirmed_at: string
    evaluated_at: string | null
  }>(
    `SELECT rec_type, rec_id, action, verdict, pre_profit, post_profit, pre_spend, post_spend,
            account_roas_pre, account_roas_post, confirmed_at, evaluated_at
     FROM recommendation_outcomes WHERE client_id = $1 ORDER BY confirmed_at DESC`,
    [clientId]
  )
  const evaluated = rows.filter((r) => r.verdict !== null)
  const count = (v: string) => evaluated.filter((r) => r.verdict === v).length
  const byAction: Record<string, { evaluated: number; helped: number }> = {}
  for (const r of evaluated) {
    const a = (byAction[r.action] ??= { evaluated: 0, helped: 0 })
    a.evaluated++
    if (r.verdict === 'helped') a.helped++
  }
  const profitDelta = evaluated.reduce((s, r) => s + (parseFloat(r.post_profit ?? '0') - parseFloat(r.pre_profit ?? '0')), 0)
  return {
    confirmed: rows.length,
    awaiting: rows.length - evaluated.length,
    evaluated: evaluated.length,
    helped: count('helped'),
    hurt: count('hurt'),
    neutral: count('neutral'),
    hitRate: evaluated.length > 0 ? count('helped') / evaluated.length : null,
    profitDelta,
    byAction,
  }
}
