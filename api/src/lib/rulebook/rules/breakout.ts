import { isTestCampaign } from '../defaults'
import { ruleName } from '../explain'
import { numbersFor, otherSource } from '../source'
import type { RuleContext, RuleEntity, RuleFact, Verdict } from '../types'
import { fix, windowFacts } from './common'

// Breakout (SOP 2026-12-14, Agent 4): an ad set whose last 3 days ran 30%+
// under target CPA on 5+ purchases is duplicated at a higher budget instead
// of editing the live one (no learning reset on the original). Kado offers
// 1.5x and 2x; the copy goes into the same campaign, built paused, budget set,
// then turned on. Once the copy has held target for 3 days, a second card
// offers to turn the original down or off.
//
// Thresholds are per-client rule settings (defaults.ts, group 'breakout');
// the two multipliers are the card's buttons.

export const BREAKOUT_MULTIPLIERS = [1.5, 2] as const

function build(ruleId: string, ruleName: string, e: RuleEntity, ctx: RuleContext, extra: RuleFact[], more: Partial<Verdict> = {}): Verdict {
  const other = otherSource(ctx.source)
  const win = e.windows.fresh3
  return {
    ruleId,
    ruleName,
    action: 'raise',
    level: e.level,
    entityId: e.id,
    entityName: e.name,
    source: ctx.source,
    numbers: [...windowFacts('3-day', numbersFor(win, ctx.source), ['spend', 'purchases', 'cpa']), ...extra, ...(ctx.target.cpa !== null ? [{ key: 'targetCpa', label: 'target CPA', value: ctx.target.cpa, unit: 'usd' as const }] : [])],
    otherSource: other,
    otherNumbers: windowFacts('3-day', numbersFor(win, other), ['spend', 'purchases', 'cpa']),
    ...more,
  }
}

/** The breakout card's verdict, or null. Ad sets only, never TEST_ campaigns or learning ad sets. */
export function judgeBreakout(e: RuleEntity, ctx: RuleContext): Verdict | null {
  const cpa = ctx.target.cpa
  if (cpa === null || cpa <= 0) return null
  if (e.level !== 'adset' || !e.live || e.learning || isTestCampaign(e.campaignName)) return null
  const n = numbersFor(e.windows.fresh3, ctx.source)
  if (n.purchases < ctx.settings.breakoutMinPurchases || n.cpa === null) return null
  const under = fix(1 - n.cpa / cpa)
  if (under < ctx.settings.breakoutUnderPct - 1e-9) return null
  return build('breakout', ruleName('breakout', ctx.settings), e, ctx, [{ key: 'under3', label: '3-day CPA under target', value: under, unit: 'pct' }], {
    options: BREAKOUT_MULTIPLIERS.map((m) => `duplicate_${m}x`),
  })
}

/** The copy held target on its last 3 days (the job waits breakoutHeldDays after the copy went live) (at least one purchase, CPA at or under target). */
export function breakoutCopyHeld(copy: RuleEntity, ctx: RuleContext): Verdict | null {
  const cpa = ctx.target.cpa
  if (cpa === null || cpa <= 0) return null
  const n = numbersFor(copy.windows.fresh3, ctx.source)
  if (n.purchases < 1 || n.cpa === null || n.cpa > cpa + 1e-9) return null
  return build('breakout_held', ruleName('breakout_held', ctx.settings), copy, ctx, [])
}
