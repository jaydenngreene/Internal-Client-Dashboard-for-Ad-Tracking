// Where a line's unit cost comes from (2026-12-15, fix/costs-2, migration 163).
// Pure: no DB, no clock. The SQL in lineItems.ts (insert) and sync.ts
// (REFRESH_LINE_COSTS_SQL) follows the same order.
//
//   1. shopify            cost at sale: a Shopify cost read within
//                         SALE_WINDOW_HOURS of the order. Kept for good.
//   2. estimated_current  the variant's current Shopify cost (lines sold
//                         before a cost was entered). Refreshed daily.
//   2b. estimated_product the variant is gone (variant_id NULL or no cost for
//                         it) but the product still has current variant
//                         costs: their median. Same label as 2. Refreshed daily.
//   3. manual_title       the cost typed in Settings for the product title
//                         (lines with no Shopify product id only).
//   4. fallback_pct       the client's COGS % of the line's net price.

export type CostSource = 'shopify' | 'estimated_current' | 'estimated_product' | 'manual_title' | 'fallback_pct'

/** A Shopify cost read this close to the order counts as the cost at sale. */
export const SALE_WINDOW_HOURS = 48

/** What people read for each source. */
export const COST_SOURCE_LABEL: Record<CostSource, string> = {
  shopify: 'cost at sale',
  estimated_current: 'estimated from current cost',
  estimated_product: 'estimated from current cost',
  manual_title: 'manual cost by title',
  fallback_pct: 'COGS %',
}

export interface LineCostInputs {
  /** What the line already has saved. */
  saved?: { unitCost: number | null; source: CostSource } | null
  /** A Shopify cost read with the order now (GraphQL), if any. */
  readNow?: number | null
  /** Hours from the order to now. */
  hoursSinceSale: number
  /** The variant's current Shopify cost (variant_costs), if any. */
  currentVariantCost?: number | null
  /**
   * Median of the product's current variant costs (variant_costs), else of
   * the product's other lines with a cost at sale or a variant estimate.
   * Used when the line's variant has none.
   */
  productMedianCost?: number | null
  /**
   * variant_costs has no row for the line's variant (deleted, variant_id NULL,
   * or no read_products). Only then is the product estimate used, and a saved
   * estimate is kept instead of being wiped.
   */
  noVariantData?: boolean
  /** The line has a Shopify product id. Manual title costs are only for lines without one. */
  hasProductId: boolean
  /** The manual cost for the line's title (exact variant first, then the whole title), if any. */
  manualTitleCost?: number | null
}

const ok = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v) && v >= 0

/**
 * The line's unit cost and its source, in precedence order. A saved cost at
 * sale is never replaced; a saved estimate is not wiped when no variant data
 * is available now.
 */
export function resolveLineCost(i: LineCostInputs): { unitCost: number | null; source: CostSource } {
  if (i.saved?.source === 'shopify' && ok(i.saved.unitCost)) return { unitCost: i.saved.unitCost, source: 'shopify' }
  const atSale = i.hoursSinceSale <= SALE_WINDOW_HOURS
  if (atSale && ok(i.readNow)) return { unitCost: i.readNow, source: 'shopify' }
  if (atSale && ok(i.currentVariantCost)) return { unitCost: i.currentVariantCost, source: 'shopify' }
  if (ok(i.currentVariantCost)) return { unitCost: i.currentVariantCost, source: 'estimated_current' }
  if (ok(i.readNow)) return { unitCost: i.readNow, source: 'estimated_current' }
  if (i.saved?.source === 'estimated_current' && i.noVariantData && ok(i.saved.unitCost)) return { unitCost: i.saved.unitCost, source: 'estimated_current' }
  if (i.hasProductId && i.noVariantData && ok(i.productMedianCost)) return { unitCost: i.productMedianCost, source: 'estimated_product' }
  if (i.saved?.source === 'estimated_product' && ok(i.saved.unitCost)) return { unitCost: i.saved.unitCost, source: 'estimated_product' }
  if (!i.hasProductId && ok(i.manualTitleCost)) return { unitCost: i.manualTitleCost, source: 'manual_title' }
  return { unitCost: null, source: 'fallback_pct' }
}

/** Median, as SQL percentile_cont(0.5): the mean of the two middle values for an even count. Null when empty. */
export function medianCost(costs: Array<number | null | undefined>): number | null {
  const v = costs.filter(ok).sort((a, b) => a - b)
  if (!v.length) return null
  const m = Math.floor(v.length / 2)
  const med = v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
  return Math.round(med * 10000) / 10000
}

/** Same as the SQL kado_title_key(): lower case, whitespace runs to one space, trimmed. */
export function normalizeTitle(t: string | null | undefined): string {
  return (t ?? '').replace(/[ \t\n\r\f\v]+/g, ' ').trim().toLowerCase()
}

/** Same as the SQL kado_variant_key(): 'Default Title' counts as no variant. */
export function normalizeVariant(t: string | null | undefined): string {
  const k = normalizeTitle(t)
  return k === 'default title' ? '' : k
}

/** Pure: pick the manual cost for a line: the exact variant first, then the whole title (variant ''). */
export function matchTitleCost(
  costs: Array<{ title: string; variantTitle: string | null; unitCost: number }>,
  title: string | null | undefined,
  variantTitle: string | null | undefined
): number | null {
  const t = normalizeTitle(title)
  if (!t) return null
  const v = normalizeVariant(variantTitle)
  const same = costs.filter((c) => normalizeTitle(c.title) === t)
  const exact = same.find((c) => normalizeVariant(c.variantTitle) === v)
  if (exact) return exact.unitCost
  const whole = same.find((c) => normalizeVariant(c.variantTitle) === '')
  return whole ? whole.unitCost : null
}

/** Coverage counts: estimated_product units are counted under estimated_current (same label). */
export interface UnitsBySource {
  shopify: number
  estimated_current: number
  manual_title: number
  fallback_pct: number
}

const pct1 = (part: number, whole: number): number => Math.round((1000 * part) / whole) / 10

/**
 * Pure: "Unit costs: 40% cost at sale, 35% estimated from current cost, 5%
 * manual cost by title; 20% use the COGS %." Sources with no units are left out.
 * Null with no units. No em dashes (tested).
 */
export function costCoverageText(u: UnitsBySource): string | null {
  const total = u.shopify + u.estimated_current + u.manual_title + u.fallback_pct
  if (total <= 0) return null
  const parts = (['shopify', 'estimated_current', 'manual_title'] as const)
    .filter((s) => u[s] > 0)
    .map((s) => `${pct1(u[s], total)}% ${COST_SOURCE_LABEL[s]}`)
  const fallback = u.fallback_pct > 0 ? `${pct1(u.fallback_pct, total)}% use the COGS %` : null
  if (!parts.length) return `Unit costs: ${fallback}.`
  return `Unit costs: ${parts.join(', ')}${fallback ? `; ${fallback}` : ''}.`
}

export function coveragePcts(u: UnitsBySource): { unitsAtSalePct: number | null; unitsEstimatedPct: number | null; unitsManualPct: number | null } {
  const total = u.shopify + u.estimated_current + u.manual_title + u.fallback_pct
  if (total <= 0) return { unitsAtSalePct: null, unitsEstimatedPct: null, unitsManualPct: null }
  return { unitsAtSalePct: pct1(u.shopify, total), unitsEstimatedPct: pct1(u.estimated_current, total), unitsManualPct: pct1(u.manual_title, total) }
}
