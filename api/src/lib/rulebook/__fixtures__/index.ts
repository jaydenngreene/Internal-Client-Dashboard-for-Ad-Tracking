// Fixture builders for rulebook tests, shaped like lib/metrics output.
import { RULE_DEFAULTS, RuleSettings } from '../defaults'
import type { DecisionSource } from '../source'
import type { RulebookTarget } from '../target'
import type { RuleContext, RuleEntity, WindowStats } from '../types'

export const TODAY = '2026-12-14'
export const NOW = new Date('2026-12-14T10:00:00-05:00')

/** Same numbers on both sources unless meta* is given. */
export function stats(o: {
  spend?: number
  purchases?: number
  revenue?: number
  metaPurchases?: number
  metaRevenue?: number
  impressions?: number
  linkClicks?: number
  addToCarts?: number
  frequency7d?: number | null
} = {}): WindowStats {
  const purchases = o.purchases ?? 0
  const revenue = o.revenue ?? 0
  return {
    spend: o.spend ?? 0,
    kadoPurchases: purchases,
    kadoRevenue: revenue,
    metaPurchases: o.metaPurchases ?? purchases,
    metaRevenue: o.metaRevenue ?? revenue,
    impressions: o.impressions ?? 0,
    linkClicks: o.linkClicks ?? 0,
    addToCarts: o.addToCarts ?? 0,
    frequency7d: o.frequency7d ?? null,
  }
}

/** spend at a given CPA and ROAS (purchases rounded). */
export function at(spend: number, cpa: number | null, roas: number): WindowStats {
  const purchases = cpa === null ? 0 : Math.round(spend / cpa)
  return stats({ spend, purchases, revenue: spend * roas })
}

export function entity(o: Omit<Partial<RuleEntity>, 'windows'> & { windows?: Partial<RuleEntity['windows']> } = {}): RuleEntity {
  const zero = stats()
  return {
    level: 'adset',
    id: 'e1',
    name: 'Prospecting_Broad',
    campaignId: 'c1',
    campaignName: 'Prospecting',
    adsetId: null,
    live: true,
    learning: false,
    warm: false,
    firstSpendDate: '2026-10-01',
    lastSignificantEdit: null,
    dailyBudget: 100,
    budgetChanges: [],
    ...o,
    windows: { settled7: zero, settled14: zero, fresh7: zero, fresh14: zero, fresh3: zero, prior7: null, ...(o.windows ?? {}) },
  }
}

export function target(o: Partial<RulebookTarget> = {}): RulebookTarget {
  return {
    cpa: 30,
    roas: 3,
    source: 'manual_roas',
    breakEvenRoas: 2,
    breakEvenKnown: true,
    holdRoas: 2,
    flooredAtBreakEven: false,
    aov: 90,
    decisionSource: 'kado',
    window: null,
    label: 'test target',
    ...o,
  }
}

export function ctx(o: { target?: Partial<RulebookTarget>; settings?: Partial<RuleSettings>; source?: DecisionSource; ecommerce?: boolean; today?: string; now?: Date } = {}): RuleContext {
  return {
    today: o.today ?? TODAY,
    now: o.now ?? NOW,
    settings: { ...RULE_DEFAULTS, ...(o.settings ?? {}) },
    target: target(o.target),
    source: o.source ?? 'kado',
    ecommerce: o.ecommerce ?? false,
  }
}

/** ISO timestamp `hours` before NOW. */
export const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3600000).toISOString()
