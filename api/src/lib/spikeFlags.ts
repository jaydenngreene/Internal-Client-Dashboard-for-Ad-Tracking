import { db } from '../db'
import { addDays, formatEtDate, weekStartMonday } from './metrics/etDate'
import type { DailyAdRow } from './metrics/adStats'
import { isTestCampaign } from './rulebook/defaults'
import type { DecisionSource } from './rulebook/source'
import { SOURCE_SHORT } from './rulebook/source'
import { normPlatform } from './recommendations/performance'

// Performance spike flags (2026-12-23, Jayden). Once a day, after the morning
// ad cost sync, Kado checks each client's Meta account as a whole for:
//   - CPA up (spend / purchases on the decision source, Kado or Meta)
//   - ROAS down (same source)
//   - CPM up (this is the daily, account-level side of diagnosticAlerts'
//     weekly cpm_jump; only one of the two posts in a week, see below)
// against the client's own previous 14 full ET days, test campaigns left out
// (TEST_ names and the client's own test campaigns, same as the rulebook
// target). Yesterday and the last 3 days are each judged; a metric that broke
// its band on 3 or more of the last 7 days is a "keeps spiking" pattern.
//
// Normal range: the median of the 14 daily values, and the median absolute
// deviation (MAD) for the usual day-to-day swing. Median and MAD barely move
// when one or two baseline days were odd, unlike a mean and standard
// deviation. MAD x 1.4826 is the robust stand-in for a standard deviation;
// a flag needs the move to be past 2 of those AND past a percent bar, so a
// noisy account doesn't flag on its normal swings and a very steady account
// doesn't flag on a small move.
//
// CPA's band is worked out on purchases per $1,000 of spend (the inverse),
// because a day with spend and no purchases has no CPA but does have a rate
// of 0. ROAS and CPM are used as they are.
//
// "Sales dropped" covers the day the CPA rule can't judge (under 3
// purchases): spend of at least 1x the target CPA, the baseline CPA says to
// expect 3+ purchases at that spend, and under 35% of them came in. When it
// fires, no CPA line posts for the same window.
//
// Each flag names the likely cause by splitting the move into CPM, click rate
// (link CTR), conversion rate (purchases per link click) and, for ROAS, order
// value, vs the baseline: the one that moved the metric most. When Kado's and
// Meta's purchase counts split apart that day, the flag says it may be
// tracking, not performance.

export const SPIKE = {
  baselineDays: 14,
  /** Baseline days with spend needed before anything is judged. */
  minBaselineDays: 7,
  sustainedDays: 3,
  patternDays: 7,
  patternMinHits: 3,
  /** Percent bars: the move must be at least this big. */
  cpaUpPct: 0.4,
  roasDownPct: 0.3,
  cpmUpPct: 0.35,
  /** ...and past this many usual deviations (MAD x madToSd). */
  bandDeviations: 2,
  madToSd: 1.4826,
  /** The band is never narrower than this share of the median (a flat baseline can't make tiny moves flag). */
  minSpreadPct: 0.05,
  /** CPA and ROAS: skip a window with fewer purchases or less spend than this many target CPAs. */
  minPurchases: 3,
  minSpendTargetCpas: 2,
  /** CPM: skip a window with less than this. */
  cpmMinImpressions: 2000,
  cpmMinSpend: 50,
  /**
   * Sales dropped: real spend but few or no purchases, which the CPA rule
   * can't judge (it needs 3 purchases). The window's spend must be at least
   * this many target CPAs (baseline CPA without a target)...
   */
  salesDropMinSpendCpas: 1,
  /** ...the baseline CPA must say to expect at least this many purchases at that spend... */
  salesDropMinExpected: 3,
  /** ...and actual purchases are under this share of what was expected. */
  salesDropShare: 0.35,
  /** Tracking check: one side has at least this many purchases... */
  trackingMinPurchases: 3,
  /** ...and Kado's share of Meta's purchases moved this many times (either way) vs its own baseline. */
  trackingRatioShift: 2,
} as const

