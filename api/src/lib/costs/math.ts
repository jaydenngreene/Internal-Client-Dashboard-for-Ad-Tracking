// Real costs per product (2026-12-14, fix/costs). Pure math: no DB, no clock.
//
// Per order:
//   COGS        = sum over lines of quantity x Shopify unit cost. A line with
//                 no Shopify cost uses the client's COGS % of that line's net
//                 price (price x quantity minus its discounts) and is marked
//                 fallback. Gift cards sold carry no COGS and no units.
//   payment fee = the actual Shopify Payments fee from the order's
//                 transactions, else the payment fee % of the total charged.
//   fulfillment = $ per order + $ per item x units (either or both; shipping
//                 the customer pays does NOT offset it).
//   contribution = sales on the active revenue basis - COGS - fee - fulfillment
//
// Break-even ROAS = sales / contribution, from the last 30 settled ET days of
// real orders. The agency fee is NEVER part of it (lib/costs/agencyFee.ts is
// internal profit only).

import type { CostSource } from './lineCost'

export interface CostLine {
  quantity: number
  unitPrice: number
  /** Every discount on the line, for the whole line. */
  lineDiscount: number
  /** The unit cost (lineCost.ts precedence); null = none (falls back to COGS %). */
  unitCost: number | null
  /** Where unitCost came from. Missing = 'shopify' when there is a cost. */
  costSource?: CostSource | null
  giftCard?: boolean
  title?: string | null
  variantTitle?: string | null
}

export interface CostSettings {
  /** % of the line's net price, for lines with no Shopify cost. */
  cogsPercent: number | null
  /** % of the total charged, for orders with no actual Shopify Payments fee. */
  feePercent: number | null
  fulfillmentFlat: number | null
  fulfillmentPerItem: number | null
}

const pos = (v: number | null | undefined): number => (v !== null && v !== undefined && Number.isFinite(v) && v > 0 ? v : 0)
export const round2 = (n: number): number => Math.round(n * 100) / 100

/** Net price of the whole line: price x quantity minus its discounts, never below 0. */
export function lineNet(l: Pick<CostLine, 'quantity' | 'unitPrice' | 'lineDiscount'>): number {
  return Math.max(0, l.unitPrice * l.quantity - pos(l.lineDiscount))
}

export interface OrderCogs {
  cogs: number
  /** From Shopify unit costs. */
  costedCogs: number
  /** From the COGS % on lines with no Shopify cost. */
  fallbackCogs: number
  units: number
  unitsCosted: number
  /** Of unitsCosted: estimated from the variant's current Shopify cost. */
  unitsEstimated: number
  /** Of unitsCosted: the manual cost by title (Settings). */
  unitsManual: number
  unitsFallback: number
  /** Some units have no Shopify cost and no COGS % is set: their cost is unknown (counted as 0). */
  unknown: boolean
}

export function orderCogs(lines: CostLine[], cogsPercent: number | null): OrderCogs {
  const pct = pos(cogsPercent)
  const out: OrderCogs = { cogs: 0, costedCogs: 0, fallbackCogs: 0, units: 0, unitsCosted: 0, unitsEstimated: 0, unitsManual: 0, unitsFallback: 0, unknown: false }
  for (const l of lines) {
    if (l.giftCard) continue
    const q = Math.max(0, Math.round(l.quantity))
    out.units += q
    if (l.unitCost !== null && l.unitCost !== undefined && Number.isFinite(l.unitCost) && l.unitCost >= 0) {
      out.costedCogs += q * l.unitCost
      out.unitsCosted += q
      if (l.costSource === 'estimated_current' || l.costSource === 'estimated_product') out.unitsEstimated += q
      else if (l.costSource === 'manual_title') out.unitsManual += q
    } else {
      out.fallbackCogs += lineNet(l) * (pct / 100)
      out.unitsFallback += q
      if (pct === 0 && q > 0) out.unknown = true
    }
  }
  out.cogs = out.costedCogs + out.fallbackCogs
  return out
}

export type FeeSource = 'shopify_payments' | 'fallback_pct'

export interface FeeTransaction {
  kind?: string | null
  status?: string | null
  gateway?: string | null
  fees?: Array<{ amount?: number | string | { amount?: number | string | null } | null }> | null
}

const amountOf = (a: unknown): number => {
  if (a && typeof a === 'object' && 'amount' in (a as Record<string, unknown>)) return amountOf((a as { amount: unknown }).amount)
  const n = typeof a === 'number' ? a : parseFloat(String(a ?? ''))
  return Number.isFinite(n) ? n : 0
}

const CHARGE_KINDS = new Set(['SALE', 'CAPTURE'])

/**
 * The actual fee Shopify charged on an order: the sum of fees on successful
 * sale and capture transactions. Null when there is none (authorized but not
 * captured yet, or a gateway that reports no fees): the fee % is used then.
 */
