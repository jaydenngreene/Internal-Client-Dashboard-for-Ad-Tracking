// LEGACY: copied read-only from commit 692d67a api/src/lib/recommendations/rules.ts
// for the rulebook backtest (scripts/rulebookBacktest.ts). Not used by the app.
// Imports replaced with the minimal shapes below; logic unchanged.
/* eslint-disable */
export interface EntityPerf { spend: number; tracedRevenue: number; tracedSales: number; blendedRevenue: number | null; blendedSales: number | null }
export interface ClientTarget { targetRoas: number | null; targetCpa: number | null; breakEvenRoas: number | null; source: string; baselineMonthlyRevenue: number | null; revenuePace30d: number | null }
export const revenueOf = (e: EntityPerf) => e.blendedRevenue ?? e.tracedRevenue
export const salesOf = (e: EntityPerf) => e.blendedSales ?? e.tracedSales
export const roasOf = (e: EntityPerf) => (e.spend > 0 ? revenueOf(e) / e.spend : null)
export const cpaOf = (e: EntityPerf) => { const s = salesOf(e); return s > 0 ? e.spend / s : null }

// Pure decision rules - no DB access, unit-tested in __tests__/rules.test.ts.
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
  // Recent CPA may not be more than this much worse than the 14-day CPA -
  // a rising CPA means the entity is already saturating, so don't feed it.
  scaleMaxCpaDrift: 1.15,
  // Meta re-enters learning on big budget jumps; <=20% is the safe step.
  scaleStepHigh: 0.2,
  scaleStepMedium: 0.15,
  reduceStep: 0.2,
  // 3-day brake on raises (2026-12-12, Jayden). 14 and 7 days decide whether
  // it's a winner; the last 3 only decide whether now is a bad time to add
  // money. 3 days is a handful of sales, so it never cuts or pauses anything:
  // under target = a small raise, under half of target = wait and look again
  // tomorrow. Ignored until it has spent this many target-CPAs in the 3 days.
  paceDays: 3,
  paceMinCpaMultiples: 3,
  paceWaitBelow: 0.5,
  scaleStepSlow: 0.1,
  // Early winner (2026-12-12, Jayden): the 14-day average can sit low for a
  // week after something takes off. A 7 days this strong earns a small raise;
  // less history behind it, so any 3-day dip under target means wait. Backtest
  // of 11 weeks: 55% held target the next week vs 78% for proven winners and
  // 37% for any ad set.
  earlyRecentMultiple: 1.2,
  earlyMinBlendedSales: 5,
  earlyMinTracedSales: 3,
  // Keep bar (2026-12-12, same for every client): 2.50x or better over the last
  // 7 days is making money, so it's never paused or cut, even when the client's
  // own target is far higher. The morning brief reads this number from Kado
  // (target.keepRoas), so the brief and the buttons can't disagree.
  keepRoas: 2.5,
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

/** Doing well enough to leave alone: at the keep bar over 7 days, and not under break-even. */
export function isKeeper(recentRoas: number | null, target: Pick<ClientTarget, 'breakEvenRoas'>): boolean {
  if (recentRoas === null || recentRoas < RULES.keepRoas) return false
  return target.breakEvenRoas === null || recentRoas >= target.breakEvenRoas
}

// gateSpendThreshold: the existing data-sufficiency gate's spend bar (3x the
// client's cost per purchase), used when no target CPA can be derived.
export function shouldPause(long: EntityPerf, recent: EntityPerf, target: ClientTarget, gateSpendThreshold: number): Verdict | null {
  if (target.targetRoas === null) return null
  if (long.spend < minSpend(target, RULES.pauseMinCpaMultiples, gateSpendThreshold)) return null
  // Must still be spending meaningfully - no point pausing something that's
  // effectively off already.
  if (recent.spend < (target.targetCpa ?? gateSpendThreshold / 3)) return null
  const longRoas = roasOf(long) ?? 0
  const recentRoas = roasOf(recent) ?? 0
  const bar = target.targetRoas * tolerance(target)
  if (longRoas >= bar || recentRoas >= bar) return null
  if (isKeeper(recentRoas, target)) return null
  const high =
    longRoas < target.targetRoas * 0.5 && long.spend >= minSpend(target, RULES.pauseMinCpaMultiples * 2, gateSpendThreshold * 2)
  return { confidence: high ? 'high' : 'medium', longRoas, recentRoas }
}

/** on = at target, slow = under it, wait = under half of it, unknown = too little spend to say. */
export type Pace = 'on' | 'slow' | 'wait' | 'unknown'

export function raisePace(last3: EntityPerf | null | undefined, target: ClientTarget, gateSpendThreshold: number): Pace {
  if (!last3 || target.targetRoas === null) return 'unknown'
  if (last3.spend <= 0 || last3.spend < minSpend(target, RULES.paceMinCpaMultiples, gateSpendThreshold)) return 'unknown'
  const roas = roasOf(last3) ?? 0
  if (roas >= target.targetRoas) return 'on'
  return roas < target.targetRoas * RULES.paceWaitBelow ? 'wait' : 'slow'
}

export interface BudgetVerdict extends Verdict {
  action: 'increase' | 'decrease'
  step: number // fraction of current daily budget, e.g. 0.2
  pace?: Pace // raises only: how the last 3 days look
  early?: boolean // raises only: strong 7 days, 14 days not there yet
}

