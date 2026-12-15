import type { AdBreakEven } from '../costs/math'
import type { RulebookTarget } from './target'
import type { RuleContext } from './types'

// Per-ad break-even (2026-12-14, fix/costs, phase 2). An ad with 5 or more
// decision-attributed orders in the last 30 settled ET days gets a break-even
// from the products in its own orders (lib/costs adBreakEvens); any ad with
// fewer uses the client's. Only the ad-level rules use it: the hold floor and
// the turn-off floor (the target, floored at break-even). The verdict says
// which break-even it used.
//
// Ad set and campaign budget rules keep the client break-even. An ad set's
// budget is shared by ads that sell different products, and a spend-weighted
// mix of their break-evens moves every time Meta shifts delivery between
// them; that would make cut and raise verdicts swing for reasons that have
// nothing to do with the ad set's results. The client number is the stable bar
// for the budget, and the per-ad numbers protect or flag the single ads.

/** The ad's target: the client's, with the break-even floor swapped for the ad's own. */
export function targetForAd(t: RulebookTarget, be: AdBreakEven | undefined): RulebookTarget {
  if (!be || be.scope !== 'ad' || be.roas === null) return t
  const adBe = be.roas
  const aov = be.aov ?? t.aov
  let roas: number | null
  let cpa: number | null
  let floored = false
  if (t.source === 'break_even') {
    // No manual or real target: the bar is break-even itself, so the ad's.
    roas = adBe
    cpa = aov ? aov / adBe : null
  } else {
    const pre = t.preFloor ?? { roas: t.roas, cpa: t.cpa }
    roas = pre.roas
    cpa = pre.cpa
    if (roas !== null && roas < adBe) {
      floored = true
      roas = adBe
      if (aov) cpa = cpa === null ? aov / adBe : Math.min(cpa, aov / adBe)
    }
  }
  return { ...t, roas, cpa, breakEvenRoas: adBe, breakEvenKnown: true, holdRoas: adBe, flooredAtBreakEven: floored }
}

/**
 * The context an ad is judged in. With per-ad break-evens on (a map was
 * given), every ad verdict carries the break-even it used: its own, or the
 * client's (under 5 orders).
 */
export function adContext(ctx: RuleContext, adId: string, map: Map<string, AdBreakEven> | null | undefined): RuleContext {
  if (!map) return ctx
  const be = map.get(adId)
  if (be && be.scope === 'ad' && be.roas !== null) {
    return { ...ctx, target: targetForAd(ctx.target, be), breakEvenUsed: { scope: 'ad', roas: be.roas, orders: be.orders } }
  }
  return { ...ctx, breakEvenUsed: { scope: 'client', roas: ctx.target.breakEvenRoas, orders: be?.orders ?? 0 } }
}

/** The fact on the card: which break-even this ad was judged on. */
export function breakEvenFactLabel(u: NonNullable<RuleContext['breakEvenUsed']>): string {
  return u.scope === 'ad'
    ? `this ad's break-even ROAS (its products, ${u.orders} orders)`
    : `client break-even ROAS (ad has ${u.orders} of 5 orders)`
}
