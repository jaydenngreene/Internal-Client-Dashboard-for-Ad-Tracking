import { db } from '../../db'
import { isTestCampaign, RuleSettings } from './defaults'
import { getAccountDecisionTotals, getAdDecisionStats, type AccountDecisionTotals, type AdDecisionRow } from '../metrics/adStats'
import { settledWindow, type DateWindow } from '../metrics/windows'
import { getRuleSettings } from './settings'
import { chooseSource, DecisionSource, numbersFor, SOURCE_SHORT } from './source'
import type { BreakEvenSource, ClientBreakEven } from '../costs/math'

// The target every rule judges against (spec 2026-12-14):
//   1. the manual target in Settings (target ROAS, else target CPA), else
//   2. the client's real CPA/ROAS over the last 30 settled days (ending 2 days
//      ago), on the decision source, TEST_ campaigns left out.
// Break-even ROAS is the floor under every target. Since fix/costs it comes
// from the last 30 settled ET days of real orders (lib/costs: Shopify unit
// costs, actual Shopify Payments fees, fulfillment) when there are at least 20
// of them; else from the margin % settings (1 / contribution margin). The
// agency fee is never part of it.
// No "best 30/60-day" history and no revenue floor any more. When margins are
// missing the break-even is unknown and cards say so.

export type RulebookTargetSource = 'manual_roas' | 'manual_cpa' | 'real_30d' | 'break_even' | 'none'

export interface RulebookTarget {
  cpa: number | null
  roas: number | null
  source: RulebookTargetSource
  breakEvenRoas: number | null
  breakEvenKnown: boolean
  /** The hold bar: break-even, or the default (2.50) when margins are missing. */
  holdRoas: number
  /** True when the target was raised to break-even. */
  flooredAtBreakEven: boolean
  aov: number | null
  decisionSource: DecisionSource
  /** The 30-day window the real numbers came from. */
  window: { from: string; to: string } | null
  label: string
  /** Set by rulebook_evaluate: the real 30-day target fell 15%+ in 60 days. */
  drift?: TargetDrift | null
  /** Where break-even came from (fix/costs): real orders, the margin % settings, or unknown. */
  breakEvenSource?: BreakEvenSource
  breakEvenDetail?: BreakEvenDetail | null
  /** The target before the break-even floor, so a per-ad break-even can re-floor it (fix/costs). */
  preFloor?: { roas: number | null; cpa: number | null }
}

export interface BreakEvenDetail {
  orders: number
  unitsCostedPct: number | null
  /** fix/costs-2: % of units estimated from the current Shopify cost, and with a manual title cost. */
  unitsEstimatedPct?: number | null
  unitsManualPct?: number | null
  ordersWithActualFeePct: number | null
  /** Why real orders weren't used, when they weren't. */
  reason: string | null
}

export interface TargetDrift {
  from: number
  to: number
  /** The brief's sentence. */
  text: string
}

export { REAL_TARGET_LINE } from './explain'

export const DRIFT_DAYS = 60
export const DRIFT_DROP_PCT = 0.15

/**
 * Pure. When today's target is the real 30 days and its ROAS is 15%+ below
 * the real 30-day target 60 days ago, the brief warns that the bar fell with
 * the account's own average.
 */
export function targetDrift(now: Pick<RulebookTarget, 'source' | 'roas'>, then: Pick<RulebookTarget, 'source' | 'roas'> | null): TargetDrift | null {
  if (now.source !== 'real_30d' || !then || then.source !== 'real_30d') return null
  if (now.roas === null || then.roas === null || then.roas <= 0) return null
  if (now.roas > then.roas * (1 - DRIFT_DROP_PCT)) return null
  const from = Math.round(then.roas * 100) / 100
  const to = Math.round(now.roas * 100) / 100
  return {
    from,
    to,
    text: `Target has dropped from ${from.toFixed(2)}x to ${to.toFixed(2)}x because the account's own average fell. Set a manual target in Settings.`,
  }
}

/** Pure (decision F): account totals with TEST_ campaigns taken out. */
export function withoutTestCampaigns(
  all: AccountDecisionTotals,
  campaigns: (Pick<AdDecisionRow, 'name' | 'campaignName' | 'spend' | 'kadoPurchases' | 'kadoRevenue' | 'metaPurchases' | 'metaRevenue'> & { id?: string })[],
  ownTestIds: Set<string> = new Set()
): AccountDecisionTotals {
  const out = { ...all }
  for (const c of campaigns) {
    if (!isTestCampaign(c.campaignName ?? c.name) && !(c.id && ownTestIds.has(c.id))) continue
    out.spend -= c.spend
    out.kadoPurchases -= c.kadoPurchases
    out.kadoRevenue -= c.kadoRevenue
    out.metaPurchases -= c.metaPurchases
    out.metaRevenue -= c.metaRevenue
  }
  out.spend = Math.max(0, out.spend)
  out.kadoPurchases = Math.max(0, out.kadoPurchases)
  out.kadoRevenue = Math.max(0, out.kadoRevenue)
  out.metaPurchases = Math.max(0, out.metaPurchases)
  out.metaRevenue = Math.max(0, out.metaRevenue)
  return out
}