export function budgetVerdict(
  long: EntityPerf, recent: EntityPerf, target: ClientTarget, gateSpendThreshold: number, last3?: EntityPerf | null
): BudgetVerdict | null {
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
    const pace = raisePace(last3, target, gateSpendThreshold)
    if (pace === 'wait') return null
    if (pace === 'slow') return { action: 'increase', step: RULES.scaleStepSlow, confidence: 'medium', longRoas, recentRoas, pace }
    const high = longRoas >= target.targetRoas * 1.5 && salesOf(long) >= 10
    return { action: 'increase', step: high ? RULES.scaleStepHigh : RULES.scaleStepMedium, confidence: high ? 'high' : 'medium', longRoas, recentRoas, pace }
  }

  // Early winner.
  if (
    longRoas < target.targetRoas * RULES.scaleLongMultiple &&
    recentRoas >= target.targetRoas * RULES.earlyRecentMultiple &&
    salesOf(recent) >= RULES.earlyMinBlendedSales &&
    recent.tracedSales >= RULES.earlyMinTracedSales
  ) {
    const pace = raisePace(last3, target, gateSpendThreshold)
    if (pace === 'slow' || pace === 'wait') return null
    return { action: 'increase', step: RULES.scaleStepSlow, confidence: 'medium', longRoas, recentRoas, pace, early: true }
  }

  // Cut back.
  if (isKeeper(recentRoas, target)) return null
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

/**
 * A winner worth making new versions of: the raise rule's 14 and 7 days, or a
 * strong 7 days. No 3-day brake: no money is added to this ad, and a winner
 * slowing down is when new versions are needed most.
 */
export function isWinningAd(long: EntityPerf, recent: EntityPerf, target: Pick<ClientTarget, 'targetRoas'>): boolean {
  const l = roasOf(long)
  const r = roasOf(recent)
  if (target.targetRoas === null || l === null || r === null) return false
  const proven =
    l >= target.targetRoas * RULES.scaleLongMultiple &&
    r >= target.targetRoas * RULES.scaleRecentMultiple &&
    salesOf(long) >= RULES.scaleMinBlendedSales &&
    long.tracedSales >= RULES.scaleMinTracedSales
  const early =
    r >= target.targetRoas * RULES.earlyRecentMultiple && salesOf(recent) >= RULES.earlyMinBlendedSales && recent.tracedSales >= RULES.earlyMinTracedSales
  return proven || early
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

// ---------- Paired shift inside one ABO campaign (2026-12-11) ----------
// Ad set A WAS doing well but is slipping (ROAS down, CPA up, last 7 days vs
// 14), while ad set B in the same campaign is climbing (ROAS holding or up,
// lower CPA) on LESS spend. Suggest cutting A and raising B, each by up to
// 20%. Each side is decided on its own, so the team can do just one.

export const PAIR_RULES = {
  declineRoasDrop: 0.85, // A's 7-day ROAS at most 85% of its 14-day ROAS
  declineCpaRise: 1.15, // and its 7-day CPA at least 15% above its 14-day CPA (or no sales)
  riseRoasEdge: 1.25, // B's 7-day ROAS at least 25% above A's
  minSalesB: 3, // B has real sales behind it (14 days, blended)
} as const

export interface PairVerdict {
  fromStep: number
  toStep: number
  confidence: 'medium' | 'high'
  a: { longRoas: number; recentRoas: number; longCpa: number | null; recentCpa: number | null; recentSpend: number }
  b: { longRoas: number; recentRoas: number; longCpa: number | null; recentCpa: number | null; recentSpend: number }
}

export function pairVerdict(
  aLong: EntityPerf, aRecent: EntityPerf, bLong: EntityPerf, bRecent: EntityPerf, target: ClientTarget, gateSpendThreshold: number,
  bLast3?: EntityPerf | null
): PairVerdict | null {
  if (target.targetRoas === null) return null
  const aL = roasOf(aLong), aR = roasOf(aRecent), bL = roasOf(bLong), bR = roasOf(bRecent)
  if (aL === null || aR === null || bL === null || bR === null) return null
  // Enough spend on A for the drop to mean something.
  if (aLong.spend < minSpend(target, RULES.pauseMinCpaMultiples, gateSpendThreshold)) return null
  if (salesOf(bLong) < PAIR_RULES.minSalesB || bRecent.spend <= 0) return null
  const aLc = cpaOf(aLong), aRc = cpaOf(aRecent), bLc = cpaOf(bLong), bRc = cpaOf(bRecent)

  const aSlipping = aR <= aL * PAIR_RULES.declineRoasDrop && (aRc === null || (aLc !== null && aRc >= aLc * PAIR_RULES.declineCpaRise))
  const bClimbing =
    bR >= bL &&
    bR >= aR * PAIR_RULES.riseRoasEdge &&
    bR >= target.targetRoas * tolerance(target) &&
    bRc !== null && (aRc === null || bRc < aRc) &&
    bRecent.spend < aRecent.spend
  if (!aSlipping || !bClimbing) return null
  const pace = raisePace(bLast3, target, gateSpendThreshold)
  if (pace === 'wait') return null

  const aBelow = aR < target.targetRoas * tolerance(target)
  const bStrong = bR >= target.targetRoas * RULES.scaleLongMultiple
  return {
    fromStep: aBelow ? RULES.reduceStep : RULES.scaleStepMedium,
    toStep: pace === 'slow' ? RULES.scaleStepSlow : bStrong ? RULES.scaleStepHigh : RULES.scaleStepMedium,
    confidence: aBelow && bStrong ? 'high' : 'medium',
    a: { longRoas: aL, recentRoas: aR, longCpa: aLc, recentCpa: aRc, recentSpend: aRecent.spend },
    b: { longRoas: bL, recentRoas: bR, longCpa: bLc, recentCpa: bRc, recentSpend: bRecent.spend },
  }
}
