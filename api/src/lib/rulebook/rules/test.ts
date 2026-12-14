import { daysBetween } from '../metricsPort'
import type { RuleContext, RuleFact, Verdict, WindowStats } from '../types'
import { cpaOver, gte, nums, overFact, verdict } from './common'
import { linkCtr } from './fatigue'

// TEST ads (creative testing, spec 2026-12-14). Same decision number as
// everything else (Kado tracked, or Meta while tracking is broken), with the
// other source shown beside it.
//   - pending under 1x target CPA; the early kill (no add to cart, link CTR
//     30%+ under the median) can fire from 1x
//   - tested at 2x target CPA: winner, watch or kill
//   - watch = CPA 20 to 50% over target, or on target with 1 to 2 purchases
//     (and anything else between a winner and a kill)
//   - ecommerce: no kill before 72 hours live, except the early kill
//   - no automatic turn-back-on: a late sale on a turned-off ad is an FYI
//     with a "Turn back on" button

/** Link CTR at least this far under the client's median for the early kill. */
export const EARLY_KILL_CTR_GAP = 0.3
/** Days on Watch before it must be a winner or a kill. */
export const WATCH_DAYS = 3
/** A test ad set runs 7 days; volume mode calls under-spent ads after that. */
export const TEST_DAYS = 7

export interface TestAdInput {
  id: string
  name: string
  /** Since launch, through ET yesterday. */
  stats: WindowStats
  /** The last 3 days: a winner must still be hitting the bar now. */
  recent3?: WindowStats | null
  /** Hours since the ad went live (the 72h ecommerce wait). */
  hoursLive: number | null
  launchDate: string | null
  watchSince: string | null
  /** Median link CTR (fraction) across this client's test ads with enough spend. */
  medianLinkCtr: number | null
  mode?: 'standard' | 'volume'
  /** Business types whose conversions arrive late (leads, calls): no kill before this many days. */
  minDaysBeforeKill?: number
}

export function judgeTestAd(a: TestAdInput, ctx: RuleContext): Verdict {
  const s = ctx.settings
  const e = { level: 'ad' as const, id: a.id, name: a.name }
  const targetCpa = ctx.target.cpa
  if (targetCpa === null || targetCpa <= 0) return verdict('no_target', 'no_target', e, ctx, [{ label: 'test', stats: a.stats }])

  const n = nums(a.stats, ctx)
  const over = cpaOver(n, targetCpa)
  const ctr = linkCtr(a.stats)
  const median = a.medianLinkCtr
  const w = [{ label: 'test', stats: a.stats }]
  const ctrFacts: RuleFact[] = [
    { key: 'linkCtr', label: 'link CTR', value: ctr, unit: 'ctr' },
    ...(median !== null ? [{ key: 'medianLinkCtr', label: 'median link CTR', value: median, unit: 'ctr' as const }] : []),
  ]
  const overF = overFact('overTarget', 'over target', over)
  const watchDays = a.watchSince ? daysBetween(a.watchSince, ctx.today) : null
  const watchF: RuleFact[] = watchDays !== null ? [{ key: 'daysOnWatch', label: 'days on watch', value: watchDays, unit: 'days' }] : []
  const weekOver = a.mode === 'volume' && !!a.launchDate && daysBetween(a.launchDate, ctx.today) >= TEST_DAYS

  let out: Verdict
  if (n.spend < targetCpa) {
    out = weekOver ? verdict('test_unread', 'unread', e, ctx, w) : verdict('test_pending', 'pending', e, ctx, w)
  } else if (a.stats.addToCarts === 0 && n.purchases === 0 && ctr !== null && median && gte(median * (1 - EARLY_KILL_CTR_GAP), ctr)) {
    out = verdict('test_early_kill', 'early_kill', e, ctx, w, [{ key: 'addToCarts', label: 'add to carts', value: 0, unit: 'count' }, ...ctrFacts])
  } else if (n.spend < targetCpa * s.testedCpaMultiple) {
    out = weekOver ? verdict('test_unread', 'unread', e, ctx, w) : verdict('test_pending', 'pending', e, ctx, w)
  } else {
    const hitsCpa = n.cpa !== null && n.cpa <= targetCpa
    const hitsRoas = ctx.target.roas !== null && n.roas !== null && gte(n.roas, ctx.target.roas)
    if (n.purchases > s.testWatchMaxPurchases && (hitsCpa || hitsRoas)) {
      // Started hot but fading? With enough recent spend (1x target CPA), the
      // last 3 days must still hit the bar, or it stays on Watch.
      const r = a.recent3 ? nums(a.recent3, ctx) : null
      const recentHits = !r || r.spend < targetCpa || (r.cpa !== null && r.cpa <= targetCpa) || (ctx.target.roas !== null && r.roas !== null && gte(r.roas, ctx.target.roas))
      const recentW = a.recent3 ? [{ label: 'last 3 days', stats: a.recent3 }] : []
      if (recentHits) out = verdict('test_winner', 'winner', e, ctx, w)
      else if (watchDays !== null && watchDays >= WATCH_DAYS) out = verdict('test_faded', 'kill', e, ctx, [...w, ...recentW], watchF)
      else out = verdict('test_watch_slipping', 'watch', e, ctx, [...w, ...recentW])
    } else if (n.purchases === 0) {
      out = verdict('test_no_sales', 'kill', e, ctx, w)
    } else if (over !== null && over >= s.adOffOverPct) {
      out = verdict('test_cpa_over', 'kill', e, ctx, w, [overF])
    } else if (watchDays !== null && watchDays >= WATCH_DAYS) {
      out = verdict('test_watch_expired', 'kill', e, ctx, w, [overF, ...watchF, ...ctrFacts])
    } else if (over !== null && over >= s.watchOverPct) {
      out = verdict('test_watch_over', 'watch', e, ctx, w, [overF])
    } else if (hitsCpa || hitsRoas) {
      out = verdict('test_watch_few', 'watch', e, ctx, w)
    } else {
      out = verdict('test_watch_near', 'watch', e, ctx, w, [overF])
    }
  }

  // Late-arriving conversions (leads, calls): no kill of any kind before the wait.
  const floor = a.minDaysBeforeKill ?? 0
  if (floor > 0 && (out.action === 'kill' || out.action === 'early_kill') && a.launchDate && daysBetween(a.launchDate, ctx.today) < floor) {
    return verdict('test_late_conversions', 'pending', e, ctx, w, [{ key: 'daysLive', label: 'days live', value: daysBetween(a.launchDate, ctx.today), unit: 'days' }], { blocked: out.action })
  }
  // Ecommerce: no kill before 72 hours, except the early kill.
  if (ctx.ecommerce && out.action === 'kill' && (a.hoursLive === null || a.hoursLive < s.testMinKillHours)) {
    return verdict('test_wait_72h', 'pending', e, ctx, w, [{ key: 'hoursLive', label: 'hours live', value: a.hoursLive, unit: 'hours' }], { blocked: 'kill' })
  }
  return out
}

/**
 * A turned-off TEST ad that now reads as a winner or watch (a late sale came
 * in): an FYI with a "Turn back on" button. Never turned back on by itself.
 */
export function lateSaleFyi(a: TestAdInput, ctx: RuleContext): Verdict | null {
  const v = judgeTestAd({ ...a, watchSince: null }, ctx)
  if (v.action !== 'winner' && v.action !== 'watch') return null
  return { ...verdict('test_late_sale', 'turn_back_on_fyi', { level: 'ad', id: a.id, name: a.name }, ctx, [{ label: 'test', stats: a.stats }]), options: ['turn_back_on'] }
}
