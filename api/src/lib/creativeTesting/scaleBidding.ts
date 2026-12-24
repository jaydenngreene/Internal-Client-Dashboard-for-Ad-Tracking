import { db } from '../../db'

// SCALE campaign bid strategy (2026-12-23, Jayden). Lowest cost by default;
// cost cap per client once it has the sales volume for it. A cost cap tells
// Meta to keep the average cost per purchase near the cap: it spends less on
// bad days instead of chasing pricey buyers, so a SCALE budget can be raised
// without CPA running away. It needs volume to work, so each client's
// settings show whether it's ready (Meta's own purchases, the events Meta's
// delivery learns from).
//
// Applied when Kado makes the SCALE campaign (bid_strategy COST_CAP on the
// CBO campaign) and on every WIN_ ad set it makes in it (bid_amount = the
// cap). A live SCALE campaign is never switched by Kado: the setting is for
// the next one, or change it in Ads Manager.

export type ScaleBidStrategy = 'lowest_cost' | 'cost_cap'
export const SCALE_BID_STRATEGIES: readonly ScaleBidStrategy[] = ['lowest_cost', 'cost_cap']

/** Meta purchases a week at which cost cap is ready (about 5 a day). */
export const COST_CAP_READY_PER_WEEK = 35
/** Under this, cost cap usually chokes spend. */
export const COST_CAP_BORDERLINE_PER_WEEK = 20
/** An empty cap = target CPA plus this much, so it follows the target. */
export const AUTO_CAP_OVER_TARGET = 0.15

export type CostCapReadiness = 'ready' | 'borderline' | 'not_ready'

export function costCapReadiness(purchasesLast7: number): CostCapReadiness {
  if (purchasesLast7 >= COST_CAP_READY_PER_WEEK) return 'ready'
  if (purchasesLast7 >= COST_CAP_BORDERLINE_PER_WEEK) return 'borderline'
  return 'not_ready'
}

/** Pure: the cap in dollars, from the manual one or target CPA + 15%. null = no cap can be set. */
export function resolveCap(manualCap: number | null, targetCpa: number | null): number | null {
  if (manualCap && manualCap > 0) return Math.round(manualCap * 100) / 100
  if (targetCpa && targetCpa > 0) return Math.round(targetCpa * (1 + AUTO_CAP_OVER_TARGET) * 100) / 100
  return null
}

export type ScaleBid = { strategy: 'lowest_cost' } | { strategy: 'cost_cap'; cap: number; auto: boolean }

/** Pure: what a new SCALE campaign gets. Cost cap with no cap to use falls back to lowest cost. */
export function chooseScaleBid(strategy: ScaleBidStrategy, manualCap: number | null, targetCpa: number | null): ScaleBid {
  if (strategy !== 'cost_cap') return { strategy: 'lowest_cost' }
  const cap = resolveCap(manualCap, targetCpa)
  return cap === null ? { strategy: 'lowest_cost' } : { strategy: 'cost_cap', cap, auto: !(manualCap && manualCap > 0) }
}

async function targetCpa(clientId: string): Promise<number | null> {
  const { testTargetCpa } = await import('./funding')
  return testTargetCpa(clientId, 'COLD').catch(() => null)
}

/** The client's setting, for a new SCALE campaign. */
export async function scaleBidFor(clientId: string): Promise<ScaleBid> {
  const { rows } = await db.query<{ scale_bid_strategy: string | null; scale_cost_cap: string | null }>(
    `SELECT scale_bid_strategy, scale_cost_cap FROM creative_settings WHERE client_id = $1`,
    [clientId]
  )
  const strategy: ScaleBidStrategy = rows[0]?.scale_bid_strategy === 'cost_cap' ? 'cost_cap' : 'lowest_cost'
  if (strategy === 'lowest_cost') return { strategy }
  return chooseScaleBid(strategy, rows[0]?.scale_cost_cap ? Number(rows[0].scale_cost_cap) : null, await targetCpa(clientId))
}

/** The cap for a new WIN_ ad set: only when the live SCALE campaign was made on cost cap. */
export async function winnerAdsetCap(clientId: string): Promise<number | null> {
  const { rows } = await db.query<{ scale_cold_bid_strategy: string | null; scale_cost_cap: string | null }>(
    `SELECT scale_cold_bid_strategy, scale_cost_cap FROM creative_settings WHERE client_id = $1`,
    [clientId]
  )
  if (rows[0]?.scale_cold_bid_strategy !== 'cost_cap') return null
  const cap = resolveCap(rows[0].scale_cost_cap ? Number(rows[0].scale_cost_cap) : null, await targetCpa(clientId))
  if (cap === null) throw new Error('the SCALE campaign is on cost cap but there is no cap: set one in Creative Testing settings')
  return cap
}

export interface CostCapStatus {
  purchasesLast7: number
  readiness: CostCapReadiness
  readyAt: number
  targetCpa: number | null
  autoCap: number | null
  /** What the live SCALE campaign was made with; null = no SCALE campaign (or made before this setting). */
  liveScaleStrategy: ScaleBidStrategy | null
}

export async function costCapStatus(clientId: string): Promise<CostCapStatus> {
  const [{ rows }, { rows: sr }, cpa] = await Promise.all([
    db.query<{ n: string }>(
      `SELECT COALESCE(SUM(platform_purchases), 0) AS n FROM ad_costs
       WHERE client_id = $1 AND platform = 'facebook_ads'
         AND date >= (NOW() AT TIME ZONE 'America/New_York')::date - 7 AND date < (NOW() AT TIME ZONE 'America/New_York')::date`,
      [clientId]
    ),
    db.query<{ scale_cold_campaign_id: string | null; scale_cold_bid_strategy: string | null }>(
      `SELECT scale_cold_campaign_id, scale_cold_bid_strategy FROM creative_settings WHERE client_id = $1`,
      [clientId]
    ),
    targetCpa(clientId),
  ])
  const n = Number(rows[0]?.n ?? 0)
  const live = sr[0]?.scale_cold_campaign_id ? (sr[0].scale_cold_bid_strategy === 'cost_cap' ? 'cost_cap' : 'lowest_cost') : null
  return { purchasesLast7: n, readiness: costCapReadiness(n), readyAt: COST_CAP_READY_PER_WEEK, targetCpa: cpa, autoCap: resolveCap(null, cpa), liveScaleStrategy: live }
}
