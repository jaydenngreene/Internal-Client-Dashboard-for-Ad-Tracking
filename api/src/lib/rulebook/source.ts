import { RULE_DEFAULTS, type RuleSettings } from './defaults'

// Which numbers decide (spec 2026-12-14): Kado tracked numbers (last paid
// click within 7 days, no blend factor). Meta's 7-day click + 1-day view
// numbers are always shown beside them. When Kado tracks under 50% of Meta's
// purchases over 7 days (and Meta has at least 3, setting
// trackingCheckMinMetaPurchases), tracking is treated as broken: a warning is posted
// and Meta's numbers decide until Kado is back at 50% or more.

export type DecisionSource = 'kado' | 'meta'

export const SOURCE_LABEL: Record<DecisionSource, string> = {
  kado: 'Kado tracked (last paid click, 7 days)',
  meta: 'Meta (7-day click + 1-day view)',
}

export const SOURCE_SHORT: Record<DecisionSource, string> = { kado: 'Kado', meta: 'Meta' }

export const otherSource = (s: DecisionSource): DecisionSource => (s === 'kado' ? 'meta' : 'kado')

export interface SourceCounts {
  kadoPurchases: number
  metaPurchases: number
  /** False when Meta's window isn't 7dc+1dv: its count can't be compared. */
  metaWindowKnown?: boolean
}

export interface SourceChoice {
  source: DecisionSource
  trackingOk: boolean
  /** Kado purchases / Meta purchases over the check window, null when Meta has none. */
  ratio: number | null
  reason: string
}

/** Pure: pick the decision source from the tracking check's 7-day counts. */
export function chooseSource(
  c: SourceCounts,
  s: Pick<RuleSettings, 'trackingMinShare' | 'trackingCheckDays'> & Partial<Pick<RuleSettings, 'trackingCheckMinMetaPurchases'>>
): SourceChoice {
  const days = s.trackingCheckDays
  if (c.metaWindowKnown === false) {
    return { source: 'kado', trackingOk: true, ratio: null, reason: `Meta's attribution window isn't 7-day click + 1-day view, so the tracking check is skipped.` }
  }
  if (c.metaPurchases <= 0) {
    return { source: 'kado', trackingOk: true, ratio: null, reason: `Meta reported no purchases in ${days} days, so there is nothing to compare.` }
  }
  const minMeta = s.trackingCheckMinMetaPurchases ?? RULE_DEFAULTS.trackingCheckMinMetaPurchases
  if (minMeta > 0 && c.metaPurchases < minMeta) {
    return {
      source: 'kado',
      trackingOk: true,
      ratio: c.kadoPurchases / c.metaPurchases,
      reason: `Meta reported ${c.metaPurchases} purchases in ${days} days, under the ${minMeta} the tracking check needs.`,
    }
  }
  const ratio = c.kadoPurchases / c.metaPurchases
  const pct = Math.round(ratio * 100)
  if (ratio < s.trackingMinShare) {
    return {
      source: 'meta',
      trackingOk: false,
      ratio,
      reason: `Kado tracked ${c.kadoPurchases} of Meta's ${c.metaPurchases} purchases in ${days} days (${pct}%, under ${Math.round(s.trackingMinShare * 100)}%). Using Meta numbers until tracking recovers.`,
    }
  }
  return { source: 'kado', trackingOk: true, ratio, reason: `Kado tracked ${c.kadoPurchases} of Meta's ${c.metaPurchases} purchases in ${days} days (${pct}%).` }
}

/** The warning posts once per state change: true when the source flipped (or there was no earlier state and tracking is broken). */
export function sourceChanged(prev: DecisionSource | null | undefined, next: DecisionSource): boolean {
  if (prev === null || prev === undefined) return next === 'meta'
  return prev !== next
}

export interface SourcedStats {
  spend: number
  kadoPurchases: number
  kadoRevenue: number
  metaPurchases: number
  metaRevenue: number
}

export interface DecisionNumbers {
  spend: number
  purchases: number
  revenue: number
  /** null with no purchases. */
  cpa: number | null
  /** null with no spend. */
  roas: number | null
}

/** The numbers one source gives for a window. Purchases are whole numbers. */
export function numbersFor(w: SourcedStats, source: DecisionSource): DecisionNumbers {
  const purchases = Math.round(source === 'kado' ? w.kadoPurchases : w.metaPurchases)
  const revenue = source === 'kado' ? w.kadoRevenue : w.metaRevenue
  return {
    spend: w.spend,
    purchases,
    revenue,
    cpa: purchases > 0 ? w.spend / purchases : null,
    roas: w.spend > 0 ? revenue / w.spend : null,
  }
}
