import { atLeast, EffectiveRole } from '../access'
import { RULE_DEFAULTS, RuleSettings } from './defaults'
import { NO_AD_BUDGET } from './explain'
import type { EtDate } from '../metrics/etDate'

// Client budget math (spec 2026-12-14). Pure. The monthly ad budget
// (clients.monthly_budget_target) sets the headroom, and headroom drives how
// much a raise can add. Raises that don't fit still show, with Shift / Raise
// the monthly budget and do it / Dismiss. A new ad set needs
// ads x 2 x CPA / 7 per day for 7 days, funded in order from headroom, freed
// money, shifts (20%, 72h cooldown, never from winners), then added budget;
// nothing launches underfunded.

const round2 = (n: number) => Math.round(n * 100) / 100

/** Days in the ET month of d. */
export function daysInMonth(d: EtDate): number {
  const [y, m] = d.split('-').map(Number)
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

export interface HeadroomInputs {
  monthlyBudget: number | null
  /** Ad spend this month through ET yesterday. */
  spentMtd: number
  /** Live daily budgets added up (lib/metrics getAccountRunRate). */
  runRateDaily: number
  today: EtDate
}

export type Pacing = 'over' | 'under' | 'on_track'

export interface Headroom {
  known: boolean
  /** "No ad budget set in Settings" when unknown. */
  message: string | null
  monthlyBudget: number | null
  spentMtd: number
  runRateDaily: number
  /** Days left in the month, today included. */
  daysLeft: number
  projectedMonth: number
  /** Monthly budget minus the projection (negative = over). */
  remaining: number | null
  /** What could be added per day for the rest of the month and still land on budget. */
  headroomDaily: number | null
  pacing: Pacing | null
}

/** Pacing band: within 5% of the monthly budget is on track (same as the Budget Pacing card). */
export const PACING_BAND = 0.05

export function headroom(i: HeadroomInputs): Headroom {
  const dim = daysInMonth(i.today)
  const day = Number(i.today.slice(8, 10))
  const daysLeft = dim - day + 1
  const projectedMonth = round2(i.spentMtd + i.runRateDaily * daysLeft)
  if (i.monthlyBudget === null || !(i.monthlyBudget > 0)) {
    return { known: false, message: NO_AD_BUDGET, monthlyBudget: null, spentMtd: i.spentMtd, runRateDaily: i.runRateDaily, daysLeft, projectedMonth, remaining: null, headroomDaily: null, pacing: null }
  }
  const remaining = round2(i.monthlyBudget - projectedMonth)
  const pacing: Pacing =
    projectedMonth > i.monthlyBudget * (1 + PACING_BAND) ? 'over' : projectedMonth < i.monthlyBudget * (1 - PACING_BAND) ? 'under' : 'on_track'
  return {
    known: true,
    message: null,
    monthlyBudget: i.monthlyBudget,
    spentMtd: i.spentMtd,
    runRateDaily: i.runRateDaily,
    daysLeft,
    projectedMonth,
    remaining,
    headroomDaily: round2(remaining / daysLeft),
    pacing,
  }
}

export type RaiseOption = 'approve' | 'shift' | 'raise_monthly_budget' | 'dismiss'

export interface RaiseFit {
  /** null when no monthly budget is set (can't check). */
  fits: boolean | null
  increaseDaily: number
  headroomDaily: number | null
  /** How much more per day the raise needs than the headroom has. */
  shortByDaily: number
  options: RaiseOption[]
  note: string | null
}

/** Does a raise of `increaseDaily` fit the headroom? Raises that don't fit still show. */
export function fitRaise(increaseDaily: number, h: Headroom): RaiseFit {
  if (!h.known || h.headroomDaily === null) {
    return { fits: null, increaseDaily, headroomDaily: null, shortByDaily: 0, options: ['approve', 'dismiss'], note: NO_AD_BUDGET }
  }
  const room = Math.max(0, h.headroomDaily)
  if (increaseDaily <= room + 0.005) {
    return { fits: true, increaseDaily, headroomDaily: h.headroomDaily, shortByDaily: 0, options: ['approve', 'dismiss'], note: null }
  }
  return {
    fits: false,
    increaseDaily,
    headroomDaily: h.headroomDaily,
    shortByDaily: round2(increaseDaily - room),
    options: ['shift', 'raise_monthly_budget', 'dismiss'],
    note: `Needs $${round2(increaseDaily - room).toFixed(2)}/day more than the monthly budget has left.`,
  }
}

type BudgetSettings = Pick<RuleSettings, 'newAdsetCpaMultiple' | 'newAdsetTestDays' | 'minAdsPerAdset' | 'maxChangePct' | 'cooldownHours' | 'consolidateWeeklyPurchases'>

export interface Needed {
  ads: number
  perDay: number
  days: number
  total: number
}

/** A new ad set needs ads x 2 x CPA over 7 days: ads x 2 x CPA / 7 per day, rounded up to whole dollars. */
export function neededForNewAdset(ads: number, targetCpa: number, s: BudgetSettings = RULE_DEFAULTS, days: number = s.newAdsetTestDays): Needed {
  const total = ads * s.newAdsetCpaMultiple * targetCpa
  const perDay = Math.ceil(total / days)
  return { ads, perDay, days, total: perDay * days }
}

export interface ShiftSource {
  id: string
  name: string
  daily: number
  isWinner: boolean
  /** Hours since its last budget change (null = none on record). */
  hoursSinceChange: number | null
  /** In Learning today (rulebook verdict): never a source. */
  learning?: boolean
  /**
   * Today's rulebook verdict when it is a loser (2026-12-16). turn_off and
   * pause give the whole daily budget (the object is paused); cut gives its
   * cut amount (daily minus cutTo).
   */
  loser?: { action: 'turn_off' | 'pause' | 'cut'; cutTo: number | null } | null
  /** Its CPA on the verdict's window (null = no sales), for the order and the card. */
  cpa?: number | null
}

export interface FundingStep {
  kind: 'headroom' | 'freed' | 'shift' | 'add_budget'
  id?: string
  name?: string
  amountDaily: number
  /** Shifts only: what pressing the button does in Meta. */
  move?: 'pause' | 'cut'
  /** Shifts only: the source's daily budget now and after the move. */
  fromDaily?: number
  toDaily?: number
  cpa?: number | null
  loser?: boolean
}

/** Shift order (2026-12-16): losers first, worst CPA vs target first (no sales = worst), then the rest by size. */
export function orderShiftSources(sources: ShiftSource[], targetCpa: number): ShiftSource[] {
  const ratio = (s: ShiftSource) => (s.cpa === null || s.cpa === undefined ? Infinity : s.cpa / targetCpa)
  const losers = sources.filter((s) => s.loser).sort((a, b) => ratio(b) - ratio(a) || b.daily - a.daily)
  const rest = sources.filter((s) => !s.loser).sort((a, b) => b.daily - a.daily)
  return [...losers, ...rest]
}

/** What one source can give per day: a turn_off/pause loser all of it, a cut loser its cut, anyone else 20%. */
export function shiftAmount(src: ShiftSource, s: BudgetSettings = RULE_DEFAULTS): { amount: number; move: 'pause' | 'cut' } {
  if (src.loser?.action === 'turn_off' || src.loser?.action === 'pause') return { amount: round2(src.daily), move: 'pause' }
  if (src.loser?.action === 'cut' && src.loser.cutTo !== null && src.loser.cutTo < src.daily) return { amount: round2(src.daily - src.loser.cutTo), move: 'cut' }
  return { amount: round2(src.daily * s.maxChangePct), move: 'cut' }
}

export type FundingOption = 'approve' | 'add_budget_instead' | 'raise_monthly_budget' | 'fewer_ads' | 'longer_test' | 'dismiss'

export interface FundingPlan {
  needed: Needed
  steps: FundingStep[]
  /** Covered from headroom, freed money and shifts (before any added budget). */
  coveredDaily: number
  /** The added budget the plan still needs (0 when fully funded). */
  gapDaily: number
  fullyFunded: boolean
  /**
   * Headroom plus money already freed covers it (2026-12-16). Shifts only
   * count once a person has moved the money, so this is what a build needs.
   */
  fundedNow: boolean
  /** Never launch underfunded: same as fundedNow. */
  canLaunch: boolean
  options: FundingOption[]
  /** Gap options: the most ads the covered money tests (at least 2), or null. */
  fewerAds: number | null
  /** Gap options: days the full test takes on the covered money, or null. */
  longerTestDays: number | null
}

export interface FundingInputs {
  ads: number
  targetCpa: number
  /** Headroom per day (null or negative = none). */
  headroomDaily: number | null
  /** Money already freed today (paused or cut objects). */
  freed: Array<{ id: string; name: string; daily: number }>
  shiftSources: ShiftSource[]
  settings?: BudgetSettings
  /** Per day to cover when more than the rule's minimum (the ad set's own daily budget). */
  requiredDaily?: number | null
}

/** The funding plan for a new ad set (also used by the weekly plan's check). */
export function fundingPlan(i: FundingInputs): FundingPlan {
  const s = i.settings ?? RULE_DEFAULTS
  const needed = neededForNewAdset(i.ads, i.targetCpa, s)
  const required = Math.max(needed.perDay, i.requiredDaily ?? 0)
  let left = required
  const steps: FundingStep[] = []
  const take = (step: Omit<FundingStep, 'amountDaily'>, available: number) => {
    if (left <= 0.005 || available <= 0) return
    const amt = round2(Math.min(left, available))
    steps.push({ ...step, amountDaily: amt })
    left = round2(left - amt)
  }
  take({ kind: 'headroom' }, Math.max(0, i.headroomDaily ?? 0))
  for (const f of i.freed) take({ kind: 'freed', id: f.id, name: f.name }, f.daily)
  const fundedNow = left <= 0.005
  for (const src of orderShiftSources(i.shiftSources, i.targetCpa)) {
    if (src.isWinner || src.learning) continue
    if (src.hoursSinceChange !== null && src.hoursSinceChange < s.cooldownHours) continue
    if (left <= 0.005) break
    const { amount, move } = shiftAmount(src, s)
    if (amount <= 0) continue
    // A pause moves the whole budget; a cut moves only what's still needed.
    const moved = move === 'pause' ? amount : round2(Math.min(left, amount))
    steps.push({ kind: 'shift', id: src.id, name: src.name, amountDaily: moved, move, fromDaily: round2(src.daily), toDaily: move === 'pause' ? 0 : round2(src.daily - moved), cpa: src.cpa ?? null, loser: !!src.loser })
    left = round2(Math.max(0, left - moved))
  }
  const covered = round2(required - left)
  const gap = left
  if (gap > 0.005) steps.push({ kind: 'add_budget', amountDaily: gap })
  const fullyFunded = gap <= 0.005

  let fewerAds: number | null = null
  let longerTestDays: number | null = null
  if (!fullyFunded) {
    for (let n = i.ads - 1; n >= s.minAdsPerAdset; n--) {
      if (Math.max(neededForNewAdset(n, i.targetCpa, s).perDay, i.requiredDaily ?? 0) <= covered + 0.005) {
        fewerAds = n
        break
      }
    }
    if (covered > 0) {
      const days = Math.ceil((i.ads * s.newAdsetCpaMultiple * i.targetCpa) / covered)
      longerTestDays = days > needed.days ? days : null
    }
  }
  return {
    needed,
    steps,
    coveredDaily: covered,
    gapDaily: fullyFunded ? 0 : gap,
    fullyFunded,
    fundedNow,
    canLaunch: fundedNow,
    options: fullyFunded ? ['approve', 'add_budget_instead'] : ['raise_monthly_budget', 'fewer_ads', 'longer_test', 'dismiss'],
    fewerAds,
    longerTestDays,
  }
}

/** Only admins and account leads (and the owner) raise the monthly budget. */
export function monthlyBudgetRaise(role: EffectiveRole | null): { allowed: boolean; message: string | null; pingAccountLead: boolean } {
  if (atLeast(role, 'account_lead')) return { allowed: true, message: null, pingAccountLead: false }
  return {
    allowed: false,
    message: 'Ask an account lead to raise the monthly ad budget. I pinged them here.',
    pingAccountLead: role !== null,
  }
}

export interface Consolidation {
  suggest: boolean
  /** Per ad set per day to get ~50 purchases a week: target CPA x 50 / 7. */
  perAdsetDaily: number
  /** How many ad sets the daily budget can fund at that level (at least 1). */
  maxAdsets: number
  message: string | null
}

/** Small budgets: suggest consolidating when the daily budget can't fund every ad set at target CPA x 50 / 7. */
export function consolidationAdvice(dailyBudget: number, targetCpa: number, adsetCount: number, s: BudgetSettings = RULE_DEFAULTS): Consolidation {
  const perAdsetDaily = round2((targetCpa * s.consolidateWeeklyPurchases) / 7)
  const maxAdsets = Math.max(1, Math.floor(dailyBudget / perAdsetDaily))
  const suggest = adsetCount > maxAdsets
  return {
    suggest,
    perAdsetDaily,
    maxAdsets,
    message: suggest
      ? `$${dailyBudget.toFixed(0)}/day can fund ${maxAdsets} ad set${maxAdsets === 1 ? '' : 's'} at $${perAdsetDaily.toFixed(0)}/day (target CPA x ${s.consolidateWeeklyPurchases} / 7). Consider combining the ${adsetCount} ad sets.`
      : null,
  }
}