export function actualPaymentFee(transactions: FeeTransaction[] | null | undefined): { amount: number; gateways: string[] } | null {
  let total = 0
  let found = false
  const gateways = new Set<string>()
  for (const t of transactions ?? []) {
    if (!CHARGE_KINDS.has(String(t.kind ?? '').toUpperCase())) continue
    if (String(t.status ?? '').toUpperCase() !== 'SUCCESS') continue
    const fees = t.fees ?? []
    if (fees.length === 0) continue
    found = true
    if (t.gateway) gateways.add(t.gateway)
    for (const f of fees) total += amountOf(f?.amount)
  }
  return found ? { amount: round2(total), gateways: [...gateways] } : null
}

/** Fee source selection: the actual fee when Kado has one, else the % of the total charged. */
export function orderFee(actual: number | null, totalCharged: number, feePercent: number | null): { fee: number; source: FeeSource } {
  if (actual !== null && actual !== undefined && Number.isFinite(actual)) return { fee: actual, source: 'shopify_payments' }
  return { fee: pos(totalCharged) * (pos(feePercent) / 100), source: 'fallback_pct' }
}

export type FulfillmentMode = 'none' | 'per_order' | 'per_item' | 'both'

export function fulfillmentMode(s: Pick<CostSettings, 'fulfillmentFlat' | 'fulfillmentPerItem'>): FulfillmentMode {
  const flat = pos(s.fulfillmentFlat) > 0
  const item = pos(s.fulfillmentPerItem) > 0
  return flat && item ? 'both' : flat ? 'per_order' : item ? 'per_item' : 'none'
}

/** $ per order plus $ per item x units. */
export function fulfillmentCost(s: Pick<CostSettings, 'fulfillmentFlat' | 'fulfillmentPerItem'>, units: number): number {
  return pos(s.fulfillmentFlat) + pos(s.fulfillmentPerItem) * Math.max(0, units)
}

/** One real order, as the break-even reads it. */
export interface OrderCostRow {
  purchaseId: string
  /** Sales on the active revenue basis (net sales or total price). */
  sales: number
  grossSales: number | null
  netSales: number | null
  /** What the customer was charged (purchases.revenue): the fee % base. */
  totalCharged: number
  lines: CostLine[]
  /** The actual Shopify Payments fee, when found. */
  actualFee: number | null
  /** The ad the order is attributed to (decision attribution), if any. */
  adId?: string | null
}

export interface CostSummary {
  orders: number
  sales: number
  cogs: number
  costedCogs: number
  fallbackCogs: number
  fees: number
  ordersWithActualFee: number
  fulfillment: number
  contribution: number
  units: number
  unitsCosted: number
  unitsEstimated: number
  unitsManual: number
  unitsFallback: number
  /** Some units had neither a Shopify cost nor a COGS %. */
  cogsUnknown: boolean
}

export function emptySummary(): CostSummary {
  return { orders: 0, sales: 0, cogs: 0, costedCogs: 0, fallbackCogs: 0, fees: 0, ordersWithActualFee: 0, fulfillment: 0, contribution: 0, units: 0, unitsCosted: 0, unitsEstimated: 0, unitsManual: 0, unitsFallback: 0, cogsUnknown: false }
}

/** Adds up real orders. Only orders with line items count (COGS needs the lines). */
export function summarizeOrders(rows: OrderCostRow[], s: CostSettings): CostSummary {
  const out = emptySummary()
  for (const r of rows) {
    if (r.lines.length === 0) continue
    const c = orderCogs(r.lines, s.cogsPercent)
    const f = orderFee(r.actualFee, r.totalCharged, s.feePercent)
    const ful = fulfillmentCost(s, c.units)
    out.orders++
    out.sales += r.sales
    out.cogs += c.cogs
    out.costedCogs += c.costedCogs
    out.fallbackCogs += c.fallbackCogs
    out.fees += f.fee
    if (f.source === 'shopify_payments') out.ordersWithActualFee++
    out.fulfillment += ful
    out.units += c.units
    out.unitsCosted += c.unitsCosted
    out.unitsEstimated += c.unitsEstimated
    out.unitsManual += c.unitsManual
    out.unitsFallback += c.unitsFallback
    if (c.unknown) out.cogsUnknown = true
  }
  out.contribution = out.sales - out.cogs - out.fees - out.fulfillment
  return out
}

/** Same floor as the margin formula: a contribution margin at or under 5% gives no break-even. */
export const MIN_MARGIN = 0.05

/** sales / contribution, or null when the margin is (near) zero or negative. */
export function breakEvenFromSummary(s: Pick<CostSummary, 'sales' | 'contribution'>): number | null {
  if (s.sales <= 0) return null
  if (s.contribution / s.sales <= MIN_MARGIN) return null
  return s.sales / s.contribution
}

