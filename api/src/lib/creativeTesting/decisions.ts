// Creative testing, Step 6 (2026-12-11): kill, watch and graduate. Judged
// every day at 5:15 AM ET (lib/scheduler.ts), once an ad has spent 2x target
// CPA (1x for the early kill).
//
// One rulebook (2026-12-14): the decision itself is lib/rulebook/rules/test.ts
// (judgeTestAd), the same decision number as every other card (Kado tracked,
// or Meta while tracking is broken), with the other source shown beside it.
// Ecommerce: no kill before 72 hours live, except the early kill. This file
// keeps what is particular to tests: lead quality, the late-conversion wait
// for leads and calls, and the wording per business type.

import { QUALITY_LOW_RATIO, QUALITY_MIN_LEADS } from './businessType'
import { judgeTestAd } from '../rulebook/rules/test'
import { verdictRuleLine, verdictSourceLine } from '../rulebook/cards'
import { RULE_DEFAULTS, type RuleSettings } from '../rulebook/defaults'
import type { DecisionSource } from '../rulebook/source'
import type { RuleContext, WindowStats } from '../rulebook/types'

export type Verdict = 'pending' | 'early_kill' | 'kill' | 'watch' | 'winner' | 'unread'

export interface AdResult {
  spend: number
  purchases: number
  revenue: number
  impressions: number
  linkClicks: number
  addToCarts: number
  /** Date the ad was first marked Watch, if it was. */
  watchSince: string | null
  /** Launch date, for volume mode's end-of-week "unread" call. */
  launchDate?: string | null
  /** The last 3 days only: a winner must still be hitting the bar now. */
  recent?: { spend: number; purchases: number; revenue: number }
  /** Lead quality (lead gen, local service, info): leads traced to this ad, and how many got the client's quality tag. */
  quality?: { leads: number; good: number } | null
  /** purchases/revenue above are on bar.source; these are the other source's, shown beside. */
  other?: { purchases: number; revenue: number } | null
  /** Hours since the ad went live; from launchDate when left out. */
  hoursLive?: number | null
}

export interface Bar {
  targetCpa: number
  targetRoas: number | null
  /** Median link CTR (%) across this client's test ads with enough spend. */
  medianLinkCtr: number | null
  today: string
  mode?: 'standard' | 'volume'
  /** Business type rules (businessType.ts). Leave out for ecommerce defaults. */
  minDaysBeforeKill?: number
  /** What "purchases" means for this client: [singular, plural], e.g. ['booked call', 'booked calls']. */
  words?: [string, string]
  /** Share of all traced leads that got the quality tag, across this client's tests. */
  qualityRate?: number | null
  qualityTag?: string | null
  /** Which numbers purchases/revenue are (default Meta: what creativeTesting/store.ts reads). */
  source?: DecisionSource
  /** Ecommerce gets the 72-hour wait; default: words are purchases. */
  ecommerce?: boolean
  settings?: RuleSettings
}

/** A test ad set runs 7 days; volume mode calls under-spent ads after that. */
export const TEST_DAYS = 7

export const WATCH_DAYS = 3
export const EARLY_KILL_CTR_GAP = 0.3 // 30% below the median
export const KILL_CPA_OVER = 0.5 // 50% over target
export const WATCH_CPA_OVER = 0.2 // 20% over target
/** Purchases a winner needs (2026-12-11, Jayden: 2 can be luck). */
export const MIN_WINNER_PURCHASES = 3
/** Days in the "still hitting it now" check. */
export const RECENT_DAYS = 3

export const linkCtr = (r: Pick<AdResult, 'linkClicks' | 'impressions'>) => (r.impressions > 0 ? (r.linkClicks / r.impressions) * 100 : null)

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000)

export interface Decision {
  verdict: Verdict
  reason: string
}

/**
 * Lead quality: plenty of leads but few show up or qualify. Returns the note
 * when an ad's traced leads got the quality tag at under half the client's
 * rate (with enough leads to tell), else null.
 */
export function lowLeadQuality(q: { leads: number; good: number } | null | undefined, qualityRate: number | null | undefined, qualityTag?: string | null): string | null {
  if (!qualityRate || !q || q.leads < QUALITY_MIN_LEADS) return null
  const rate = q.good / q.leads
  if (rate >= qualityRate * QUALITY_LOW_RATIO) return null
  return `Only ${q.good} of ${q.leads} traced leads (${Math.round(rate * 100)}%) got "${qualityTag ?? 'quality'}", vs ${Math.round(qualityRate * 100)}% across this client's tests.`
}

