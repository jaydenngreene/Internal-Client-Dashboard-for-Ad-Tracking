import { addDays } from '../../metrics/etDate'
import type { RuleAction, RuleContext, RuleEntity, Verdict } from '../types'
import { gte, nums, verdict } from './common'
import { breakEvenFactLabel } from '../adBreakEven'

// Hold (spec 2026-12-14, ecommerce only; label decided 2026-12-14): anything
// whose settled 7-day ROAS is at or above break-even (2.50 when margins are
// missing) is making money, so it is never paused, cut or turned off.
// Whether it also blocks raises is the holdBlocksRaises setting (default 0:
// the hold only stops pauses, cuts and turn offs).
//
// The "held" label (verdict, card, /daily, brief) is only for the band
// between break-even and target. At or above target it is still protected,
// but it is never called held: the blocked verdict is simply dropped.

/** Protected: settled 7-day ROAS at or above the hold bar (ecommerce only). */
export function holdApplies(e: RuleEntity, ctx: RuleContext): boolean {
  if (!ctx.ecommerce) return false
  const roas = nums(e.windows.settled7, ctx).roas
  return roas !== null && gte(roas, ctx.target.holdRoas)
}

/** Held: protected AND under target (no target = under it). */
export function isHeld(e: RuleEntity, ctx: RuleContext): boolean {
  if (!holdApplies(e, ctx)) return false
  const roas = nums(e.windows.settled7, ctx).roas!
  return ctx.target.roas === null || !gte(roas, ctx.target.roas)
}

/** What a protected entity gets in place of a blocked verdict: a hold when
 * it's under target, nothing when it's at or above target. */
export function holdOutcome(e: RuleEntity, ctx: RuleContext, blocked: RuleAction): Verdict | null {
  return isHeld(e, ctx) ? holdVerdict(e, ctx, blocked) : null
}

export function holdVerdict(e: RuleEntity, ctx: RuleContext, blocked: RuleAction): Verdict {
  return verdict(
    'hold',
    'hold',
    e,
    ctx,
    [{ label: '7-day', stats: e.windows.settled7, keys: ['spend', 'purchases', 'roas'] }],
    [{ key: 'holdRoas', label: ctx.breakEvenUsed && ctx.target.breakEvenKnown ? breakEvenFactLabel(ctx.breakEvenUsed) : ctx.target.breakEvenKnown ? 'break-even ROAS' : 'hold ROAS (break-even unknown)', value: ctx.target.holdRoas, unit: 'roas' }],
    { blocked, options: ['make_new_versions'], recheckOn: addDays(ctx.today, ctx.settings.holdRecheckDays) }
  )
}
