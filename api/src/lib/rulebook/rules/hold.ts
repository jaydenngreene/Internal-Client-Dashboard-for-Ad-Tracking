import { addDays } from '../metricsPort'
import type { RuleAction, RuleContext, RuleEntity, Verdict } from '../types'
import { gte, nums, verdict } from './common'

// Hold (spec 2026-12-14, ecommerce only): anything whose settled 7-day ROAS is
// at or above break-even (2.50 when margins are missing) is making money. It
// is not paused, cut, turned off or raised. The card offers "Make new
// versions" and Kado looks again in 7 days. It always stops a negative
// verdict. Whether it also blocks raises is the holdBlocksRaises setting
// (on by default, the spec as written; off = a winner still gets its raise).

export function holdApplies(e: RuleEntity, ctx: RuleContext): boolean {
  if (!ctx.ecommerce) return false
  const roas = nums(e.windows.settled7, ctx).roas
  return roas !== null && gte(roas, ctx.target.holdRoas)
}

export function holdVerdict(e: RuleEntity, ctx: RuleContext, blocked: RuleAction): Verdict {
  return verdict(
    'hold',
    'hold',
    e,
    ctx,
    [{ label: '7-day', stats: e.windows.settled7, keys: ['spend', 'purchases', 'roas'] }],
    [{ key: 'holdRoas', label: ctx.target.breakEvenKnown ? 'break-even ROAS' : 'hold ROAS (break-even unknown)', value: ctx.target.holdRoas, unit: 'roas' }],
    { blocked, options: ['make_new_versions'], recheckOn: addDays(ctx.today, ctx.settings.holdRecheckDays) }
  )
}
