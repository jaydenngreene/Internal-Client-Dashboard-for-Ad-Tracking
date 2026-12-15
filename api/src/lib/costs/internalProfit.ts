import { db } from '../../db'
import type { EtDate } from '../metrics/etDate'
import { NO_AGENCY_FEE, retainerForRange, revShareForOrder, type AgencyFeeSettings } from './agencyFee'
import { loadCostSettings, loadOrderCostRows } from './breakEven'
import { fulfillmentCost, orderCogs, orderFee, pct, round2, type CostSettings, type OrderCostRow } from './math'
import { getAgencyFeeSettings } from './settings'

// Internal profit (2026-12-14, fix/costs). TEAM-FACING ONLY: the dashboard
// Overview's "Real profit (internal)" card. Never in publicShare, the report
// email or anything a client sees (guard test).
//
//   profit = sales - COGS - payment fees - fulfillment - ad spend - custom costs - agency fee
// COGS per line from Shopify unit costs, else the COGS % of the line; orders
// with no saved lines (before the backfill) use the COGS % of the order.
// Fees: actual Shopify Payments fee, else the % of the total charged.
// Fulfillment: $ per order + $ per item (items unknown on orders with no lines).
// Agency fee: rev share per order + the retainer prorated by ET days.

export interface InternalProfit {
  from: EtDate
  to: EtDate
  orders: number
  sales: number
  cogs: number
  fees: number
  fulfillment: number
  adSpend: number
  agencyFee: number
  agencyRevShare: number
  agencyRetainer: number
  profitBeforeAgencyFee: number
  profit: number
  coverage: {
    ordersWithLines: number
    unitsCostedPct: number | null
    /** % of units whose cost is "estimated from current cost". */
    unitsEstimatedPct: number | null
    unitsManualPct: number | null
    ordersWithActualFeePct: number | null
  }
  /** The user's own company: no agency fee at all. */
  internalBrand: boolean
}

/** Pure. */
export function computeInternalProfit(rows: OrderCostRow[], s: CostSettings, agencyIn: AgencyFeeSettings, adSpend: number, from: EtDate, to: EtDate, internalBrand = false): InternalProfit {
  const agency: AgencyFeeSettings = internalBrand ? { ...NO_AGENCY_FEE } : agencyIn
  let sales = 0, cogs = 0, fees = 0, fulfillment = 0, rev = 0
  let ordersWithLines = 0, units = 0, unitsCosted = 0, unitsEstimated = 0, unitsManual = 0, actualFees = 0
  for (const r of rows) {
    sales += r.sales
    if (r.lines.length) {
      ordersWithLines++
      const c = orderCogs(r.lines, s.cogsPercent)
      cogs += c.cogs
      units += c.units
      unitsCosted += c.unitsCosted
      unitsEstimated += c.unitsEstimated
      unitsManual += c.unitsManual
      fulfillment += fulfillmentCost(s, c.units)
    } else {
      cogs += Math.max(0, r.sales) * ((s.cogsPercent ?? 0) > 0 ? (s.cogsPercent as number) / 100 : 0)
      fulfillment += fulfillmentCost({ fulfillmentFlat: s.fulfillmentFlat, fulfillmentPerItem: null }, 0)
    }
    const f = orderFee(r.actualFee, r.totalCharged, s.feePercent)
    fees += f.fee
    if (f.source === 'shopify_payments') actualFees++
    rev += revShareForOrder(agency, r)
  }
  const retainer = retainerForRange(agency, from, to)
  const before = sales - cogs - fees - fulfillment - adSpend
  return {
    from,
    to,
    orders: rows.length,
    sales: round2(sales),
    cogs: round2(cogs),
    fees: round2(fees),
    fulfillment: round2(fulfillment),
    adSpend: round2(adSpend),
    agencyFee: round2(rev + retainer),
    agencyRevShare: round2(rev),
    agencyRetainer: round2(retainer),
    profitBeforeAgencyFee: round2(before),
    profit: round2(before - rev - retainer),
    coverage: {
      ordersWithLines,
      unitsCostedPct: pct(unitsCosted, units),
      unitsEstimatedPct: pct(unitsEstimated, units),
      unitsManualPct: pct(unitsManual, units),
      ordersWithActualFeePct: pct(actualFees, rows.length),
    },
    internalBrand,
  }
}

export async function getInternalProfit(clientId: string, from: EtDate, to: EtDate): Promise<InternalProfit> {
  const [rows, settings, agency, spend, flag] = await Promise.all([
    loadOrderCostRows(clientId, { from, to }),
    loadCostSettings(clientId),
    getAgencyFeeSettings(clientId),
    db.query<{ total: string | null }>(
      `SELECT SUM(spend) AS total FROM (
         SELECT spend FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3
         UNION ALL
         SELECT spend FROM custom_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3
       ) x`,
      [clientId, from, to]
    ),
    db.query<{ internal_brand: boolean }>(`SELECT internal_brand FROM clients WHERE id = $1`, [clientId]),
  ])
  return computeInternalProfit(rows, settings, agency, Number(spend.rows[0]?.total ?? 0) || 0, from, to, flag.rows[0]?.internal_brand === true)
}