export type SpikeMetric = 'cpa' | 'roas' | 'cpm'
/** What a flag is about: a band metric, or 'sales' (sales dropped: few or no purchases on real spend). */
export type FlagMetric = SpikeMetric | 'sales'
export type Driver = 'cpm' | 'ctr' | 'cvr' | 'aov'
export type FlagKind = 'spike' | 'pattern'

/** One account-day (Meta, test campaigns out), purchases and revenue on the decision source. */
export interface DayTotals {
  date: string
  spend: number
  impressions: number
  linkClicks: number
  purchases: number
  revenue: number
  kadoPurchases: number
  metaPurchases: number
}

export type Sum = Omit<DayTotals, 'date'>

export interface Band {
  median: number
  /** Robust standard deviation: MAD x madToSd, floored at minSpreadPct of the median. */
  spread: number
  days: number
}

export interface Judged {
  metric: SpikeMetric
  /** In the metric's own terms (CPA $, ROAS x, CPM $). */
  current: number
  normal: number
  /** current / normal - 1. */
  changePct: number
  /** The usual day-to-day swing as a share of normal. */
  swingPct: number
  pctBreak: boolean
  bandBreak: boolean
  flagged: boolean
}

export interface DriverResult {
  driver: Driver
  /** Window and baseline value of the driver (CTR and CVR as fractions). */
  now: number
  was: number
}

export interface TrackingNote {
  kado: number
  meta: number
  /** Kado's usual share of Meta's purchases over the baseline. */
  usualShare: number
}

export interface SpikeFlag {
  metric: FlagMetric
  kind: FlagKind
  /** 'yesterday', 'last 3 days', or '4 of the last 7 days'. */
  windowLabel: string
  current: number
  normal: number
  changePct: number
  swingPct: number
  driver: DriverResult | null
  tracking: TrackingNote | null
  /** Pattern only: days that broke the band. */
  hits?: number
  /** Spike only: the 3-day number too, when yesterday and the last 3 days both flagged. */
  alsoSustained?: Judged | null
  /** Sales dropped only: the window's spend (current = purchases, normal = expected purchases). */
  spend?: number
}

// ---------- data shaping ----------

const emptySum = (): Sum => ({ spend: 0, impressions: 0, linkClicks: 0, purchases: 0, revenue: 0, kadoPurchases: 0, metaPurchases: 0 })

export function addSum(a: Sum, b: Sum): Sum {
  return {
    spend: a.spend + b.spend,
    impressions: a.impressions + b.impressions,
    linkClicks: a.linkClicks + b.linkClicks,
    purchases: a.purchases + b.purchases,
    revenue: a.revenue + b.revenue,
    kadoPurchases: a.kadoPurchases + b.kadoPurchases,
    metaPurchases: a.metaPurchases + b.metaPurchases,
  }
}

export const sumDays = (days: DayTotals[]): Sum => days.reduce<Sum>((s, d) => addSum(s, d), emptySum())

/**
 * Pure: ad-day rows to one Meta account total per ET day, test campaigns out.
 * Kado-only rows (purchases matched at ad set or campaign level) carry no
 * campaign name, so test campaigns are also matched by id.
 */
