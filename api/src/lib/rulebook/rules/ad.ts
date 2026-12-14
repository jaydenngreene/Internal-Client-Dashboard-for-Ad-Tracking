import { addDays, daysBetween } from '../metricsPort'
import type { RuleContext, RuleEntity, Verdict } from '../types'
import { cpaMultiple, cpaOver, nums, overFact, verdict } from './common'
import { holdApplies, holdVerdict } from './hold'
import { learningVerdict } from './learning'

// Single ads, not in TEST_ campaigns (spec 2026-12-14). All on SETTLED
// windows (ending ET today minus 2):
//   - turn off after 7 settled days with spend >= 2x target CPA and 0 purchases
//   - turn off when CPA is 50%+ over target on both 7 and 14 days, with
//     14-day spend >= 3x target CPA
//   - watch when 7-day CPA is 20%+ over target (once tested)
//   - never turned off while the hold rule applies

/** Tested = spend of at least 2x target CPA. */
export function isTested(spend: number, targetCpa: number | null, s: { testedCpaMultiple: number }): boolean {
  return targetCpa !== null && targetCpa > 0 && spend >= targetCpa * s.testedCpaMultiple
}

export function judgeAd(e: RuleEntity, ctx: RuleContext): Verdict | null {
  const s = ctx.settings
  const cpa = ctx.target.cpa
  if (cpa === null || cpa <= 0) return null

  const learning = learningVerdict(e, ctx)
  if (learning) return learning

  const w7 = e.windows.settled7
  const w14 = e.windows.settled14
  const n7 = nums(w7, ctx)
  const n14 = nums(w14, ctx)
  const over7 = cpaOver(n7, cpa)
  const over14 = cpaOver(n14, cpa)
  const settledEnd = addDays(ctx.today, -s.settledLagDays)

  let out: Verdict | null = null

  // 0 purchases after 7 settled days.
  const settledDaysLive = e.firstSpendDate ? daysBetween(e.firstSpendDate, settledEnd) + 1 : 0
  if (settledDaysLive >= s.adNoSaleDays && n7.purchases === 0 && cpaMultiple(n7.spend, cpa) >= s.adNoSaleCpaMultiple) {
    out = verdict('ad_no_sales', 'turn_off', e, ctx, [{ label: '7-day', stats: w7, keys: ['spend', 'purchases'] }], [
      { key: 'spendCpaMultiple', label: 'spend vs target CPA', value: cpaMultiple(n7.spend, cpa), unit: 'multiple' },
      { key: 'settledDaysLive', label: 'settled days live', value: settledDaysLive, unit: 'days' },
    ])
  }

  // CPA 50%+ over on both windows, with enough 14-day spend.
  if (
    !out &&
    over7 !== null && over14 !== null &&
    over7 >= s.adOffOverPct && over14 >= s.adOffOverPct &&
    cpaMultiple(n14.spend, cpa) >= s.adOffMinSpendCpaMultiple
  ) {
    out = verdict('ad_cpa_over', 'turn_off', e, ctx, [
      { label: '14-day', stats: w14, keys: ['spend', 'purchases', 'cpa'] },
      { label: '7-day', stats: w7, keys: ['purchases', 'cpa'] },
    ], [overFact('over14', '14-day over target', over14), overFact('over7', '7-day over target', over7)])
  }

  // Watch: 7-day CPA 20%+ over target, once the ad is tested.
  if (!out && over7 !== null && over7 >= s.watchOverPct && isTested(n7.spend, cpa, s)) {
    out = verdict('ad_watch', 'watch', e, ctx, [{ label: '7-day', stats: w7, keys: ['spend', 'purchases', 'cpa'] }], [overFact('over7', '7-day over target', over7)])
  }

  if (out && holdApplies(e, ctx)) return holdVerdict(e, ctx, out.action)
  return out
}
