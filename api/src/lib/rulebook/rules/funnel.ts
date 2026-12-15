// Funnel signals (Media Buying SOP section 5, "the ad is fine, the next step
// is not"), ecommerce only (2026-12-14, Agent 4). Pure: the numbers come in.
//   - Good CTR and cheap clicks, but few add to carts: landing page or offer.
//   - Lots of add to carts, few purchases: checkout and trust.
// Plus the weekly funnel table (CTR, add to cart rate, checkout rate,
// conversion rate, AOV, MER) with the weakest step named.
//
// Thresholds are per-client rule settings (defaults.ts, group 'funnel').

import { RULE_DEFAULTS, type RuleSettings } from '../defaults'

export type FunnelSettings = Pick<
  RuleSettings,
  'funnelGoodCtr' | 'funnelCheapCpcShare' | 'funnelLowAtcRate' | 'funnelHighAtcRate' | 'funnelLowCartToPurchase' | 'funnelMinLinkClicks' | 'funnelMinSessions' | 'funnelMinAddToCarts'
>

export interface FunnelNumbers {
  adSpend: number
  impressions: number
  linkClicks: number
  sessions: number
  addToCarts: number
  /** Checkout sessions (Shopify), null when unknown. */
  checkouts: number | null
  orders: number
  revenue: number
}

export interface FunnelRates {
  ctr: number | null
  atcRate: number | null
  checkoutRate: number | null
  conversionRate: number | null
  aov: number | null
  mer: number | null
  cpc: number | null
  cartToPurchase: number | null
}

const div = (a: number, b: number | null): number | null => (b !== null && b > 0 ? a / b : null)

export function funnelRates(n: FunnelNumbers): FunnelRates {
  return {
    ctr: div(n.linkClicks, n.impressions),
    atcRate: div(n.addToCarts, n.sessions),
    checkoutRate: n.checkouts === null ? null : div(n.checkouts, n.addToCarts),
    conversionRate: div(n.orders, n.sessions),
    aov: div(n.revenue, n.orders),
    mer: div(n.revenue, n.adSpend),
    cpc: div(n.adSpend, n.linkClicks),
    cartToPurchase: div(n.orders, n.addToCarts),
  }
}

export type FunnelAlertId = 'funnel_landing_page' | 'funnel_checkout'

export interface FunnelAlert {
  id: FunnelAlertId
  title: string
  line: string
  next: string
}

const pct = (v: number | null, d = 1) => (v === null ? 'n/a' : `${(v * 100).toFixed(d)}%`)
const usd = (v: number | null) => (v === null ? 'n/a' : `$${v.toFixed(2)}`)

/** The two ecommerce alerts, on the last 7 days. */
export function funnelAlerts(n: FunnelNumbers, targetCpa: number | null, f: FunnelSettings = RULE_DEFAULTS): FunnelAlert[] {
  const r = funnelRates(n)
  const out: FunnelAlert[] = []
  const cheap = r.cpc !== null && (targetCpa === null || r.cpc <= targetCpa * f.funnelCheapCpcShare)
  if (n.linkClicks >= f.funnelMinLinkClicks && n.sessions >= f.funnelMinSessions && r.ctr !== null && r.ctr >= f.funnelGoodCtr && cheap && r.atcRate !== null && r.atcRate < f.funnelLowAtcRate) {
    out.push({
      id: 'funnel_landing_page',
      title: 'Good clicks, few add to carts',
      line: `Link CTR ${pct(r.ctr, 2)} at ${usd(r.cpc)} a click, but only ${pct(r.atcRate)} of ${n.sessions.toLocaleString('en-US')} sessions added to cart (under ${pct(f.funnelLowAtcRate, 0)}).`,
      next: "Landing page or offer problem: check page speed, price, and that the page matches the ad's promise. Run the Funnel Bottleneck Diagnosis SOP.",
    })
  }
  if (n.addToCarts >= f.funnelMinAddToCarts && n.sessions >= f.funnelMinSessions && r.atcRate !== null && r.atcRate >= f.funnelHighAtcRate && r.cartToPurchase !== null && r.cartToPurchase < f.funnelLowCartToPurchase) {
    out.push({
      id: 'funnel_checkout',
      title: 'Lots of add to carts, few purchases',
      line: `${pct(r.atcRate)} of sessions added to cart (${n.addToCarts.toLocaleString('en-US')} add to carts), but only ${n.orders} purchases (${pct(r.cartToPurchase)} of carts, under ${pct(f.funnelLowCartToPurchase, 0)}).`,
      next: 'Checkout and trust problem: run the ecommerce checklist in the Funnel Bottleneck Diagnosis SOP and confirm the Klaviyo abandoned cart and checkout flows are live.',
    })
  }
  return out
}

export type FunnelStep = 'ctr' | 'atcRate' | 'checkoutRate' | 'conversionRate' | 'aov' | 'mer'

export const FUNNEL_STEP_LABEL: Record<FunnelStep, string> = {
  ctr: 'CTR',
  atcRate: 'Add to cart rate',
  checkoutRate: 'Checkout rate',
  conversionRate: 'Conversion rate',
  aov: 'AOV',
  mer: 'MER',
}

const STEPS: FunnelStep[] = ['ctr', 'atcRate', 'checkoutRate', 'conversionRate', 'aov', 'mer']
/** The funnel steps (AOV and MER are outcomes, not steps). */
const RATE_STEPS: FunnelStep[] = ['ctr', 'atcRate', 'checkoutRate', 'conversionRate']

export interface FunnelTableRow {
  step: FunnelStep
  label: string
  thisWeek: number | null
  lastWeek: number | null
  /** Relative change (0.1 = up 10%), null when either week is missing. */
  change: number | null
}

export interface FunnelTable {
  rows: FunnelTableRow[]
  /** The step that fell the most vs last week, or null when none fell. */
  weakest: FunnelStep | null
}

export function funnelTable(thisWeek: FunnelNumbers, lastWeek: FunnelNumbers): FunnelTable {
  const a = funnelRates(thisWeek)
  const b = funnelRates(lastWeek)
  const rows = STEPS.map((step) => {
    const t = a[step]
    const l = b[step]
    return { step, label: FUNNEL_STEP_LABEL[step], thisWeek: t, lastWeek: l, change: t !== null && l !== null && l > 0 ? t / l - 1 : null }
  })
  let weakest: FunnelStep | null = null
  let worst = 0
  for (const r of rows) {
    if (!RATE_STEPS.includes(r.step) || r.change === null) continue
    if (r.change < worst - 1e-9) {
      worst = r.change
      weakest = r.step
    }
  }
  return { rows, weakest }
}

const fmt = (step: FunnelStep, v: number | null): string => {
  if (v === null) return 'n/a'
  if (step === 'aov') return `$${v.toFixed(2)}`
  if (step === 'mer') return `${v.toFixed(2)}`
  return `${(v * 100).toFixed(step === 'ctr' ? 2 : 1)}%`
}

/** The table as Slack text: one line per step, then the weakest step. No em dashes. */
export function funnelTableText(t: FunnelTable): string {
  const lines = t.rows.map((r) => {
    const ch = r.change === null ? '' : ` (${r.change >= 0 ? '+' : ''}${Math.round(r.change * 100)}%)`
    return `• ${r.label}: *${fmt(r.step, r.thisWeek)}* vs ${fmt(r.step, r.lastWeek)} last week${ch}`
  })
  lines.push(t.weakest ? `Weakest step: *${FUNNEL_STEP_LABEL[t.weakest]}* (fell the most vs last week).` : 'Weakest step: none fell vs last week.')
  return lines.join('\n')
}
