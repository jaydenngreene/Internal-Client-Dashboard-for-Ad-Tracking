// Creative testing, Step 1 (2026-12-11): monthly ad volume from test budget
// and target CPA. Every ad needs about 2x target CPA of spend for a fair read,
// so volume is whatever the test budget can fund at that rate.

export const WEEKS_PER_MONTH = 4.33
export const MIN_ADS_PER_ADSET = 3
export const MAX_ADS_PER_ADSET = 5 // Meta's Creative Testing limit
export const MIN_SLOTS = 2
export const MAX_SLOTS = 4
export const MAX_SLOTS_HIGH_VOLUME = 6 // above 20 ads a week
export const MIN_WEEKLY_CAPACITY = MIN_SLOTS * MIN_ADS_PER_ADSET // 6
export const DEFAULT_TEST_SHARE = 0.25 // of total spend, when no test budget is set
export const DAYS_PER_MONTH = 30.4
/**
 * Fewer angles on small budgets (2026-12-11, Jayden): under about $100/day of
 * test budget, a week tests 2 to 3 angles instead of up to 4 (or 6), so each
 * angle still gets enough spend for a fair read.
 */
export const SMALL_BUDGET_DAILY = 100
export const MAX_SLOTS_SMALL_BUDGET = 3

export interface WeeklyPlan {
  slots: number
  adsPerAdset: number
  total: number
}

/**
 * standard: the spec as written. Every ad gets about 2x target CPA, so volume
 * is what the budget can fully judge (weekly, or every two weeks if too low).
 * volume (2026-12-11, for low-spend clients): launch about 2x what the budget
 * can fully judge, every week, and let Meta pick which ads get the spend. Ads
 * Meta spends on are judged as usual; ads it ignores are "unread", not losers.
 */
export type TestMode = 'standard' | 'volume'
export const VOLUME_MULTIPLIER = 2
/** Below this, an ad set can't buy enough signal to be worth splitting further. */
export const MIN_ADSET_DAILY = 5

