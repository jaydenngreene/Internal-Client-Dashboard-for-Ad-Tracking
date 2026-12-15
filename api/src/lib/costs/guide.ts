import { breakEvenIncludingAgencyFee, describeAgencyFee, NO_AGENCY_FEE, retainerForRange, revShareForOrder, type AgencyFeeSettings } from './agencyFee'
import { MIN_MARGIN, summarizeOrders, type BreakEvenSource, type CostSettings, type OrderCostRow } from './math'

// Settings guide next to the target (2026-12-14, fix/costs):
//   "Break-even: X. Break-even including agency fee: Y."
// X is the break-even every rule uses (lib/rulebook/target.ts). Y is a guide
// only: rev share added as a per-order cost, the retainer for the last 30
// settled days spread over that window's orders. Y is never used by any rule.

export const AGENCY_FEE_NOTE = 'The agency fee is not used in any rule or ad decision. It only lowers internal profit numbers (team only, never shown to the client).'
export const INTERNAL_BRAND_NOTE = 'Internal brand (our own company): no agency fee, and left out of agency fee and GCG revenue reports.'

export interface BreakEvenGuide {
  breakEven: number | null
  breakEvenSource: BreakEvenSource
  breakEvenIncludingAgencyFee: number | null
  agencyFee: string
  orders: number
  unitsCostedPct: number | null
  /** % of units whose cost is "estimated from current cost" (no cost at sale). */
  unitsEstimatedPct: number | null
  unitsManualPct: number | null
  internalBrand: boolean
  text: string
  note: string
}

const fmt = (v: number | null) => (v === null ? 'unknown' : `${v.toFixed(2)}x`)

export function guideText(x: number | null, y: number | null, internalBrand = false): string {
  if (internalBrand) return `Break-even: ${fmt(x)}. Internal brand: no agency fee.`
  return `Break-even: ${fmt(x)}. Break-even including agency fee: ${fmt(y)}.`
}

/** Pure. */
export function computeGuide(i: {
  breakEven: number | null
  breakEvenSource: BreakEvenSource
  rows: OrderCostRow[]
  settings: CostSettings
  agency: AgencyFeeSettings
  window: { from: string; to: string }
  unitsCostedPct: number | null
  unitsEstimatedPct?: number | null
  unitsManualPct?: number | null
  internalBrand?: boolean
}): BreakEvenGuide {
  const x = i.breakEven
  const internal = i.internalBrand === true
  if (internal) i = { ...i, agency: { ...NO_AGENCY_FEE } }
  const retainer = retainerForRange(i.agency, i.window.from, i.window.to)
  let y: number | null = null
  if (x !== null) {
    if (i.agency.type === 'none') y = x
    else if (i.breakEvenSource === 'real_orders') {
      const withLines = i.rows.filter((r) => r.lines.length > 0)
      const sum = summarizeOrders(withLines, i.settings)
      const rev = withLines.reduce((s, r) => s + revShareForOrder(i.agency, r), 0)
      y = breakEvenIncludingAgencyFee(sum, rev, retainer)
    } else {
      // Margin %: take the agency fee's share of the window's sales off the margin.
      const sales = i.rows.reduce((s, r) => s + r.sales, 0)
      if (sales > 0) {
        const rev = i.rows.reduce((s, r) => s + revShareForOrder(i.agency, r), 0)
        const margin = 1 / x - rev / sales - retainer / sales
        y = margin > MIN_MARGIN ? 1 / margin : null
      }
    }
  }
  const sumOrders = i.rows.filter((r) => r.lines.length > 0).length
  return {
    breakEven: x,
    breakEvenSource: i.breakEvenSource,
    breakEvenIncludingAgencyFee: y,
    agencyFee: describeAgencyFee(i.agency),
    orders: sumOrders,
    unitsCostedPct: i.unitsCostedPct,
    unitsEstimatedPct: i.unitsEstimatedPct ?? null,
    unitsManualPct: i.unitsManualPct ?? null,
    internalBrand: internal,
    text: guideText(x, y, internal),
    note: internal ? INTERNAL_BRAND_NOTE : AGENCY_FEE_NOTE,
  }
}
