import { isScaleCampaign } from '../defaults'
import type { RuleContext, RuleEntity, Verdict, WindowStats } from '../types'
import { daysLive, fix, gte, verdict } from './common'

// One fatigue detector (spec 2026-12-14), replacing every other definition:
// 7-day frequency 3+ (cold) or 5+ (warm), AND link CTR down 20%+ vs the 7
// days before, with 2,000+ impressions in each window. DW Appeal's bars (2.5
// cold, 3.5 warm) are its own settings. Separately, an ad in a SCALE_
// campaign is due for a refresh after 21 days live (per client, 14 to 28).

export const linkCtr = (w: Pick<WindowStats, 'linkClicks' | 'impressions'>): number | null => (w.impressions > 0 ? w.linkClicks / w.impressions : null)

export function judgeFatigue(e: RuleEntity, ctx: RuleContext): Verdict | null {
  const s = ctx.settings
  const now = e.windows.fresh7
  const before = e.windows.prior7 ?? null
  const bar = e.warm ? s.fatigueFrequencyWarm : s.fatigueFrequencyCold
  const freq = now.frequency7d
  if (before && freq !== null && gte(freq, bar) && now.impressions >= s.fatigueMinImpressions && before.impressions >= s.fatigueMinImpressions) {
    const ctrNow = linkCtr(now)
    const ctrBefore = linkCtr(before)
    if (ctrNow !== null && ctrBefore !== null && ctrBefore > 0) {
      const drop = fix(1 - ctrNow / ctrBefore)
      if (drop >= s.fatigueCtrDropPct) {
        return verdict('fatigue', 'fatigued', e, ctx, [], [
          { key: 'frequency7d', label: `7-day frequency (${e.warm ? 'warm' : 'cold'} bar ${bar})`, value: freq, unit: 'frequency' },
          { key: 'ctr7', label: '7-day link CTR', value: ctrNow, unit: 'ctr' },
          { key: 'ctrPrior7', label: 'link CTR the 7 days before', value: ctrBefore, unit: 'ctr' },
          { key: 'ctrDrop', label: 'link CTR down', value: drop, unit: 'pct' },
          { key: 'impressions7', label: '7-day impressions', value: now.impressions, unit: 'count' },
        ], { options: ['make_new_versions'] })
      }
    }
  }
  if (e.level === 'ad' && isScaleCampaign(e.campaignName)) {
    const d = daysLive(e, ctx.today)
    if (d !== null && d >= s.scaleRefreshDays) {
      return verdict('scale_refresh', 'refresh', e, ctx, [], [{ key: 'daysLive', label: 'days live', value: d, unit: 'days' }], { options: ['make_new_versions'] })
    }
  }
  return null
}
