import { addDays, daysBetween, monthEnd, monthStart, type EtDate } from '../metrics/etDate'
import { round2, type CostSummary } from './math'

// The agency fee (2026-12-14, fix/costs). INTERNAL PROFIT ONLY.
//
// User correction 2026-12-14: the agency fee NEVER goes into break-even, any
// ad decision or any rule. It is used only for team-facing profit numbers:
//   - rev share: % of gross or net sales, subtracted per order
//   - retainer: $ per month, subtracted per month; a date range that covers
//     part of a month gets monthly x (ET days covered / days in that month)
//   - both: the two added together
// Settings also shows "Break-even including agency fee" as a guide only.
//
// Never shown to a client: publicShare, the report email, client drafts and
// every other client-facing surface must not import this module (guard test
// in lib/costs/__tests__/agencyFeeGuard.test.ts).

export type AgencyFeeType = 'none' | 'rev_share' | 'retainer' | 'both'
export type RevShareBase = 'gross' | 'net'

export interface AgencyFeeSettings {
  type: AgencyFeeType
  revSharePct: number | null
  revShareBase: RevShareBase
  retainerMonthly: number | null
}

export const NO_AGENCY_FEE: AgencyFeeSettings = { type: 'none', revSharePct: null, revShareBase: 'net', retainerMonthly: null }

const pos = (v: number | null | undefined): number => (v !== null && v !== undefined && Number.isFinite(v) && v > 0 ? v : 0)
const hasRevShare = (s: AgencyFeeSettings) => (s.type === 'rev_share' || s.type === 'both') && pos(s.revSharePct) > 0
const hasRetainer = (s: AgencyFeeSettings) => (s.type === 'retainer' || s.type === 'both') && pos(s.retainerMonthly) > 0

/** Rev share on one order. The base falls back to the other figure, then to sales, when missing. */
export function revShareForOrder(s: AgencyFeeSettings, order: { grossSales: number | null; netSales: number | null; sales: number }): number {
  if (!hasRevShare(s)) return 0
  const base = s.revShareBase === 'gross' ? order.grossSales ?? order.netSales ?? order.sales : order.netSales ?? order.sales
  return pos(base) * (pos(s.revSharePct) / 100)
}

/** Days in the ET calendar month of d. */
export function daysInMonth(d: EtDate): number {
  return daysBetween(monthStart(d), monthEnd(d))
}

/** Retainer for an ET date range, prorated by ET days within each month (inclusive). */
export function retainerForRange(s: AgencyFeeSettings, from: EtDate, to: EtDate): number {
  if (!hasRetainer(s) || to < from) return 0
  let total = 0
  let cur = from
  while (cur <= to) {
    const end = monthEnd(cur) < to ? monthEnd(cur) : to
    total += pos(s.retainerMonthly) * (daysBetween(cur, end) / daysInMonth(cur))
    cur = addDays(end, 1)
  }
  return round2(total)
}

/**
 * Guide only (Settings, next to the target): break-even if the agency fee were
 * a cost. Rev share is added per order; the retainer for the window is spread
 * over that window's orders. Null = unknown. Never used by any rule.
 */
export function breakEvenIncludingAgencyFee(
  sum: Pick<CostSummary, 'sales' | 'contribution' | 'orders'>,
  revShareTotal: number,
  retainerForWindow: number
): number | null {
  if (sum.sales <= 0 || sum.orders <= 0) return null
  const contribution = sum.contribution - revShareTotal - retainerForWindow
  if (contribution / sum.sales <= 0.05) return null
  return sum.sales / contribution
}

export function describeAgencyFee(s: AgencyFeeSettings): string {
  const parts: string[] = []
  if (hasRevShare(s)) parts.push(`${pos(s.revSharePct)}% of ${s.revShareBase} sales`)
  if (hasRetainer(s)) parts.push(`$${pos(s.retainerMonthly).toFixed(2)} a month`)
  return parts.length ? parts.join(' plus ') : 'none'
}

/**
 * The client's agency fee. An internal brand (clients.internal_brand, the
 * user's own company: oko) has none, whatever the fee columns say.
 */
export function parseAgencyFee(row: { agency_fee_type?: string | null; agency_rev_share_pct?: string | number | null; agency_rev_share_base?: string | null; agency_retainer_monthly?: string | number | null; internal_brand?: boolean | null } | null | undefined): AgencyFeeSettings {
  if (row?.internal_brand === true) return { ...NO_AGENCY_FEE }
  const n = (v: unknown) => {
    if (v === null || v === undefined || v === '') return null
    const x = parseFloat(String(v))
    return Number.isFinite(x) ? x : null
  }
  const type = (['none', 'rev_share', 'retainer', 'both'] as const).find((t) => t === row?.agency_fee_type) ?? 'none'
  return {
    type,
    revSharePct: n(row?.agency_rev_share_pct),
    revShareBase: row?.agency_rev_share_base === 'gross' ? 'gross' : 'net',
    retainerMonthly: n(row?.agency_retainer_monthly),
  }
}
