import { db } from '../../db'
import { DateWindow } from './windows'

// Spend (2026-12-14). Ad spend is what the ad platforms charged (ad_costs).
// Custom costs (sponsorships, agency-entered costs) are NOT ad spend: ROAS and
// MER divide by ad spend only. Profit subtracts both.

export async function getAdSpend(clientId: string, w: DateWindow, platform?: string): Promise<number> {
  const { rows } = await db.query<{ spend: string }>(
    `SELECT COALESCE(SUM(spend), 0) AS spend FROM ad_costs
     WHERE client_id = $1 AND date BETWEEN $2 AND $3 AND ($4::text IS NULL OR platform = $4)`,
    [clientId, w.from, w.to, platform ?? null]
  )
  return parseFloat(rows[0]?.spend ?? '0')
}

export async function getCustomCosts(clientId: string, w: DateWindow): Promise<number> {
  const { rows } = await db.query<{ spend: string }>(
    `SELECT COALESCE(SUM(spend), 0) AS spend FROM custom_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3`,
    [clientId, w.from, w.to]
  )
  return parseFloat(rows[0]?.spend ?? '0')
}

export interface RunRateObject {
  level: 'campaign' | 'adset'
  id: string
  name: string | null
  campaignId: string | null
  dailyBudget: number
}

export interface AccountRunRate {
  /** Sum of live daily budgets, in the account currency. */
  dailyTotal: number
  byObject: RunRateObject[]
  /** When Kado last read the budgets from Meta (null: never). */
  checkedAt: Date | null
}

/**
 * Live daily budgets on Meta, for headroom math. Each budget is counted once,
 * where it lives: a campaign budget (CBO) counts at the campaign and its ad
 * sets are skipped; otherwise each active ad set's own budget. Read from
 * meta_delivery_status, refreshed with every ad cost sync.
 */
export async function getAccountRunRate(clientId: string): Promise<AccountRunRate> {
  const { rows } = await db.query<{
    level: 'campaign' | 'adset'
    entity_id: string
    name: string | null
    campaign_id: string | null
    daily_budget: string | null
    budget_level: string | null
    checked_at: Date | null
  }>(
    `SELECT level, entity_id, name, campaign_id, daily_budget, budget_level, checked_at
     FROM meta_delivery_status
     WHERE client_id = $1 AND effective_status = 'ACTIVE' AND daily_budget IS NOT NULL AND daily_budget > 0`,
    [clientId]
  )
  return runRateFromRows(
    rows.map((r) => ({
      level: r.level,
      id: r.entity_id,
      name: r.name,
      campaignId: r.campaign_id,
      dailyBudget: parseFloat(r.daily_budget ?? '0'),
      budgetLevel: r.budget_level === 'campaign' ? 'campaign' : r.budget_level === 'adset' ? 'adset' : null,
      checkedAt: r.checked_at,
    }))
  )
}

export interface RunRateInput extends RunRateObject {
  budgetLevel: 'campaign' | 'adset' | null
  checkedAt: Date | null
}

/** Pure part of getAccountRunRate. */
export function runRateFromRows(rows: RunRateInput[]): AccountRunRate {
  const cboCampaigns = new Set(rows.filter((r) => r.level === 'campaign').map((r) => r.id))
  const byObject: RunRateObject[] = []
  let checkedAt: Date | null = null
  for (const r of rows) {
    if (r.level === 'adset' && (r.budgetLevel === 'campaign' || (r.campaignId && cboCampaigns.has(r.campaignId)))) continue
    if (r.level === 'campaign' && r.budgetLevel === 'adset') continue
    byObject.push({ level: r.level, id: r.id, name: r.name, campaignId: r.campaignId, dailyBudget: r.dailyBudget })
    if (r.checkedAt && (!checkedAt || r.checkedAt > checkedAt)) checkedAt = r.checkedAt
  }
  const dailyTotal = Math.round(byObject.reduce((s, o) => s + o.dailyBudget, 0) * 100) / 100
  return { dailyTotal, byObject, checkedAt }
}
