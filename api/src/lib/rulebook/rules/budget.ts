import type { BudgetChange, RuleContext, RuleEntity, Verdict } from '../types'
import { cpaMultiple, cpaOver, hoursSinceLastChange, inCooldown, nums, overFact, round2, verdict } from './common'
import { holdApplies, holdVerdict } from './hold'
import { learningVerdict } from './learning'

// Ad sets and campaigns (spec 2026-12-14). Cuts and pauses use SETTLED
// windows (ending ET today minus 2); the last 3 days never trigger a cut or
// pause on their own (they aren't read here at all).
//   - cut 20% when CPA is 20 to 50% over target on both 7 and 14 days, with
//     14-day spend >= 3x target CPA
//   - 50%+ over on both: still a cut first ("always cut before pausing")
//   - after a raise that went bad, the cut is a roll back of that raise
//   - pause when still 20%+ over 3 days after a cut (or roll back)
//   - hold (ecommerce) and the 72h cooldown stop all of it

/** Budget changes this far back count as "the earlier cut" or "the raise". */
export const CHANGE_LOOKBACK_DAYS = 14

interface Change extends BudgetChange {
  t: number
}

function recentChanges(e: RuleEntity, now: Date): Change[] {
  const since = now.getTime() - CHANGE_LOOKBACK_DAYS * 86400000
  return e.budgetChanges
    .map((c) => ({ ...c, t: Date.parse(c.at) }))
    .filter((c) => Number.isFinite(c.t) && c.t >= since && c.before !== null && c.after !== null)
    .sort((a, b) => b.t - a.t)
}

export function judgeBudget(e: RuleEntity, ctx: RuleContext): Verdict | null {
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
  const bothOver = (p: number) => over7 !== null && over14 !== null && over7 >= p && over14 >= p
  const windows = [
    { label: '14-day', stats: w14, keys: ['spend', 'purchases', 'cpa'] as Array<'spend' | 'purchases' | 'cpa'> },
    { label: '7-day', stats: w7, keys: ['purchases', 'cpa'] as Array<'purchases' | 'cpa'> },
  ]
  const overFacts = [overFact('over14', '14-day over target', over14), overFact('over7', '7-day over target', over7)]

  const changes = recentChanges(e, ctx.now)
  const lastCut = changes.find((c) => c.after! < c.before!)
  const lastRaise = changes.find((c) => c.after! > c.before!)

  let out: Verdict | null = null

  if (lastCut) {
    const hours = (ctx.now.getTime() - lastCut.t) / 3600000
    const cutFacts = [{ key: 'hoursSinceCut', label: 'hours since the cut', value: hours, unit: 'hours' as const }]
    if (hours < s.cutFollowupDays * 24) {
      // Too soon to judge the cut: wait (only worth a line when still over).
      if (bothOver(s.cutOverPct)) out = verdict('budget_cut_settling', 'wait', e, ctx, windows, [...overFacts, ...cutFacts])
    } else if (bothOver(s.cutStillOverPct)) {
      out = verdict('budget_pause', 'pause', e, ctx, windows, [...overFacts, ...cutFacts])
    }
  }

  if (!out && !lastCut && bothOver(s.cutOverPct) && cpaMultiple(n14.spend, cpa) >= s.cutMinSpendCpaMultiple) {
    const spendFact = { key: 'spendCpaMultiple', label: '14-day spend vs target CPA', value: cpaMultiple(n14.spend, cpa), unit: 'multiple' as const }
    const current = e.dailyBudget
    if (lastRaise) {
      // Went bad after a raise: undo the raise (at most 20% in one change).
      const floor = current !== null ? current * (1 - s.maxChangePct) : null
      const to = current !== null ? round2(Math.max(lastRaise.before!, floor!)) : lastRaise.before
      const step = current && to !== null ? Math.max(0, 1 - to / current) : null
      out = verdict('budget_rollback', 'rollback', e, ctx, windows, [...overFacts, spendFact, { key: 'beforeRaise', label: 'budget before the raise', value: lastRaise.before, unit: 'usd' }], {
        newDailyBudget: to,
        ...(step !== null ? { step } : {}),
      })
    } else {
      const step = Math.min(s.cutStepPct, s.maxChangePct)
      const severe = bothOver(s.pauseOverPct)
      out = verdict(severe ? 'budget_cut_first' : 'budget_cut', 'cut', e, ctx, windows, [...overFacts, spendFact], {
        step,
        newDailyBudget: current !== null ? round2(current * (1 - step)) : null,
      })
    }
  }

  if (!out) return null
  if (out.action === 'wait') return out
  if (holdApplies(e, ctx)) return holdVerdict(e, ctx, out.action)
  if ((out.action === 'cut' || out.action === 'rollback') && inCooldown(e, ctx)) {
    return verdict('cooldown', 'cooldown', e, ctx, windows, [...overFacts, { key: 'hoursSinceChange', label: 'hours since the last change', value: hoursSinceLastChange(e, ctx.now), unit: 'hours' }], {
      blocked: out.action,
    })
  }
  return out
}
