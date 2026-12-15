import type { RuleContext, RuleEntity, Verdict } from '../types'
import { cpaMultiple, daysLive, gte, hoursSinceLastChange, inCooldown, nums, round2, verdict } from './common'
import { learningState } from './learning'
import { holdApplies, holdVerdict } from './hold'

// One winner definition (spec 2026-12-14), on windows through ET yesterday
// (raises may use them):
//   winner          ROAS at or above target on both 14 and 7 days, 5+ purchases in 14
//   new winning ad  a winner live 21 days or less
//   scale candidate a winner with 14-day ROAS >= 1.2x target, 7-day >= 1.1x,
//                   and 7-day CPA no more than 15% worse than 14-day
//                   last 3 days on target: raise 20%; at least half: raise 10%;
//                   under half after 3x CPA of spend: wait
//   early winner    7-day ROAS >= 1.2x target with 5+ purchases in 7: raise 10%
// Max 20% per change, 72h cooldown.

export function isWinner(e: RuleEntity, ctx: RuleContext): boolean {
  const t = ctx.target.roas
  if (t === null) return false
  const n14 = nums(e.windows.fresh14, ctx)
  const n7 = nums(e.windows.fresh7, ctx)
  return n14.roas !== null && n7.roas !== null && gte(n14.roas, t) && gte(n7.roas, t) && n14.purchases >= ctx.settings.winnerMinPurchases
}

/** The one "new winning ad" check (Slack winning-ad post, brief). */
export function isNewWinningAd(e: RuleEntity, ctx: RuleContext): boolean {
  if (!isWinner(e, ctx)) return false
  const d = daysLive(e, ctx.today)
  return d !== null && d <= ctx.settings.newWinnerMaxDays
}

const winnerWindows = (e: RuleEntity) => [
  { label: '14-day', stats: e.windows.fresh14, keys: ['spend', 'purchases', 'roas'] as Array<'spend' | 'purchases' | 'roas'> },
  { label: '7-day', stats: e.windows.fresh7, keys: ['purchases', 'roas'] as Array<'purchases' | 'roas'> },
]

/** Winner / new winning ad verdict (any level). */
export function judgeWinner(e: RuleEntity, ctx: RuleContext): Verdict | null {
  if (!isWinner(e, ctx)) return null
  const d = daysLive(e, ctx.today)
  const fresh = d !== null && d <= ctx.settings.newWinnerMaxDays
  return verdict(fresh ? 'new_winner' : 'winner', 'winner', e, ctx, winnerWindows(e), d !== null ? [{ key: 'daysLive', label: 'days live', value: d, unit: 'days' }] : [], {
    newWinner: fresh,
  })
}

export type Pace = 'on' | 'slow' | 'wait' | 'thin'

/** How the last 3 days look against the target ROAS. Only ever slows a raise. */
export function raisePace(e: RuleEntity, ctx: RuleContext): Pace {
  const t = ctx.target.roas!
  const s = ctx.settings
  const n3 = nums(e.windows.fresh3, ctx)
  const roas = n3.roas
  if (roas !== null && gte(roas, t)) return 'on'
  if (roas !== null && gte(roas, t * s.raiseWaitBelow)) return 'slow'
  const cpa = ctx.target.cpa
  if (cpa !== null && cpaMultiple(n3.spend, cpa) >= s.raiseWaitMinCpaMultiple) return 'wait'
  return 'thin'
}

export function isScaleCandidate(e: RuleEntity, ctx: RuleContext): boolean {
  const t = ctx.target.roas
  if (t === null || !isWinner(e, ctx)) return false
  const s = ctx.settings
  const n14 = nums(e.windows.fresh14, ctx)
  const n7 = nums(e.windows.fresh7, ctx)
  if (!gte(n14.roas!, t * s.scaleLongMultiple) || !gte(n7.roas!, t * s.scaleRecentMultiple)) return false
  if (n14.cpa !== null && n7.cpa !== null && !gte(n14.cpa * (1 + s.scaleMaxCpaDrift), n7.cpa)) return false
  return true
}

export function isEarlyWinner(e: RuleEntity, ctx: RuleContext): boolean {
  const t = ctx.target.roas
  if (t === null) return false
  const n7 = nums(e.windows.fresh7, ctx)
  return n7.roas !== null && gte(n7.roas, t * ctx.settings.earlyRecentMultiple) && n7.purchases >= ctx.settings.earlyMinPurchases
}

/** Raise verdict for an ad set or campaign: scale (20/10/wait) or early winner (10). */
export function judgeRaise(e: RuleEntity, ctx: RuleContext): Verdict | null {
  if (ctx.target.roas === null) return null
  if (learningState(e, ctx).learning) return null
  const s = ctx.settings
  const pace = (): Verdict['numbers'] => {
    const n3 = nums(e.windows.fresh3, ctx)
    return [
      { key: 'roas3', label: `last ${s.recentDays} days ROAS`, value: n3.roas, unit: 'roas' },
      { key: 'spend3', label: `last ${s.recentDays} days spend`, value: n3.spend, unit: 'usd' },
    ]
  }
  const windows = [...winnerWindows(e), { label: '7-day', stats: e.windows.fresh7, keys: ['cpa'] as Array<'cpa'> }, { label: '14-day', stats: e.windows.fresh14, keys: ['cpa'] as Array<'cpa'> }]

  let id: 'scale_raise_on_target' | 'scale_raise_slow' | 'scale_raise_thin' | 'scale_wait' | 'early_winner' | null = null
  let step = 0
  let early = false
  if (isScaleCandidate(e, ctx)) {
    const p = raisePace(e, ctx)
    if (p === 'on') {
      id = 'scale_raise_on_target'
      step = s.raiseOnTargetPct
    } else if (p === 'wait') {
      id = 'scale_wait'
    } else {
      // Under target but at least half (slow), or too little spend in the
      // last 3 days to read (thin): the smaller raise.
      id = p === 'slow' ? 'scale_raise_slow' : 'scale_raise_thin'
      step = s.raiseSlowPct
    }
  } else if (isEarlyWinner(e, ctx)) {
    early = true
    if (raisePace(e, ctx) === 'wait') id = 'scale_wait'
    else {
      id = 'early_winner'
      step = s.earlyRaisePct
    }
  }
  if (!id) return null
  if (id === 'scale_wait') return verdict(id, 'wait', e, ctx, windows, pace(), { early })

  step = Math.min(step, s.maxChangePct)
  // The spec as written: the hold also means no raise (setting holdBlocksRaises, default on).
  if (s.holdBlocksRaises === 1 && holdApplies(e, ctx)) return holdVerdict(e, ctx, 'raise')
  if (inCooldown(e, ctx)) {
    return verdict('cooldown', 'cooldown', e, ctx, windows, [...pace(), { key: 'hoursSinceChange', label: 'hours since the last change', value: hoursSinceLastChange(e, ctx.now), unit: 'hours' }], {
      blocked: 'raise',
      step,
      early,
    })
  }
  return verdict(id, 'raise', e, ctx, windows, pace(), {
    step,
    newDailyBudget: e.dailyBudget !== null ? round2(e.dailyBudget * (1 + step)) : null,
    early,
  })
}