/** lib/metrics account totals, TEST_ campaigns left out (target and tracking check). */
export async function decisionTotalsWithoutTests(clientId: string, w: DateWindow): Promise<AccountDecisionTotals> {
  const [all, campaigns, ownTests] = await Promise.all([
    getAccountDecisionTotals(clientId, w),
    // live: null = no Meta call; only the numbers are needed here.
    getAdDecisionStats(clientId, w, 'campaign', { live: null }),
    // Imported when called: ownTests pulls in Slack and Meta helpers.
    import('../creativeTesting/ownTests').then((m) => m.ownTestCampaignIds(clientId)),
  ])
  return withoutTestCampaigns(all, campaigns, ownTests)
}

export interface Margins {
  cogsPercent: number
  feePercent: number
  fulfillmentFlat: number
}

// Break-even ROAS: revenue R must cover COGS, fees and fulfillment plus ad
// spend S. Profit = R(1 - cogs - fee) - (fulfillment/AOV)R - S = 0
//   => R/S = 1 / (1 - cogs - fee - fulfillment/AOV) = 1 / contribution margin
// Null when no margin is configured or the margin is (near) zero/negative.
export function breakEvenRoas(cogsPercent: number, feePercent: number, fulfillmentFlat: number, aov: number | null): number | null {
  if (cogsPercent <= 0 && feePercent <= 0 && fulfillmentFlat <= 0) return null
  const fulfillmentShare = fulfillmentFlat > 0 && aov && aov > 0 ? fulfillmentFlat / aov : 0
  const margin = 1 - cogsPercent / 100 - feePercent / 100 - fulfillmentShare
  if (margin <= 0.05) return null
  return 1 / margin
}

export interface TargetInputs {
  manualRoas: number | null
  manualCpa: number | null
  margins: Margins
  /** Settled 30-day numbers on the decision source (TEST_ left out). */
  real30: { spend: number; purchases: number; revenue: number } | null
  decisionSource: DecisionSource
  window: { from: string; to: string } | null
  settings: Pick<RuleSettings, 'holdDefaultRoas'>
  /** Break-even from real orders (lib/costs), used when its source is real_orders. */
  realBreakEven?: ClientBreakEven | null
}

const money = (n: number) => `$${n.toFixed(2)}`
const x = (n: number) => `${n.toFixed(2)}x`

