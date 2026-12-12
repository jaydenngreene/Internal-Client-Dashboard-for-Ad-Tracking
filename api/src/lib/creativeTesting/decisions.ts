// Creative testing, Step 6 (2026-12-11): kill, watch and graduate. Judged
// weekly, the day before the new batch launches, once an ad has spent 2x
// target CPA (1x for the early kill).

export type Verdict = 'pending' | 'early_kill' | 'kill' | 'watch' | 'winner' | 'unread'

export interface AdResult {
  spend: number
  purchases: number
  revenue: number
  impressions: number
  linkClicks: number
  addToCarts: number
  /** Date the ad was first marked Watch, if it was. */
  watchSince: string | null
  /** Launch date, for volume mode's end-of-week "unread" call. */
  launchDate?: string | null
  /** The last 3 days only: a winner must still be hitting the bar now. */
  recent?: { spend: number; purchases: number; revenue: number }
}

export interface Bar {
  targetCpa: number
  targetRoas: number | null
  /** Median link CTR (%) across this client's test ads with enough spend. */
  medianLinkCtr: number | null
  today: string
  mode?: 'standard' | 'volume'
}

/** A test ad set runs 7 days; volume mode calls under-spent ads after that. */
export const TEST_DAYS = 7

export const WATCH_DAYS = 3
export const EARLY_KILL_CTR_GAP = 0.3 // 30% below the median
export const KILL_CPA_OVER = 0.5 // 50% over target
export const WATCH_CPA_OVER = 0.2 // 20% over target
/** Purchases a winner needs (2026-12-11, Jayden: 2 can be luck). */
export const MIN_WINNER_PURCHASES = 3
/** Days in the "still hitting it now" check. */
export const RECENT_DAYS = 3

export const linkCtr = (r: Pick<AdResult, 'linkClicks' | 'impressions'>) => (r.impressions > 0 ? (r.linkClicks / r.impressions) * 100 : null)

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000)

export interface Decision {
  verdict: Verdict
  reason: string
}

