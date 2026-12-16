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
/** Iteration ads (new hooks on a proven ad's image) in one week's iteration ad set, per audience. */
export const MAX_ITERATION_ADS = 6
export const MIN_ITERATION_ADS = 2
/** Hooks per source ad: 2 to 3 (iterate.ts). */
export const ITERATIONS_PER_SOURCE = 3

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
  /** Most angle slots a week can test, and the one-line reason from the math (shown with the plan). */
  maxSlots: number
  angleRule: AngleRule
  /** Test budget left for unique concepts once this week's iterations are paid for. */
  uniqueTestBudget: number
  /** This week's iteration ad set: its own ad set, paid for before the unique slots are sized. */
  iterations: IterationPlan
  /** One line: "Iterations: 3 ads, $25.71/day. Unique tests: 4 angles x 3 ads ..." */
  summary: string
  tooLow: null | {
    /** Budget needed for 2 angles x 3 ads every week. */
    budgetFor2x3Weekly: number
    /** The fallback: 2 angles x 3 ads every two weeks. */
    biweekly: WeeklyPlan
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100

export interface AngleRule {
  /** Test budget per day (monthly budget / 30.4) that sizes the unique slots. */
  dailyTestBudget: number
  maxSlots: number
  /** One plain line from the math, for the plan output. */
  reason: string
}

export interface IterationPlan {
  /** Iteration ads the iterate list asks for (2-3 hooks per source ad, capped at MAX_ITERATION_ADS). */
  wanted: number
  /** Iteration ads that fit this week; 0 when none are due or they wait. */
  ads: number
  /** Daily budget of the iteration ad set: each ad gets 2x target CPA over the week, like any test ad. */
  dailyBudget: number
  /** True when iterations are due but the budget can't cover them plus the minimum unique test. */
  waiting: boolean
  reason: string
}

/** Normal slot limit for a week's capacity: 4, or 6 above 20 ads a week. */
export const normalMaxSlots = (capacity: number) => (capacity > 20 ? MAX_SLOTS_HIGH_VOLUME : MAX_SLOTS)

export const money = (n: number) => (Number.isInteger(round2(n)) ? `$${round2(n)}` : `$${n.toFixed(2)}`)

/**
 * How many angles a week tests, from the budget and target CPA only: each ad
 * needs 2x target CPA, so the budget reads so many ads a week, split into
 * angle slots of 3 to 5 ads.
 */
export function angleRule(testBudget: number, targetCpa: number, capacity: number, weekly: WeeklyPlan | null, mode: TestMode = 'standard'): AngleRule {
  const daily = round2(testBudget / DAYS_PER_MONTH)
  const maxSlots = normalMaxSlots(capacity)
  const head = `$${Math.round(daily)}/day at a ${money(targetCpa)} target CPA`
  let reason: string
  if (!weekly) {
    reason = `${head} reads ${capacity} ads a week, under the ${MIN_WEEKLY_CAPACITY} a weekly batch needs, so ${MIN_SLOTS} angles of ${MIN_ADS_PER_ADSET} ads every two weeks.`
  } else if (mode === 'volume') {
    reason = `${head} fully reads ${Math.floor(testBudget / (2 * targetCpa))} ads a month; volume mode launches about twice that, ${capacity} ads a week, so ${weekly.slots} angles of ${weekly.adsPerAdset} ads.`
  } else {
    reason = `${head} reads ${capacity} ads a week, so ${weekly.slots} angles of ${weekly.adsPerAdset} ads.`
  }
  return { dailyTestBudget: daily, maxSlots, reason }
}

/** Weekly capacity to slots x ads: fill angle slots first, then ads per ad set. */
export function weeklyPlan(capacity: number): WeeklyPlan | null {
  if (capacity < MIN_WEEKLY_CAPACITY) return null
  const maxSlots = normalMaxSlots(capacity)
  const slots = Math.max(MIN_SLOTS, Math.min(maxSlots, Math.floor(capacity / MIN_ADS_PER_ADSET)))
  const adsPerAdset = Math.min(MAX_ADS_PER_ADSET, Math.floor(capacity / slots))
  return { slots, adsPerAdset, total: slots * adsPerAdset }
}

export function adsetDailyBudget(adsInAdset: number, targetCpa: number): number {
  return round2((adsInAdset * 2 * targetCpa) / 7)
}

type UniquePlan = Omit<MonthlyPlan, 'uniqueTestBudget' | 'iterations' | 'summary'>

/** The unique-concept plan for a budget: the Step 1 math, nothing else. */
function uniquePlan(testBudget: number, targetCpa: number, mode: TestMode): UniquePlan {
  const spendPerAd = 2 * targetCpa
  const adsPerMonth = Math.floor(testBudget / spendPerAd)

  if (mode === 'volume' && adsPerMonth >= MIN_ADS_PER_ADSET) {
    const launchPerMonth = adsPerMonth * VOLUME_MULTIPLIER
    const capacity = Math.max(MIN_WEEKLY_CAPACITY, Math.round(launchPerMonth / WEEKS_PER_MONTH))
    const daily = testBudget / DAYS_PER_MONTH
    let weekly = weeklyPlan(capacity)!
    // Every ad set keeps at least MIN_ADSET_DAILY: fewer angle slots first.
    while (weekly.slots > MIN_SLOTS && daily / weekly.slots < MIN_ADSET_DAILY) {
      const slots = weekly.slots - 1
      const ads = Math.min(MAX_ADS_PER_ADSET, Math.floor(capacity / slots))
      weekly = { slots, adsPerAdset: ads, total: slots * ads }
    }
    if (daily / weekly.slots >= MIN_ADSET_DAILY) {
      const rule = angleRule(testBudget, targetCpa, capacity, weekly, 'volume')
      return {
        mode,
        testBudget,
        targetCpa,
        spendPerAd,
        adsPerMonth,
        launchPerMonth: Math.round(weekly.total * WEEKS_PER_MONTH),
        weeklyCapacity: capacity,
        weekly,
        // The whole unique test budget, split evenly across the week's ad sets.
        adsetDailyBudget: round2(daily / weekly.slots),
        maxSlots: rule.maxSlots,
        angleRule: rule,
        tooLow: null,
      }
    }
    // Too small even for volume mode: fall through to the standard plan.
  }

  const weeklyCapacity = Math.floor(adsPerMonth / WEEKS_PER_MONTH)
  const weekly = weeklyPlan(weeklyCapacity)
  const rule = angleRule(testBudget, targetCpa, weeklyCapacity, weekly)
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

/** Iteration ads wanted for this many source ads on the iterate list: 3 hooks each, capped. */
export const iterationAdsWanted = (sources: number) => Math.min(MAX_ITERATION_ADS, Math.max(0, sources) * ITERATIONS_PER_SOURCE)

function uniqueLine(u: UniquePlan): string {
  if (!u.weekly) {
    const b = u.tooLow!.biweekly
    return `Unique tests: ${b.slots} angles x ${b.adsPerAdset} ads every two weeks (budget too low for weekly).`
  }
  return `Unique tests: ${u.weekly.slots} angles x ${u.weekly.adsPerAdset} ads a week${u.adsetDailyBudget ? `, ${money(u.adsetDailyBudget)}/day per ad set` : ''}.`
}

/**
 * Step 1 with iterations (2026-12-11, Jayden). Iteration ads (new hooks on a
 * proven ad's same image) run in their own ad set and are paid for first, at
 * the same 2x target CPA per ad as any test ad. What's left sizes the unique
 * angle slots with the usual math. If the budget can't cover iterations plus
 * the minimum unique test (2 angles x 3 ads weekly), iterations wait.
 * iterationAdsDue: iteration ads due this week (iterationAdsWanted()).
 */
export function monthlyPlan(testBudget: number, targetCpa: number, mode: TestMode = 'standard', iterationAdsDue = 0): MonthlyPlan {
  if (!(testBudget > 0) || !(targetCpa > 0)) throw new Error('test budget and target CPA must be positive')
  const full = uniquePlan(testBudget, targetCpa, mode)
  const wanted = Math.min(MAX_ITERATION_ADS, Math.max(0, Math.floor(iterationAdsDue)))
  const none = (waiting: boolean, reason: string): MonthlyPlan => ({
    ...full,
    uniqueTestBudget: testBudget,
    iterations: { wanted, ads: 0, dailyBudget: 0, waiting, reason },
    summary: `Iterations: ${waiting ? 'wait this week' : 'none due'}. ${uniqueLine(full)}`,
  })
  if (wanted === 0) return none(false, 'No proven ads to iterate this week.')

  // Most iterations that still leave a weekly unique test in the same mode.
  for (let n = wanted; n >= MIN_ITERATION_ADS; n--) {
    const daily = adsetDailyBudget(n, targetCpa)
    const rest = round2(testBudget - daily * DAYS_PER_MONTH)
    if (rest <= 0) continue
    const u = uniquePlan(rest, targetCpa, mode)
    if (!u.weekly || u.mode !== full.mode) continue
    const cut = n < wanted ? ` (${wanted} wanted; the budget fits ${n} and still tests ${MIN_SLOTS}+ angles)` : ''
    return {
      ...u,
      testBudget,
      uniqueTestBudget: rest,
      iterations: {
        wanted,
        ads: n,
        dailyBudget: daily,
        waiting: false,
        reason: `${n} iteration ads at ${money(2 * targetCpa)} each over the week (2x target CPA) is ${money(daily)}/day, taken out first${cut}. The other $${Math.round(rest / DAYS_PER_MONTH)}/day sizes the unique tests.`,
      },
      summary: `Iterations: ${n} ads, ${money(daily)}/day. ${uniqueLine(u)}`,
    }
  }
  const need = Math.ceil(adsetDailyBudget(MIN_ITERATION_ADS, targetCpa) + Math.ceil(MIN_WEEKLY_CAPACITY * WEEKS_PER_MONTH * 2 * targetCpa) / DAYS_PER_MONTH)
  return none(
    true,
    `Iterations wait: ${MIN_ITERATION_ADS} iteration ads plus the minimum unique test (${MIN_SLOTS} angles x ${MIN_ADS_PER_ADSET} ads every week) need about $${need}/day of test budget, and this one is $${Math.round(testBudget / DAYS_PER_MONTH)}/day. They run once the budget allows.`
  )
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
  /**
   * Where goalCpa came from when it is the rulebook target (rulebook/target.ts
   * label). Set = goalCpa is used as is, never replaced by the 30-day CPA.
   */
  targetLabel?: string | null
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
  if (i.targetLabel !== undefined) {
    if (typed) notes.push(`Target CPA $${typed.toFixed(2)}: ${i.targetLabel ?? 'typed in for this preview'}.`)
  } else if (i.hasThirtyDaysOfData && i.actualCpa30d && i.actualCpa30d > 0) {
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
  if (!targetCpa) notes.push(i.targetLabel !== undefined ? 'No target CPA yet: set a target in Settings, or wait for 30 days of sales.' : 'No target CPA: set one in Kado (Creative testing settings).')
  if (!testBudget) notes.push('No test budget and no spend history: set one in Kado (Creative testing settings).')
  return { targetCpa: targetCpa ? round2(targetCpa) : null, testBudget, notes }
}