export interface MonthlyPlan {
  mode: TestMode
  testBudget: number
  targetCpa: number
  spendPerAd: number
  /** Ads the budget can fully judge (2x target CPA each). */
  adsPerMonth: number
  /** Ads launched per month: adsPerMonth in standard, about 2x in volume. */
  launchPerMonth: number
  weeklyCapacity: number
  /** Null when the budget is too low for weekly testing. */
  weekly: WeeklyPlan | null
  /** Daily budget for one ad set of the weekly plan's size. */
  adsetDailyBudget: number | null
  /** Most angle slots a week can test, and the one-line reason (shown with the plan). */
  maxSlots: number
  angleRule: AngleRule
  tooLow: null | {
    /** Budget needed for 2 angles x 3 ads every week. */
    budgetFor2x3Weekly: number
    /** The fallback: 2 angles x 3 ads every two weeks. */
    biweekly: WeeklyPlan
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100

export interface AngleRule {
  /** Test budget per day (monthly budget / 30.4). */
  dailyTestBudget: number
  /** Under SMALL_BUDGET_DAILY: 2 to 3 angles a week. */
  small: boolean
  maxSlots: number
  /** One plain line for the plan output. */
  reason: string
}

/** Normal slot limit for a week's capacity: 4, or 6 above 20 ads a week. */
export const normalMaxSlots = (capacity: number) => (capacity > 20 ? MAX_SLOTS_HIGH_VOLUME : MAX_SLOTS)

/** How many angles a week can test, from the daily test budget. */
export function angleRule(testBudget: number, capacity: number): AngleRule {
  const daily = round2(testBudget / DAYS_PER_MONTH)
  const normal = normalMaxSlots(capacity)
  const money = `$${Math.round(daily)}/day`
  if (daily < SMALL_BUDGET_DAILY) {
    return {
      dailyTestBudget: daily,
      small: true,
      maxSlots: MAX_SLOTS_SMALL_BUDGET,
      reason: `Test budget is ${money}, under $${SMALL_BUDGET_DAILY}/day, so each week tests 2 to 3 angles instead of up to ${normal}. Fewer angles means each one gets enough spend for a fair read.`,
    }
  }
  return {
    dailyTestBudget: daily,
    small: false,
    maxSlots: normal,
    reason: `Test budget is ${money}, so each week can test up to ${normal} angles.`,
  }
}

/** Weekly capacity to slots x ads: fill angle slots first, then ads per ad set. */
export function weeklyPlan(capacity: number, slotCap?: number): WeeklyPlan | null {
  if (capacity < MIN_WEEKLY_CAPACITY) return null
  const maxSlots = Math.min(normalMaxSlots(capacity), slotCap ?? Infinity)
  const slots = Math.max(MIN_SLOTS, Math.min(maxSlots, Math.floor(capacity / MIN_ADS_PER_ADSET)))
  const adsPerAdset = Math.min(MAX_ADS_PER_ADSET, Math.floor(capacity / slots))
  return { slots, adsPerAdset, total: slots * adsPerAdset }
}

export function adsetDailyBudget(adsInAdset: number, targetCpa: number): number {
  return round2((adsInAdset * 2 * targetCpa) / 7)
}

export function monthlyPlan(testBudget: number, targetCpa: number, mode: TestMode = 'standard'): MonthlyPlan {
  if (!(testBudget > 0) || !(targetCpa > 0)) throw new Error('test budget and target CPA must be positive')
  const spendPerAd = 2 * targetCpa
  const adsPerMonth = Math.floor(testBudget / spendPerAd)

  if (mode === 'volume' && adsPerMonth >= MIN_ADS_PER_ADSET) {
    const launchPerMonth = adsPerMonth * VOLUME_MULTIPLIER
    const capacity = Math.max(MIN_WEEKLY_CAPACITY, Math.round(launchPerMonth / WEEKS_PER_MONTH))
    const daily = testBudget / DAYS_PER_MONTH
    const rule = angleRule(testBudget, capacity)
    let weekly = weeklyPlan(capacity, rule.maxSlots)!
    // Every ad set keeps at least MIN_ADSET_DAILY: fewer angle slots first.
    while (weekly.slots > MIN_SLOTS && daily / weekly.slots < MIN_ADSET_DAILY) {
      const slots = weekly.slots - 1
      const ads = Math.min(MAX_ADS_PER_ADSET, Math.floor(capacity / slots))
      weekly = { slots, adsPerAdset: ads, total: slots * ads }
    }
    if (daily / weekly.slots >= MIN_ADSET_DAILY) {
      return {
        mode,
        testBudget,
        targetCpa,
        spendPerAd,
        adsPerMonth,
        launchPerMonth: Math.round(weekly.total * WEEKS_PER_MONTH),
        weeklyCapacity: capacity,
        weekly,
        // The whole test budget, split evenly across the week's ad sets.
        adsetDailyBudget: round2(daily / weekly.slots),
        maxSlots: rule.maxSlots,
        angleRule: rule,
        tooLow: null,
      }
    }
    // Too small even for volume mode: fall through to the standard plan.
  }

  const weeklyCapacity = Math.floor(adsPerMonth / WEEKS_PER_MONTH)
  const rule = angleRule(testBudget, weeklyCapacity)
  const weekly = weeklyPlan(weeklyCapacity, rule.maxSlots)
  return {
    mode: 'standard',
    launchPerMonth: adsPerMonth,
    testBudget,
    targetCpa,
    spendPerAd,
    adsPerMonth,
    weeklyCapacity,
    weekly,
    adsetDailyBudget: weekly ? adsetDailyBudget(weekly.adsPerAdset, targetCpa) : null,
    maxSlots: rule.maxSlots,
    angleRule: rule,
    tooLow: weekly
      ? null
      : {
          budgetFor2x3Weekly: Math.ceil(MIN_WEEKLY_CAPACITY * WEEKS_PER_MONTH * 2 * targetCpa),
          biweekly: { slots: MIN_SLOTS, adsPerAdset: MIN_ADS_PER_ADSET, total: MIN_WEEKLY_CAPACITY },
        },
  }
}

export interface PlanInputs {
  /** The client's goal CPA from settings (or Kado's target). */
  goalCpa: number | null
  /** Actual CPA over the last 30 days, and whether 30+ days of purchase data exist. */
  actualCpa30d: number | null
  hasThirtyDaysOfData: boolean
  /** Test budget from settings, if set. */
  testBudget: number | null
  /**
   * Current daily spend rate (average of the last 3 complete days), for the 25%
   * default. 3 days, not 30, so a client that just scaled spend up or down
   * gets a test budget that matches what it spends now.
   */
  dailySpendRecent: number | null
}

export interface ResolvedInputs {
  targetCpa: number | null
  testBudget: number | null
  /** Plain-language notes on every assumption made, shown with the math. */
  notes: string[]
}

// Step 1 inputs (changed 2026-12-11, user preference): the real 30-day CPA
// wins whenever there are 30+ days of data, higher or lower than the typed
// target. The typed target is the fallback for newer accounts. The test
// budget defaults to 25% of total spend.
export function resolveInputs(i: PlanInputs): ResolvedInputs {
  const notes: string[] = []
  const typed = i.goalCpa && i.goalCpa > 0 ? i.goalCpa : null
  let targetCpa = typed
  if (i.hasThirtyDaysOfData && i.actualCpa30d && i.actualCpa30d > 0) {
    targetCpa = i.actualCpa30d
    notes.push(
      typed && Math.abs(typed - i.actualCpa30d) >= 0.01
        ? `Uses the real 30-day CPA ($${i.actualCpa30d.toFixed(2)}), not the typed target ($${typed.toFixed(2)}). The typed target is only used without 30 days of data.`
        : `Uses the real 30-day CPA ($${i.actualCpa30d.toFixed(2)}).`
    )
  } else if (typed) {
    notes.push(`Not 30 days of data yet, so this uses the typed target CPA ($${typed.toFixed(2)}).`)
  }
  let testBudget = i.testBudget && i.testBudget > 0 ? i.testBudget : null
  if (!testBudget && i.dailySpendRecent && i.dailySpendRecent > 0) {
    const monthly = i.dailySpendRecent * DAYS_PER_MONTH
    testBudget = Math.round(monthly * DEFAULT_TEST_SHARE)
    notes.push(
      `No test budget set, so this assumes 25% of the current spend rate: $${Math.round(i.dailySpendRecent)}/day over the last 3 days, about $${Math.round(monthly)}/month.`
    )
  }
  if (!targetCpa) notes.push('No target CPA: set one in Kado (Creative testing settings).')
  if (!testBudget) notes.push('No test budget and no spend history: set one in Kado (Creative testing settings).')
  return { targetCpa: targetCpa ? round2(targetCpa) : null, testBudget, notes }
}