/** Pure. */
export function resolveRulebookTarget(i: TargetInputs): RulebookTarget {
  const real = i.real30 && i.real30.spend > 0 && i.real30.purchases > 0 ? i.real30 : null
  const aov = real && real.revenue > 0 ? real.revenue / real.purchases : null
  const marginBe = breakEvenRoas(i.margins.cogsPercent, i.margins.feePercent, i.margins.fulfillmentFlat, aov)
  const fromOrders = i.realBreakEven?.source === 'real_orders' && i.realBreakEven.roas !== null ? i.realBreakEven.roas : null
  const be = fromOrders ?? marginBe
  const breakEvenSource: BreakEvenSource = fromOrders !== null ? 'real_orders' : marginBe !== null ? 'margins' : 'unknown'
  const r = i.realBreakEven
  const breakEvenDetail: BreakEvenDetail | null = r
    ? { orders: r.orders, unitsCostedPct: r.unitsCostedPct, unitsEstimatedPct: r.unitsEstimatedPct ?? null, unitsManualPct: r.unitsManualPct ?? null, ordersWithActualFeePct: r.ordersWithActualFeePct, reason: fromOrders !== null ? null : r.reason }
    : null
  const src = SOURCE_SHORT[i.decisionSource]

  let cpa: number | null = null
  let roas: number | null = null
  let source: RulebookTargetSource = 'none'
  let label = 'no target yet (set a target in Settings, or wait for 30 days of sales)'

  const manualRoas = i.manualRoas && i.manualRoas > 0 ? i.manualRoas : null
  const manualCpa = i.manualCpa && i.manualCpa > 0 ? i.manualCpa : null
  if (manualRoas) {
    roas = manualRoas
    cpa = manualCpa ?? (aov ? aov / manualRoas : null)
    source = 'manual_roas'
    label = `your target ROAS of ${x(manualRoas)}${manualCpa ? ` and CPA of ${money(manualCpa)}` : ''}`
  } else if (manualCpa) {
    cpa = manualCpa
    roas = aov ? aov / manualCpa : null
    source = 'manual_cpa'
    label = `your target CPA of ${money(manualCpa)}${roas !== null && aov ? ` (${x(roas)} ROAS at ${money(aov)} AOV)` : ''}`
  } else if (real) {
    cpa = real.spend / real.purchases
    roas = real.revenue / real.spend
    source = 'real_30d'
    label = `the last 30 settled days on ${src} numbers: ${money(cpa)} CPA, ${x(roas)} ROAS`
  } else if (be !== null) {
    roas = be
    cpa = aov ? aov / be : null
    source = 'break_even'
    label = `break-even ROAS of ${x(be)} (${fromOrders !== null ? `from ${r?.orders ?? 0} real orders` : 'from your margin settings'})`
  }

  const preFloor = { roas, cpa }
  let floored = false
  if (be !== null && roas !== null && roas < be) {
    floored = true
    roas = be
    if (aov) cpa = cpa === null ? aov / be : Math.min(cpa, aov / be)
    label = `${label}, raised to break-even ROAS of ${x(be)}`
  }

  return {
    cpa,
    roas,
    source,
    breakEvenRoas: be,
    breakEvenKnown: be !== null,
    holdRoas: be ?? i.settings.holdDefaultRoas,
    flooredAtBreakEven: floored,
    aov,
    decisionSource: i.decisionSource,
    window: i.window,
    label,
    breakEvenSource,
    breakEvenDetail,
    preFloor,
  }
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = parseFloat(String(v))
  return Number.isFinite(n) ? n : null
}

export interface TargetDeps {
  totals?: (clientId: string, w: DateWindow) => Promise<AccountDecisionTotals>
  /** Real-order break-even (lib/costs). Default reads the DB; a failure falls back to the margin %. */
  breakEven?: (clientId: string, now: Date) => Promise<ClientBreakEven | null>
  settings?: RuleSettings
  now?: Date
}

/** The client's target, decision source included. */
export async function getRulebookTarget(clientId: string, deps: TargetDeps = {}): Promise<RulebookTarget> {
  const totals = deps.totals ?? decisionTotalsWithoutTests
  const now = deps.now ?? new Date()
  const settings = deps.settings ?? (await getRuleSettings(clientId))
  const w30 = settledWindow(30, now)
  const wCheck = settledWindow(settings.trackingCheckDays, now)
  const [clientRes, t30, tCheck] = await Promise.all([
    db.query<{ target_roas: string | null; target_cpa: string | null; cogs_percent: string | null; payment_fee_percent: string | null; fulfillment_cost_flat: string | null }>(
      `SELECT target_roas, target_cpa, cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE id = $1`,
      [clientId]
    ),
    totals(clientId, w30),
    totals(clientId, wCheck),
  ])
  const c = clientRes.rows[0]
  const realBreakEven = await (deps.breakEven ?? defaultBreakEven)(clientId, now).catch(() => null)
  const choice = chooseSource(tCheck, settings)
  const n = numbersFor(t30, choice.source)
  return resolveRulebookTarget({
    manualRoas: num(c?.target_roas),
    manualCpa: num(c?.target_cpa),
    margins: {
      cogsPercent: num(c?.cogs_percent) ?? 0,
      feePercent: num(c?.payment_fee_percent) ?? 0,
      fulfillmentFlat: num(c?.fulfillment_cost_flat) ?? 0,
    },
    real30: { spend: n.spend, purchases: n.purchases, revenue: n.revenue },
    decisionSource: choice.source,
    window: { from: w30.from, to: w30.to },
    settings,
    realBreakEven,
  })
}

async function defaultBreakEven(clientId: string, now: Date): Promise<ClientBreakEven | null> {
  const { getClientBreakEven } = await import('../costs/breakEven')
  return getClientBreakEven(clientId, null, { now })
}

/** The real 30-day target as it stood DRIFT_DAYS ago, against today's. */
export async function getTargetDrift(clientId: string, current: RulebookTarget, deps: TargetDeps = {}): Promise<TargetDrift | null> {
  if (current.source !== 'real_30d') return null
  const now = deps.now ?? new Date()
  const then = await getRulebookTarget(clientId, { ...deps, now: new Date(now.getTime() - DRIFT_DAYS * 86_400_000) })
  return targetDrift(current, then)
}
