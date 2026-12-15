// The old recommendation rules (shouldPause, budgetVerdict, pairVerdict,
// isWinningAd, the keep bar and the 3-day pace) were replaced by the one
// rulebook on 2026-12-14: lib/rulebook. Only the outcome score stays here.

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