export function accountDays(rows: DailyAdRow[], source: DecisionSource, ownTestIds: Set<string> = new Set()): DayTotals[] {
  const meta = rows.filter((r) => normPlatform(r.platform) === 'facebook')
  const testIds = new Set(ownTestIds)
  for (const r of meta) if (r.campaignId && isTestCampaign(r.campaignName)) testIds.add(r.campaignId)
  const byDay = new Map<string, DayTotals>()
  for (const r of meta) {
    if (isTestCampaign(r.campaignName) || (r.campaignId && testIds.has(r.campaignId))) continue
    const d = byDay.get(r.date) ?? { date: r.date, ...emptySum() }
    d.spend += r.spend
    d.impressions += r.impressions
    d.linkClicks += r.linkClicks
    d.kadoPurchases += r.kadoPurchases
    d.metaPurchases += r.metaPurchases
    d.purchases += source === 'kado' ? r.kadoPurchases : r.metaPurchases
    d.revenue += source === 'kado' ? r.kadoRevenue : r.metaRevenue
    byDay.set(r.date, d)
  }
  return [...byDay.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

/** Pure: days in from..to inclusive. */
export const daysIn = (days: DayTotals[], from: string, to: string) => days.filter((d) => d.date >= from && d.date <= to)

// ---------- band math ----------

export function median(xs: number[]): number {
  if (xs.length === 0) return NaN
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** Median absolute deviation (raw, not scaled). */
export function mad(xs: number[]): number {
  if (xs.length === 0) return NaN
  const m = median(xs)
  return median(xs.map((x) => Math.abs(x - m)))
}

/**
 * The value a band is built on, per day or per window. CPA uses purchases per
 * $1,000 of spend (defined on a day with no purchases). Null when the day
 * can't say anything (no spend, no impressions).
 */
export function bandValue(metric: SpikeMetric, s: Sum): number | null {
  if (metric === 'cpm') return s.impressions > 0 ? (s.spend / s.impressions) * 1000 : null
  if (s.spend <= 0) return null
  return metric === 'cpa' ? (s.purchases / s.spend) * 1000 : s.revenue / s.spend
}

/** Pure: median and robust spread of the baseline days' values. Null with too few days. */
export function baselineBand(values: number[]): Band | null {
  if (values.length < SPIKE.minBaselineDays) return null
  const m = median(values)
  const spread = Math.max(mad(values) * SPIKE.madToSd, Math.abs(m) * SPIKE.minSpreadPct)
  return { median: m, spread, days: values.length }
}

export function bandFor(metric: SpikeMetric, baseline: DayTotals[]): Band | null {
  const vals = baseline.map((d) => bandValue(metric, d)).filter((v): v is number => v !== null && Number.isFinite(v))
  return baselineBand(vals)
}

/** Pure: enough volume in the window to judge this metric? */
export function hasVolume(metric: SpikeMetric, w: Sum, targetCpa: number | null): boolean {
  if (metric === 'cpm') return w.impressions >= SPIKE.cpmMinImpressions && w.spend >= SPIKE.cpmMinSpend
  if (w.purchases < SPIKE.minPurchases) return false
  if (targetCpa !== null && targetCpa > 0 && w.spend < SPIKE.minSpendTargetCpas * targetCpa) return false
  return true
}

/**
 * Pure: judge one window against a band. Null when there's no band, no
 * volume, or no normal to compare with.
 */
export function judge(metric: SpikeMetric, w: Sum, band: Band | null, targetCpa: number | null): Judged | null {
  if (!band || !hasVolume(metric, w, targetCpa)) return null
  const v = bandValue(metric, w)
  if (v === null || band.median <= 0) return null
  const edge = SPIKE.bandDeviations * band.spread
  let current: number
  let normal: number
  let pctBreak: boolean
  let bandBreak: boolean
  if (metric === 'cpa') {
    if (w.purchases <= 0) return null
    current = w.spend / w.purchases
    normal = 1000 / band.median
    pctBreak = current / normal - 1 >= SPIKE.cpaUpPct
    bandBreak = v < band.median - edge // fewer purchases per dollar
  } else if (metric === 'roas') {
    current = v
    normal = band.median
    pctBreak = current / normal - 1 <= -SPIKE.roasDownPct
    bandBreak = v < band.median - edge
  } else {
    current = v
    normal = band.median
    pctBreak = current / normal - 1 >= SPIKE.cpmUpPct
    bandBreak = v > band.median + edge
  }
  return {
    metric,
    current,
    normal,
    changePct: current / normal - 1,
    swingPct: band.spread / band.median,
    pctBreak,
    bandBreak,
    flagged: pctBreak && bandBreak,
  }
}

// ---------- likely cause ----------

const cpmOf = (s: Sum) => (s.impressions > 0 ? (s.spend / s.impressions) * 1000 : null)
const ctrOf = (s: Sum) => (s.impressions > 0 ? s.linkClicks / s.impressions : null)
const cvrOf = (s: Sum) => (s.linkClicks > 0 ? s.purchases / s.linkClicks : null)
const aovOf = (s: Sum) => (s.purchases > 0 ? s.revenue / s.purchases : null)

/**
 * Pure: which part moved the metric most. CPA = CPM / (1000 x CTR x CVR) and
 * ROAS = AOV / CPA, so on a log scale each part adds up to the whole move:
 * CPM up, CTR down, CVR down (and AOV down for ROAS) each push the wrong way
 * by ln(now / was). The biggest push is the likely cause. CPM flags are
 * their own cause. Null when a part can't be worked out (no clicks).
 */
export function driverSplit(metric: SpikeMetric, w: Sum, base: Sum): DriverResult | null {
  const parts: { driver: Driver; now: number | null; was: number | null; worseWhenUp: boolean }[] = [
    { driver: 'cpm', now: cpmOf(w), was: cpmOf(base), worseWhenUp: true },
  ]
  if (metric !== 'cpm') {
    parts.push({ driver: 'ctr', now: ctrOf(w), was: ctrOf(base), worseWhenUp: false })
    parts.push({ driver: 'cvr', now: cvrOf(w), was: cvrOf(base), worseWhenUp: false })
    if (metric === 'roas') parts.push({ driver: 'aov', now: aovOf(w), was: aovOf(base), worseWhenUp: false })
  }
  let best: DriverResult | null = null
  let bestPush = -Infinity
  for (const p of parts) {
    // A rate that fell to 0 (no purchases from real clicks) is the biggest push there is.
    if (p.now === 0 && !p.worseWhenUp && p.was !== null && p.was > 0) {
      if (bestPush < Infinity) {
        bestPush = Infinity
        best = { driver: p.driver, now: 0, was: p.was }
      }
      continue
    }
    if (p.now === null || p.was === null || p.now <= 0 || p.was <= 0) {
      if (metric === 'cpm') return null
      continue
    }
    const push = (p.worseWhenUp ? 1 : -1) * Math.log(p.now / p.was)
    if (push > bestPush) {
      bestPush = push
      best = { driver: p.driver, now: p.now, was: p.was }
    }
  }
  return best
}

/**
 * Pure: Kado's and Meta's purchase counts split apart in the window vs how
 * they usually line up. Kado usually counts fewer than Meta (last paid click
 * vs Meta's 7-day click + 1-day view), so this compares the share to its own
 * baseline, not to 100%.
 */
export function trackingCheck(w: Sum, base: Sum): TrackingNote | null {
  if (Math.max(w.kadoPurchases, w.metaPurchases) < SPIKE.trackingMinPurchases) return null
  if (base.kadoPurchases <= 0 || base.metaPurchases <= 0) return null
  const usual = base.kadoPurchases / base.metaPurchases
  const note = { kado: w.kadoPurchases, meta: w.metaPurchases, usualShare: usual }
  if (w.metaPurchases <= 0 || w.kadoPurchases <= 0) return note
  const shift = w.kadoPurchases / w.metaPurchases / usual
  return shift >= SPIKE.trackingRatioShift || shift <= 1 / SPIKE.trackingRatioShift ? note : null
}

// ---------- rules ----------

const METRICS: SpikeMetric[] = ['cpa', 'roas', 'cpm']

export interface EvalOptions {
  /** The rulebook's target CPA; when null the baseline's own CPA sets the spend minimum. */
  targetCpa: number | null
  /** False for lead and booked-call clients: CPA and ROAS are skipped, CPM still runs. */
  purchaseBased: boolean
}

/** Pure: baseline windows ending the day before `start`. */
const baselineBefore = (days: DayTotals[], start: string) => daysIn(days, addDays(start, -SPIKE.baselineDays), addDays(start, -1))

function minSpendCpa(opts: EvalOptions, baseline: DayTotals[]): number | null {
  if (opts.targetCpa !== null && opts.targetCpa > 0) return opts.targetCpa
  const s = sumDays(baseline)
  return s.purchases > 0 ? s.spend / s.purchases : null
}

/**
 * Pure: "keeps spiking". Each of the last 7 days judged alone against the 14
 * days before those 7 (so the run of bad days isn't in its own baseline).
 */
export function patternHits(metric: SpikeMetric, days: DayTotals[], yesterday: string, opts: EvalOptions): { hits: DayTotals[]; band: Band | null; baseline: DayTotals[] } {
  const start = addDays(yesterday, -(SPIKE.patternDays - 1))
  const baseline = baselineBefore(days, start)
  const band = bandFor(metric, baseline)
  const cpa = minSpendCpa(opts, baseline)
  const hits = daysIn(days, start, yesterday).filter((d) => judge(metric, d, band, cpa)?.flagged)
  return { hits, band, baseline }
}

export interface SalesDrop {
  purchases: number
  expected: number
  spend: number
}

/**
 * Pure: sales dropped. Real spend (at least 1x the target CPA, else the
 * baseline CPA), the baseline CPA says to expect 3+ purchases at that spend,
 * and actual purchases are under 35% of that. Catches the 0 to 2 purchase
 * days the CPA rule skips. Null when it doesn't fire or there's no baseline.
 */
export function salesDrop(w: Sum, baseline: DayTotals[], targetCpa: number | null): SalesDrop | null {
  if (baseline.filter((d) => d.spend > 0).length < SPIKE.minBaselineDays) return null
  const b = sumDays(baseline)
  if (b.purchases <= 0 || b.spend <= 0) return null
  const baseCpa = b.spend / b.purchases
  const bar = targetCpa !== null && targetCpa > 0 ? targetCpa : baseCpa
  if (w.spend < SPIKE.salesDropMinSpendCpas * bar) return null
  const expected = w.spend / baseCpa
  if (expected < SPIKE.salesDropMinExpected) return null
  if (w.purchases >= SPIKE.salesDropShare * expected) return null
  return { purchases: w.purchases, expected, spend: w.spend }
}

/** Pure: every flag for one client, yesterday being the last full ET day. */
export function evaluateSpikeFlags(days: DayTotals[], yesterday: string, opts: EvalOptions): SpikeFlag[] {
  const out: SpikeFlag[] = []
  const start3 = addDays(yesterday, -(SPIKE.sustainedDays - 1))
  const label3 = `last ${SPIKE.sustainedDays} days`
  // Sales dropped, yesterday first, else the last 3 days.
  let salesWindow: string | null = null
  if (opts.purchaseBased) {
    for (const [label, from] of [['yesterday', yesterday], [label3, start3]] as const) {
      const base = baselineBefore(days, from)
      const w = sumDays(daysIn(days, from, yesterday))
      const d = salesDrop(w, base, opts.targetCpa)
      if (!d) continue
      const b = sumDays(base)
      salesWindow = label
      out.push({
        metric: 'sales',
        kind: 'spike',
        windowLabel: label,
        current: d.purchases,
        normal: d.expected,
        changePct: d.purchases / d.expected - 1,
        swingPct: 0,
        driver: driverSplit('cpa', w, b),
        tracking: trackingCheck(w, b),
        spend: d.spend,
      })
      break
    }
  }
  const metrics = opts.purchaseBased ? METRICS : (['cpm'] as SpikeMetric[])
  for (const metric of metrics) {
    // Yesterday vs the 14 days before it.
    const base1 = baselineBefore(days, yesterday)
    const w1 = sumDays(daysIn(days, yesterday, yesterday))
    const j1 = judge(metric, w1, bandFor(metric, base1), minSpendCpa(opts, base1))
    // The last 3 days vs the 14 days before them.
    const base3 = baselineBefore(days, start3)
    const w3 = sumDays(daysIn(days, start3, yesterday))
    const j3 = judge(metric, w3, bandFor(metric, base3), minSpendCpa(opts, base3))
    const tracks = metric !== 'cpm'
    // Sales dropped already covers CPA for its window: no second line for the same move.
    const cpaCovered = (label: string) => metric === 'cpa' && salesWindow === label
    if (j1?.flagged && !cpaCovered('yesterday')) {
      const b = sumDays(base1)
      out.push({
        metric,
        kind: 'spike',
        windowLabel: 'yesterday',
        current: j1.current,
        normal: j1.normal,
        changePct: j1.changePct,
        swingPct: j1.swingPct,
        driver: driverSplit(metric, w1, b),
        tracking: tracks ? trackingCheck(w1, b) : null,
        alsoSustained: j3?.flagged && !cpaCovered(label3) ? j3 : null,
      })
    } else if (j3?.flagged && !cpaCovered(label3)) {
      const b = sumDays(base3)
      out.push({
        metric,
        kind: 'spike',
        windowLabel: `last ${SPIKE.sustainedDays} days`,
        current: j3.current,
        normal: j3.normal,
        changePct: j3.changePct,
        swingPct: j3.swingPct,
        driver: driverSplit(metric, w3, b),
        tracking: tracks ? trackingCheck(w3, b) : null,
      })
    }

    const p = patternHits(metric, days, yesterday, opts)
    if (p.hits.length >= SPIKE.patternMinHits && p.band) {
      const hitSum = sumDays(p.hits)
      const b = sumDays(p.baseline)
      const v = bandValue(metric, hitSum)
      if (v === null) continue
      const current = metric === 'cpa' ? (hitSum.purchases > 0 ? hitSum.spend / hitSum.purchases : NaN) : v
      const normal = metric === 'cpa' ? 1000 / p.band.median : p.band.median
      if (!Number.isFinite(current)) continue
      out.push({
        metric,
        kind: 'pattern',
        windowLabel: `${p.hits.length} of the last ${SPIKE.patternDays} days`,
        current,
        normal,
        changePct: current / normal - 1,
        swingPct: p.band.spread / p.band.median,
        driver: driverSplit(metric, hitSum, b),
        tracking: tracks ? trackingCheck(hitSum, b) : null,
        hits: p.hits.length,
      })
    }
  }
  return out
}

// ---------- text ----------

const NAME: Record<FlagMetric, string> = { sales: 'Sales', cpa: 'CPA', roas: 'ROAS', cpm: 'CPM' }

export function fmtMetric(metric: SpikeMetric, v: number): string {
  if (metric === 'roas') return `${v.toFixed(2)}x`
  return v >= 100 ? `$${Math.round(v).toLocaleString('en-US')}` : `$${v.toFixed(2)}`
}

const pct = (v: number) => `${Math.round(Math.abs(v) * 100)}%`
const pct1 = (v: number) => `${(v * 100).toFixed(1)}%`

const CAUSE: Record<Driver, (d: DriverResult) => string> = {
  cpm: (d) => `CPM rose to ${fmtMetric('cpm', d.now)} from ${fmtMetric('cpm', d.was)}`,
  ctr: (d) => `click rate fell to ${pct1(d.now)} from ${pct1(d.was)}`,
  cvr: (d) => `conversion rate (purchases per click) fell to ${pct1(d.now)} from ${pct1(d.was)}`,
  aov: (d) => `order value fell to ${fmtMetric('cpa', d.now)} from ${fmtMetric('cpa', d.was)}`,
}

const CHECK: Record<Driver, string> = {
  cpm: 'audience size, frequency, and whether a seasonal auction spike is to blame',
  ctr: 'creative fatigue and frequency, and rotate in fresh ads',
  cvr: 'the landing page, checkout, offer and stock',
  aov: 'discounts, the offer, and which products are selling',
}

const CPM_CAUSE = 'it costs more to reach people (more auction competition, a narrower audience, or ads Meta rates lower)'

export interface FlagText {
  /** "CPA up 55%" or "CPA keeps spiking". */
  headline: string
  /** Plain text: by how much vs normal, the likely cause, what to check next. */
  detail: string
}

/** Pure: one flag as a short headline and detail line. */
export function flagText(f: SpikeFlag, source: DecisionSource): FlagText {
  if (f.metric === 'sales') return salesText(f, source)
  const metricOf = f.metric
  const name = NAME[metricOf]
  const dir = f.changePct >= 0 ? 'up' : 'down'
  const headline = f.kind === 'pattern' ? `${name} keeps spiking` : `${name} ${dir} ${pct(f.changePct)}`
  const vs = `${fmtMetric(metricOf, f.normal)} normal`
  let what: string
  if (f.kind === 'pattern') {
    what = `outside its normal range on ${f.windowLabel} (${fmtMetric(metricOf, f.current)} on those days vs ${vs}, ${dir} ${pct(f.changePct)}).`
  } else {
    const also = f.alsoSustained ? `, and ${fmtMetric(metricOf, f.alsoSustained.current)} over the last ${SPIKE.sustainedDays} days` : ''
    what = `${fmtMetric(metricOf, f.current)} ${f.windowLabel}${also} vs ${vs} (usual daily swing about ${pct(f.swingPct)}).`
  }
  if (f.tracking) return { headline, detail: `${what} ${trackingText(f.tracking)}` }
  const cause = f.metric === 'cpm' ? CPM_CAUSE : f.driver ? CAUSE[f.driver.driver](f.driver) : null
  const check = f.metric === 'cpm' ? CHECK.cpm : f.driver ? CHECK[f.driver.driver] : 'spend, purchases and tracking for the day'
  const src = f.metric === 'cpm' ? '' : ` On ${SOURCE_SHORT[source]} numbers.`
  return { headline, detail: `${what}${cause ? ` Likely cause: ${cause}.` : ''} Check next: ${check}.${src}` }
}

const trackingText = (t: TrackingNote) =>
  `Kado counted ${t.kado} purchases and Meta ${t.meta} (Kado usually sees about ${pct(t.usualShare)} of Meta's), so this may be tracking, not performance. ` +
  `Check next: the pixel and the Tracking health page before changing any ads.`

const dollars = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`

/** "Sales dropped: 1 purchase on $180 yesterday, when about 5 were normal for that spend." */
function salesText(f: SpikeFlag, source: DecisionSource): FlagText {
  const n = Math.round(f.current)
  const expected = Math.max(1, Math.round(f.normal))
  const when = f.windowLabel === 'yesterday' ? 'yesterday' : `over the ${f.windowLabel}`
  const what = `${n} ${n === 1 ? 'purchase' : 'purchases'} on ${dollars(f.spend ?? 0)} ${when}, when about ${expected} ${expected === 1 ? 'was' : 'were'} normal for that spend.`
  const headline = 'Sales dropped'
  if (f.tracking) return { headline, detail: `${what} ${trackingText(f.tracking)}` }
  const cause = f.driver ? CAUSE[f.driver.driver](f.driver) : null
  const check = f.driver ? CHECK[f.driver.driver] : 'checkout, the site and tracking for the day'
  return { headline, detail: `${what}${cause ? ` Likely cause: ${cause}.` : ''} Check next: ${check}. On ${SOURCE_SHORT[source]} numbers.` }
}

/** Pure: the one Slack post for a client and day. */
export function formatSpikePost(clientName: string, yesterday: string, lines: FlagText[]): { title: string; body: string } {
  return {
    title: `*${clientName}: performance flags for ${formatEtDate(yesterday)}*  _(team only)_`,
    body:
      lines.map((l) => `*${l.headline}*: ${l.detail}`).join('\n\n') +
      `\n\n_Normal = the previous ${SPIKE.baselineDays} days on Meta, test campaigns left out._`,
  }
}

/**
 * Pure: the lines to post. A spike and a pattern on the same metric become
 * one line (the pattern is added to the spike's text).
 */
export function postLines(flags: SpikeFlag[], source: DecisionSource): FlagText[] {
  const out: FlagText[] = []
  const sales = flags.find((f) => f.metric === 'sales')
  if (sales) out.push(flagText(sales, source))
  for (const metric of METRICS) {
    const spike = flags.find((f) => f.metric === metric && f.kind === 'spike')
    const pattern = flags.find((f) => f.metric === metric && f.kind === 'pattern')
    if (spike) {
      const t = flagText(spike, source)
      if (pattern) t.detail += ` It has been outside its normal range on ${pattern.windowLabel}.`
      out.push(t)
    } else if (pattern) out.push(flagText(pattern, source))
  }
  return out
}

// ---------- dedupe keys ----------

/** pace_alerts kinds. Spikes de-dupe per metric per day judged, patterns per metric per week. */
export const spikeKind = (f: Pick<SpikeFlag, 'metric' | 'kind'>) => (f.kind === 'pattern' ? `spike_pattern:${f.metric}` : `spike:${f.metric}`)
export const spikePeriod = (f: Pick<SpikeFlag, 'kind'>, yesterday: string, today: string) => (f.kind === 'pattern' ? weekStartMonday(today) : yesterday)
export const POST_KIND = 'spike_post'
/** The weekly cpm_jump account alert for Meta (lib/diagnosticAlerts), keyed by Monday. */
export const CPM_JUMP_KIND = 'diag:cpm_jump:account:facebook'

/**
 * Did a CPM spike or pattern flag post for this client since `week` (a
 * Monday)? diagnosticAlerts skips its account-level Meta cpm_jump then, so
 * the same CPM move isn't posted twice. Spike rows are keyed by the day
 * judged, which can be the Sunday before.
 */
export async function cpmFlagPostedSince(clientId: string, week: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM pace_alerts WHERE client_id = $1 AND kind IN ('spike:cpm', 'spike_pattern:cpm') AND period_start >= $2 LIMIT 1`,
    [clientId, addDays(week, -1)]
  )
  return rows.length > 0
}

// ---------- delivery ----------

export type Claim = (clientId: string, kind: string, periodStart: string, message: string) => Promise<boolean>
export type Release = (clientId: string, kind: string, periodStart: string) => Promise<void>

export interface SendDeps {
  claim: Claim
  release: Release
  /** True when the account-level Meta cpm_jump already posted this week. */
  cpmJumpPosted: () => Promise<boolean>
  post: (title: string, body: string) => Promise<void>
}

/**
 * Posts the fresh flags as one message, at most one per client per ET day.
 * Each metric claims its key first (insert-first, pace_alerts), then the day's
 * post key; a failed post releases them so tomorrow can try again. CPM flags
 * stay off Slack when the weekly cpm_jump already covered it. Returns 0 or 1.
 */
export async function sendSpikeFlags(clientId: string, clientName: string, flags: SpikeFlag[], source: DecisionSource, yesterday: string, today: string, deps: SendDeps): Promise<number> {
  let candidates = flags
  if (candidates.some((f) => f.metric === 'cpm') && (await deps.cpmJumpPosted())) candidates = candidates.filter((f) => f.metric !== 'cpm')
  const fresh: SpikeFlag[] = []
  for (const f of candidates) {
    const t = flagText(f, source)
    if (await deps.claim(clientId, spikeKind(f), spikePeriod(f, yesterday, today), `${t.headline}. ${t.detail}`)) fresh.push(f)
  }
  if (fresh.length === 0) return 0
  const releaseAll = async () => {
    for (const f of fresh) await deps.release(clientId, spikeKind(f), spikePeriod(f, yesterday, today))
  }
  if (!(await deps.claim(clientId, POST_KIND, today, 'performance flags post'))) {
    await releaseAll() // already posted today: let these wait for a later day
    return 0
  }
  const m = formatSpikePost(clientName, yesterday, postLines(fresh, source))
  try {
    await deps.post(m.title, m.body)
  } catch (err) {
    await releaseAll()
    await deps.release(clientId, POST_KIND, today)
    throw err
  }
  return 1
}

/** Replaces the client's stored flags for the day judged (the dashboard card reads these). */
export async function saveSpikeFlags(clientId: string, yesterday: string, flags: SpikeFlag[], source: DecisionSource): Promise<void> {
  await db.query(`DELETE FROM performance_flags WHERE client_id = $1 AND as_of = $2`, [clientId, yesterday])
  for (const f of flags) {
    const t = flagText(f, source)
    await db.query(
      `INSERT INTO performance_flags (client_id, as_of, metric, kind, window_label, current_value, baseline_value, change_pct, driver, tracking_suspect, headline, line)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (client_id, as_of, metric, kind) DO NOTHING`,
      [clientId, yesterday, f.metric, f.kind, f.windowLabel, f.current, f.normal, f.changePct, f.driver?.driver ?? null, f.tracking !== null, t.headline, t.detail]
    )
  }
}
