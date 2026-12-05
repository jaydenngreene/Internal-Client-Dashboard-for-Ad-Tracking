import { EntityPerf, roasOf, cpaOf, salesOf } from './performance'
import { ClientTarget } from './targets'

// Pure decision rules — no DB access, unit-tested in __tests__/rules.test.ts.
// Every rule judges against the client's target (targets.ts) on TWO windows
// (14 days, and the most recent 7 inside it) so a single bad or lucky day can
// never trigger anything, and requires enough spend that the verdict means
// something: spend of at least N x the target CPA, i.e. "at target this would
// have produced N sales by now".

export const RULES = {
  longDays: 14,
  recentDays: 7,
  // Below target by this much on both windows = underperformer. Looser for the
  // historical target: it's the brand's BEST recent window, so an ad a little
  // under it can still be a perfectly fine ad.
  underTolerance: 0.8,
  underToleranceHistorical: 0.7,
  // Pause: needs >= this many target-CPAs of spend in the long window. At 3,
  // an ad truly performing at target would show zero sales only ~5% of the
  // time (Poisson), so a 0-sale flag is real evidence, not bad luck. (2 was
  // tried in the 2026-12-04 dry run: it flagged a $31 ad on a $122 AOV.)
  pauseMinCpaMultiples: 3,
  // Budget cut: same idea, a bit stricter since it touches a whole budget.
  reduceMinCpaMultiples: 4,
  // Scale: comfortably above target on both windows, with real sales behind it.
  scaleLongMultiple: 1.2,
  scaleRecentMultiple: 1.1,
  scaleMinBlendedSales: 5,
  scaleMinTracedSales: 3,
  // Recent CPA may not be more than this much worse than the 14-day CPA —
  // a rising CPA means the entity is already saturating, so don't feed it.
  scaleMaxCpaDrift: 1.15,
  // Meta re-enters learning on big budget jumps; <=20% is the safe step.
  scaleStepHigh: 0.2,
  scaleStepMedium: 0.15,
  reduceStep: 0.2,
} as const

export interface Verdict {
  confidence: 'medium' | 'high'
  longRoas: number
  recentRoas: number
}

function minSpend(target: ClientTarget, multiples: number, fallbackThreshold: number): number {
  return target.targetCpa !== null ? target.targetCpa * multiples : fallbackThreshold
}

function tolerance(target: ClientTarget): number {
  return target.source === 'historical' ? RULES.underToleranceHistorical : RULES.underTolerance
}

// gateSpendThreshold: the existing data-sufficiency gate's spend bar (3x the
// client's cost per purchase), used when no target CPA can be derived.
export function shouldPause(long: EntityPerf, recent: EntityPerf, target: ClientTarget, gateSpendThreshold: number): Verdict | null {
  if (target.targetRoas === null) return null
  if (long.spend < minSpend(target, RULES.pauseMinCpaMultiples, gateSpendThreshold)) return null
  // Must still be spending meaningfully — no point pausing something that's
  // effectively off already.
  if (recent.spend < (target.targetCpa ?? gateSpendThreshold / 3)) return null
  const longRoas = roasOf(long) ?? 0
  const recentRoas = roasOf(recent) ?? 0
  const bar = target.targetRoas * tolerance(target)
  if (longRoas >= bar || recentRoas >= bar) return null
  const high =
    longRoas < target.targetRoas * 0.5 && long.spend >= minSpend(target, RULES.pauseMinCpaMultiples * 2, gateSpendThreshold * 2)
  return { confidence: high ? 'high' : 'medium', longRoas, recentRoas }
}

export interface BudgetVerdict extends Verdict {
  action: 'increase' | 'decrease'
  step: number // fraction of current daily budget, e.g. 0.2
}

export function budgetVerdict(long: EntityPerf, recent: EntityPerf, target: ClientTarget, gateSpendThreshold: number): BudgetVerdict | null {
  if (target.targetRoas === null) return null
  const longRoas = roasOf(long)
  const recentRoas = roasOf(recent)
  if (longRoas === null || recentRoas === null) return null

  // Scale up.
  if (
    longRoas >= target.targetRoas * RULES.scaleLongMultiple &&
    recentRoas >= target.targetRoas * RULES.scaleRecentMultiple &&
    salesOf(long) >= RULES.scaleMinBlendedSales &&
    long.tracedSales >= RULES.scaleMinTracedSales
  ) {
    const longCpa = cpaOf(long)
    const recentCpa = cpaOf(recent)
    if (longCpa !== null && recentCpa !== null && recentCpa > longCpa * RULES.scaleMaxCpaDrift) return null
    const high = longRoas >= target.targetRoas * 1.5 && salesOf(long) >= 10
    return { action: 'increase', step: high ? RULES.scaleStepHigh : RULES.scaleStepMedium, confidence: high ? 'high' : 'medium', longRoas, recentRoas }
  }

  // Cut back.
  const bar = target.targetRoas * tolerance(target)
  if (longRoas < bar && recentRoas < bar && long.spend >= minSpend(target, RULES.reduceMinCpaMultiples, gateSpendThreshold * 1.5)) {
    const high = longRoas < target.targetRoas * 0.5
    return { action: 'decrease', step: RULES.reduceStep, confidence: high ? 'high' : 'medium', longRoas, recentRoas }
  }
  return null
}

// "Losing money outright": below break-even when margins are known, otherwise
// below half the target (no margins = no break-even, so use a wide margin of
// safety rather than assume).
export function clearlyLosing(roas: number, target: ClientTarget): boolean {
  if (target.breakEvenRoas !== null) return roas < target.breakEvenRoas
  return target.targetRoas !== null && roas < target.targetRoas * 0.5
}

// Revenue floor (user decision 2026-12-04): keep revenue at or above what the
// brand already did. While revenue is pacing below its baseline, pauses and
// budget cuts are held back unless the entity is clearly losing money:
// cutting something profitable would deepen the revenue gap.
export function holdForRevenueFloor(roas: number, target: ClientTarget): boolean {
  const below = target.baselineMonthlyRevenue !== null && target.revenuePace30d !== null && target.revenuePace30d < target.baselineMonthlyRevenue
  return below && !clearlyLosing(roas, target)
}

// Outcome verdict for a confirmed recommendation: did profit in the scope
// (blended, after margins) move by more than noise? Threshold is the larger
// of 5% of the pre-period profit, 2% of pre-period spend, or $5.
export function outcomeVerdict(preProfit: number, postProfit: number, preSpend: number): 'helped' | 'hurt' | 'neutral' {
  const threshold = Math.max(Math.abs(preProfit) * 0.05, preSpend * 0.02, 5)
  const delta = postProfit - preProfit
  if (delta > threshold) return 'helped'
  if (delta < -threshold) return 'hurt'
  return 'neutral'
}