/** Judge one test ad, then apply the business type's rules (kill wait, lead quality, wording). */
export function judge(r: AdResult, bar: Bar): Decision {
  let d = judgeCore(r, bar)

  // Lead quality: plenty of leads but few show up or qualify = not a winner.
  {
    const note = lowLeadQuality(r.quality, bar.qualityRate, bar.qualityTag)
    if (note) {
      if (d.verdict === 'winner') {
        d = r.watchSince && daysBetween(r.watchSince, bar.today) >= WATCH_DAYS
          ? { verdict: 'kill', reason: `Cheap leads, low quality. ${note}` }
          : { verdict: 'watch', reason: `On target for volume, but lead quality is low. ${note} Winner only if quality picks up; decide in ${WATCH_DAYS} days.` }
      } else if (d.verdict === 'watch') {
        d = { ...d, reason: `${d.reason} ${note}` }
      }
    }
  }

  // Leads and booked calls arrive days after the click: no kill before the wait is up.
  const floor = bar.minDaysBeforeKill ?? 0
  if (floor > 0 && (d.verdict === 'kill' || d.verdict === 'early_kill') && r.launchDate && daysBetween(r.launchDate, bar.today) < floor) {
    const earliest = new Date(Date.parse(`${r.launchDate}T00:00:00Z`) + floor * 86400000).toISOString().slice(0, 10)
    d = { verdict: 'pending', reason: `Would be a kill (${d.reason.replace(/\.$/, '')}), but conversions for this business come in late. Earliest kill ${earliest}.` }
  }

  if (bar.words && bar.words[1] !== 'purchases') {
    const [one, many] = bar.words
    d = { ...d, reason: d.reason.replace(/purchase\(s\)/g, `${one}(s)`).replace(/\bpurchases\b/g, many).replace(/\bpurchase\b/g, one) }
  }
  return d
}

const ACTION_TO_VERDICT: Record<string, Verdict> = {
  pending: 'pending',
  early_kill: 'early_kill',
  kill: 'kill',
  watch: 'watch',
  winner: 'winner',
  unread: 'unread',
  no_target: 'pending',
}

/** The rulebook's TEST decision, with its rule line and source line as the reason. */
function judgeCore(r: AdResult, bar: Bar): Decision {
  const source: DecisionSource = bar.source ?? 'meta'
  const other = r.other ?? { purchases: r.purchases, revenue: r.revenue }
  const both = (spend: number, mine: { purchases: number; revenue: number }, theirs: { purchases: number; revenue: number }): Omit<WindowStats, 'impressions' | 'linkClicks' | 'addToCarts' | 'frequency7d'> =>
    source === 'kado'
      ? { spend, kadoPurchases: mine.purchases, kadoRevenue: mine.revenue, metaPurchases: theirs.purchases, metaRevenue: theirs.revenue }
      : { spend, metaPurchases: mine.purchases, metaRevenue: mine.revenue, kadoPurchases: theirs.purchases, kadoRevenue: theirs.revenue }
  const stats: WindowStats = { ...both(r.spend, r, other), impressions: r.impressions, linkClicks: r.linkClicks, addToCarts: r.addToCarts, frequency7d: null }
  const recent3: WindowStats | null = r.recent ? { ...both(r.recent.spend, r.recent, r.recent), impressions: 0, linkClicks: 0, addToCarts: 0, frequency7d: null } : null
  const hoursLive = r.hoursLive !== undefined ? r.hoursLive : r.launchDate ? daysBetween(r.launchDate, bar.today) * 24 : null
  const ecommerce = bar.ecommerce ?? (!bar.words || bar.words[1] === 'purchases')
  const ctx: RuleContext = {
    today: bar.today,
    now: new Date(`${bar.today}T12:00:00-05:00`),
    settings: bar.settings ?? RULE_DEFAULTS,
    source,
    ecommerce,
    target: {
      cpa: bar.targetCpa,
      roas: bar.targetRoas,
      source: 'manual_cpa',
      breakEvenRoas: null,
      breakEvenKnown: false,
      holdRoas: RULE_DEFAULTS.holdDefaultRoas,
      flooredAtBreakEven: false,
      aov: null,
      decisionSource: source,
      window: { from: bar.today, to: bar.today },
      label: 'test target',
    },
  }
  const v = judgeTestAd(
    {
      id: 'test',
      name: 'test',
      stats,
      recent3,
      hoursLive,
      launchDate: r.launchDate ?? null,
      watchSince: r.watchSince,
      // The rulebook takes CTR as a fraction; this file keeps percent.
      medianLinkCtr: bar.medianLinkCtr !== null ? bar.medianLinkCtr / 100 : null,
      mode: bar.mode,
    },
    ctx
  )
  const reason = r.other ? `${verdictRuleLine(v)} ${verdictSourceLine(v)}` : verdictRuleLine(v)
  return { verdict: ACTION_TO_VERDICT[v.action] ?? 'pending', reason }
}

export function median(values: number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return null
  const mid = Math.floor(v.length / 2)
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

// Step 2 angle statuses.
export type AngleStatus = 'untested' | 'testing' | 'proven' | 'retired'
export const REVISIT_AFTER_DAYS = 90

/**
 * Next status from the angle's judged weekly batches, oldest first.
 * New angles get 2 weeks: a winner makes them Proven, none retires them.
 * A Proven angle retires after 2 weeks in a row with no winner.
 * A week where none of the angle's ads got a real read (read: false, volume
 * mode) doesn't count either way.
 */
export function nextAngleStatus(status: AngleStatus, allWeeks: { winners: number; read?: boolean }[]): AngleStatus {
  const weeks = allWeeks.filter((w) => w.read !== false)
  if (status === 'retired' || status === 'untested') return status
  if (status === 'testing') {
    if (weeks.slice(0, 2).some((w) => w.winners > 0)) return 'proven'
    return weeks.length >= 2 ? 'retired' : 'testing'
  }
  const last2 = weeks.slice(-2)
  return last2.length === 2 && last2.every((w) => w.winners === 0) ? 'retired' : 'proven'
}