export function judge(r: AdResult, bar: Bar): Decision {
  const cpa = r.purchases > 0 ? r.spend / r.purchases : null
  const roas = r.spend > 0 ? r.revenue / r.spend : null
  const ctr = linkCtr(r)
  const median = bar.medianLinkCtr
  const money = (n: number) => `$${n.toFixed(2)}`
  const ctrText = ctr === null ? 'no link CTR' : `link CTR ${ctr.toFixed(2)}%${median ? ` vs median ${median.toFixed(2)}%` : ''}`

  // Volume mode: Meta chose where the spend went. Once the week is over, an
  // ad that never reached 2x target CPA wasn't tested, so it's unread, not a
  // loser (same idea as starved ads in the morning brief).
  const weekOver = bar.mode === 'volume' && !!r.launchDate && daysBetween(r.launchDate, bar.today) >= TEST_DAYS
  const unread = (): Decision => ({
    verdict: 'unread',
    reason: `Meta gave it ${money(r.spend)} in its week (under 2x target CPA, ${money(2 * bar.targetCpa)}), with ${r.purchases} purchase(s). Not tested, so not a loser. Can be relaunched once.`,
  })

  if (r.spend < bar.targetCpa) {
    if (weekOver) return unread()
    return { verdict: 'pending', reason: `Spent ${money(r.spend)}, under 1x target CPA (${money(bar.targetCpa)}).` }
  }

  if (r.addToCarts === 0 && r.purchases === 0 && ctr !== null && median && ctr <= median * (1 - EARLY_KILL_CTR_GAP)) {
    return { verdict: 'early_kill', reason: `Spent ${money(r.spend)} with no add to cart and ${ctrText} (30%+ below).` }
  }
  if (r.spend < 2 * bar.targetCpa) {
    if (weekOver) return unread()
    return { verdict: 'pending', reason: `Spent ${money(r.spend)}, under 2x target CPA (${money(2 * bar.targetCpa)}).` }
  }

  const hitsCpa = cpa !== null && cpa <= bar.targetCpa
  const hitsRoas = bar.targetRoas !== null && roas !== null && roas >= bar.targetRoas
  if (r.purchases >= MIN_WINNER_PURCHASES && (hitsCpa || hitsRoas)) {
    // Started hot but fading? With enough recent spend to read (1x target
    // CPA), the last 3 days must still hit the bar, or it stays on Watch.
    const rec = r.recent
    if (rec && rec.spend >= bar.targetCpa) {
      const recCpa = rec.purchases > 0 ? rec.spend / rec.purchases : null
      const recRoas = rec.spend > 0 ? rec.revenue / rec.spend : null
      const recHits = (recCpa !== null && recCpa <= bar.targetCpa) || (bar.targetRoas !== null && recRoas !== null && recRoas >= bar.targetRoas)
      if (!recHits) {
        if (r.watchSince && daysBetween(r.watchSince, bar.today) >= WATCH_DAYS) {
          return { verdict: 'kill', reason: `Started strong (${r.purchases} purchases at ${money(cpa!)} CPA) but the last ${RECENT_DAYS} days kept missing: ${money(rec.spend)} spent, ${rec.purchases} purchase(s)${recRoas !== null ? `, ${recRoas.toFixed(2)} ROAS` : ''}.` }
        }
        return {
          verdict: 'watch',
          reason: `Overall ${r.purchases} purchases at ${money(cpa!)} CPA${roas !== null ? ` (${roas.toFixed(2)} ROAS)` : ''}, but the last ${RECENT_DAYS} days slipped: ${money(rec.spend)} spent, ${rec.purchases} purchase(s)${recRoas !== null ? `, ${recRoas.toFixed(2)} ROAS` : ''}. Winner only if it holds up; decide in ${WATCH_DAYS} days.`,
        }
      }
    }
    return { verdict: 'winner', reason: `${r.purchases} purchases at ${money(cpa!)} CPA${roas !== null ? ` (${roas.toFixed(2)} ROAS)` : ''} on ${money(r.spend)} spend, and still hitting it in the last ${RECENT_DAYS} days.` }
  }
  if (r.purchases === 0) return { verdict: 'kill', reason: `Spent ${money(r.spend)} (2x+ target CPA) with 0 purchases.` }
  if (cpa! > bar.targetCpa * (1 + KILL_CPA_OVER)) {
    return { verdict: 'kill', reason: `CPA ${money(cpa!)} is more than 50% over target (${money(bar.targetCpa)}) after 2x spend.` }
  }

  // Close but not a winner yet: 3 more days, then Winner or Kill.
  if (r.watchSince && daysBetween(r.watchSince, bar.today) >= WATCH_DAYS) {
    return { verdict: 'kill', reason: `Watched ${WATCH_DAYS} days and still not a winner: CPA ${money(cpa!)}, ${r.purchases} purchase(s), ${ctrText}.` }
  }
  const nearTarget = cpa! <= bar.targetCpa * (1 + WATCH_CPA_OVER)
  const aboveMedian = ctr !== null && median !== null && ctr > median
  return {
    verdict: 'watch',
    reason: `CPA ${money(cpa!)} vs target ${money(bar.targetCpa)} with ${r.purchases} purchase(s), ${ctrText}. ${nearTarget && aboveMedian ? 'Within 20% with above-median CTR.' : 'Borderline.'} Decide in ${WATCH_DAYS} days.`,
  }
}

export function median(values: number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return null
  const mid = Math.floor(v.length / 2)
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

// Step 2 angle statuses.
export type AngleStatus = 'untested' | 'testing' | 'proven' | 'retired'
export const REVISIT_AFTER_DAYS = 90

/**
 * Next status from the angle's judged weekly batches, oldest first.
 * New angles get 2 weeks: a winner makes them Proven, none retires them.
 * A Proven angle retires after 2 weeks in a row with no winner.
 * A week where none of the angle's ads got a real read (read: false, volume
 * mode) doesn't count either way.
 */
export function nextAngleStatus(status: AngleStatus, allWeeks: { winners: number; read?: boolean }[]): AngleStatus {
  const weeks = allWeeks.filter((w) => w.read !== false)
  if (status === 'retired' || status === 'untested') return status
  if (status === 'testing') {
    if (weeks.slice(0, 2).some((w) => w.winners > 0)) return 'proven'
    return weeks.length >= 2 ? 'retired' : 'testing'
  }
  const last2 = weeks.slice(-2)
  return last2.length === 2 && last2.every((w) => w.winners === 0) ? 'retired' : 'proven'
}
