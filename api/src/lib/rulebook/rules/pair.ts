import type { RuleContext, RuleEntity, RuleFact, Verdict } from '../types'
import { cpaMultiple, gte, inCooldown, nums, round2, verdict } from './common'
import { holdApplies } from './hold'
import { learningState } from './learning'
import { isWinner, raisePace } from './winner'

// Paired shift inside one campaign (kept from 2026-12-11, re-based on the
// rulebook 2026-12-14). Ad set A is slipping (settled windows: 7-day ROAS
// down vs 14-day, CPA up) while ad set B is climbing (windows through
// yesterday: ROAS holding or up, at target, lower CPA) on less spend. Cut A
// and raise B, each by up to 20%. Never takes money from a winner or from
// something the hold rule protects, and both sides respect the 72h cooldown.

export const PAIR_RULES = {
  declineRoasDrop: 0.85, // A's 7-day ROAS at most 85% of its 14-day ROAS
  declineCpaRise: 1.15, // and its 7-day CPA at least 15% above its 14-day CPA (or no purchases)
  riseRoasEdge: 1.25, // B's 7-day ROAS at least 25% above A's
  minPurchasesB: 3, // B has real purchases behind it (14 days)
  softStep: 0.15, // the smaller step when A isn't under target or B isn't strong
} as const

export function judgePair(a: RuleEntity, b: RuleEntity, ctx: RuleContext): Verdict | null {
  const t = ctx.target.roas
  const cpa = ctx.target.cpa
  const s = ctx.settings
  if (t === null) return null
  if (a.id === b.id || a.campaignId === null || a.campaignId !== b.campaignId) return null
  if (learningState(a, ctx).learning || learningState(b, ctx).learning) return null
  if (isWinner(a, ctx) || holdApplies(a, ctx)) return null
  if (ctx.settings.holdBlocksRaises === 1 && holdApplies(b, ctx)) return null
  if (inCooldown(a, ctx) || inCooldown(b, ctx)) return null

  const aL = nums(a.windows.settled14, ctx)
  const aR = nums(a.windows.settled7, ctx)
  const bL = nums(b.windows.fresh14, ctx)
  const bR = nums(b.windows.fresh7, ctx)
  if (aL.roas === null || aR.roas === null || bL.roas === null || bR.roas === null) return null
  if (cpa !== null && cpaMultiple(aL.spend, cpa) < s.cutMinSpendCpaMultiple) return null
  if (bL.purchases < PAIR_RULES.minPurchasesB || bR.spend <= 0) return null

  const aSlipping = gte(aL.roas * PAIR_RULES.declineRoasDrop, aR.roas) && (aR.cpa === null || (aL.cpa !== null && gte(aR.cpa, aL.cpa * PAIR_RULES.declineCpaRise)))
  const aFresh7Spend = nums(a.windows.fresh7, ctx).spend
  const bClimbing =
    gte(bR.roas, bL.roas) &&
    gte(bR.roas, aR.roas * PAIR_RULES.riseRoasEdge) &&
    gte(bR.roas, t) &&
    bR.cpa !== null && (aR.cpa === null || bR.cpa < aR.cpa) &&
    bR.spend < aFresh7Spend
  if (!aSlipping || !bClimbing) return null
  const pace = raisePace(b, ctx)
  if (pace === 'wait') return null

  const aBelow = aR.roas < t
  const bStrong = gte(bR.roas, t * s.scaleLongMultiple)
  const fromStep = Math.min(aBelow ? s.cutStepPct : PAIR_RULES.softStep, s.maxChangePct)
  const toStep = Math.min(pace === 'on' ? (bStrong ? s.raiseOnTargetPct : PAIR_RULES.softStep) : s.raiseSlowPct, s.maxChangePct)
  const bFacts: RuleFact[] = [
    { key: 'bRoas14', label: `${b.name} 14-day ROAS`, value: bL.roas, unit: 'roas' },
    { key: 'bRoas7', label: `${b.name} 7-day ROAS`, value: bR.roas, unit: 'roas' },
    { key: 'bCpa7', label: `${b.name} 7-day CPA`, value: bR.cpa, unit: 'usd' },
  ]
  return verdict(
    'pair_shift',
    'shift',
    a,
    ctx,
    [
      { label: '14-day', stats: a.windows.settled14, keys: ['roas', 'cpa'] },
      { label: '7-day', stats: a.windows.settled7, keys: ['roas', 'cpa'] },
    ],
    bFacts,
    {
      step: fromStep,
      newDailyBudget: a.dailyBudget !== null ? round2(a.dailyBudget * (1 - fromStep)) : null,
      pairWith: { entityId: b.id, entityName: b.name, step: toStep, newDailyBudget: b.dailyBudget !== null ? round2(b.dailyBudget * (1 + toStep)) : null },
    }
  )
}
