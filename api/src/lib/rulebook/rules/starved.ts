import type { RuleContext, RuleEntity, Verdict } from '../types'
import { daysLive, nums, verdict } from './common'

// Starved (spec 2026-12-14): an ad live 3+ days that got under 10% of its ad
// set's 7-day spend AND under 0.5x target CPA. Meta isn't spending on it, so
// it can't be judged: not a loser, just unread. Replaces the old $5/$20 bars.

export function judgeStarved(ad: RuleEntity, adsetSpend7: number, ctx: RuleContext): Verdict | null {
  const s = ctx.settings
  const cpa = ctx.target.cpa
  if (ad.level !== 'ad' || !ad.live || cpa === null || cpa <= 0 || adsetSpend7 <= 0) return null
  const d = daysLive(ad, ctx.today)
  if (d === null || d < s.starvedMinDays) return null
  const spend = nums(ad.windows.fresh7, ctx).spend
  const share = spend / adsetSpend7
  if (share >= s.starvedSpendShare || spend >= cpa * s.starvedCpaMultiple) return null
  return verdict('starved', 'starved', ad, ctx, [{ label: '7-day', stats: ad.windows.fresh7, keys: ['spend'] }], [
    { key: 'adsetSpend7', label: 'ad set 7-day spend', value: adsetSpend7, unit: 'usd' },
    { key: 'shareOfAdset', label: 'share of the ad set', value: share, unit: 'pct' },
    { key: 'daysLive', label: 'days live', value: d, unit: 'days' },
  ])
}