/** Real orders needed in the last 30 settled ET days before the client break-even uses them. */
export const MIN_ORDERS_CLIENT = 20
/** Attributed orders an ad needs in the last 30 settled ET days for its own break-even. */
export const MIN_ORDERS_AD = 5

export type BreakEvenSource = 'real_orders' | 'margins' | 'unknown'

export interface ClientBreakEven {
  roas: number | null
  source: BreakEvenSource
  /** Real orders with line items in the window. */
  orders: number
  units: number
  /** % of units sold with a unit cost (any source but the COGS %), 0 to 100, null with no units. */
  unitsCostedPct: number | null
  /** % of units whose cost is estimated from the variant's current Shopify cost. */
  unitsEstimatedPct: number | null
  /** % of units with a manual cost by title. */
  unitsManualPct: number | null
  ordersWithActualFeePct: number | null
  /** Why the real orders were not used, when they weren't. */
  reason: string | null
  summary: CostSummary
}

export const pct = (part: number, whole: number): number | null => (whole > 0 ? Math.round((1000 * part) / whole) / 10 : null)

/**
 * Pure. The real-order break-even when there are at least MIN_ORDERS_CLIENT
 * orders and every unit has a cost (Shopify or the COGS %); else the margin-%
 * formula's value (marginRoas), else unknown.
 */
export function chooseClientBreakEven(sum: CostSummary, marginRoas: number | null, minOrders = MIN_ORDERS_CLIENT): ClientBreakEven {
  const base = {
    orders: sum.orders,
    units: sum.units,
    unitsCostedPct: pct(sum.unitsCosted, sum.units),
    unitsEstimatedPct: pct(sum.unitsEstimated, sum.units),
    unitsManualPct: pct(sum.unitsManual, sum.units),
    ordersWithActualFeePct: pct(sum.ordersWithActualFee, sum.orders),
    summary: sum,
  }
  let reason: string | null = null
  if (sum.orders < minOrders) reason = `${sum.orders} real order${sum.orders === 1 ? '' : 's'} with line items in the last 30 settled days (needs ${minOrders})`
  else if (sum.cogsUnknown) reason = 'some products have no Shopify cost and no COGS % is set'
  else {
    const roas = breakEvenFromSummary(sum)
    if (roas !== null) return { ...base, roas, source: 'real_orders', reason: null }
    reason = 'real orders leave a margin of 5% or less'
  }
  return { ...base, roas: marginRoas, source: marginRoas !== null ? 'margins' : 'unknown', reason }
}

export interface AdBreakEven {
  roas: number | null
  /** 'ad' = from the ad's own attributed orders; 'client' = under MIN_ORDERS_AD orders, the client's. */
  scope: 'ad' | 'client'
  orders: number
  /** The ad's average sale per order (its own orders), for the CPA floor. */
  aov: number | null
}

/** Pure. Per-ad break-even from each ad's attributed orders; under minOrders uses the client's. */
export function adBreakEvens(rows: OrderCostRow[], s: CostSettings, clientRoas: number | null, minOrders = MIN_ORDERS_AD): Map<string, AdBreakEven> {
  const byAd = new Map<string, OrderCostRow[]>()
  for (const r of rows) {
    if (!r.adId || r.lines.length === 0) continue
    byAd.set(r.adId, [...(byAd.get(r.adId) ?? []), r])
  }
  const out = new Map<string, AdBreakEven>()
  for (const [adId, list] of byAd) {
    const sum = summarizeOrders(list, s)
    const aov = sum.orders > 0 ? sum.sales / sum.orders : null
    const own = sum.orders >= minOrders && !sum.cogsUnknown ? breakEvenFromSummary(sum) : null
    out.set(adId, own !== null ? { roas: own, scope: 'ad', orders: sum.orders, aov } : { roas: clientRoas, scope: 'client', orders: sum.orders, aov })
  }
  return out
}

export interface MissingCostProduct {
  title: string
  units: number
  /** % of all units sold in the window. */
  pct: number
}

/** Top products with no Shopify cost, by units: at most `cap`, plus how many more. */
export function missingCostProducts(rows: Array<{ title: string | null; variantTitle?: string | null; units: number; costed: boolean }>, totalUnits: number, cap = 5): { top: MissingCostProduct[]; more: number } {
  const byTitle = new Map<string, number>()
  for (const r of rows) {
    if (r.costed || r.units <= 0) continue
    const name = (r.title ?? '').trim() || 'Untitled product'
    const vt = (r.variantTitle ?? '').trim()
    const key = vt && vt !== 'Default Title' ? `${name} (${vt})` : name
    byTitle.set(key, (byTitle.get(key) ?? 0) + r.units)
  }
  const all = [...byTitle.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  return {
    top: all.slice(0, cap).map(([title, units]) => ({ title, units, pct: pct(units, totalUnits) ?? 0 })),
    more: Math.max(0, all.length - cap),
  }
}
