import { describe, it, expect } from 'vitest'
import { angleRule, monthlyPlan, SMALL_BUDGET_DAILY, weeklyPlan } from '../creativeTesting/plan'
import { checkInsideAdset, ConceptShape } from '../creativeTesting/uniqueness'
import { checkIterations, IterableWinner, IterationAd, ITERATE_INSTRUCTION } from '../creativeTesting/iterate'
import { checkExpectedBatch, BatchExpectation, clampRefreshDays, nextLaunchDate, scaleRefreshDue, scaleRefreshText } from '../creativeTesting/alerts'
import { batchAlertMessage, buildFailureFix, failureKey, reviewFeedbackText } from '../creativeTesting/alertLog'

describe('fewer angles on small budgets (under $100/day)', () => {
  it('caps a small budget at 3 angles, with more ads per angle instead', () => {
    // $2,400/mo = $78.95/day. At $10 CPA the budget could fund 6 angles a week.
    const p = monthlyPlan(2400, 10)
    expect(p.angleRule.small).toBe(true)
    expect(p.angleRule.dailyTestBudget).toBe(78.95)
    expect(p.maxSlots).toBe(3)
    expect(p.weekly).toEqual({ slots: 3, adsPerAdset: 5, total: 15 })
    expect(p.angleRule.reason).toBe(
      'Test budget is $79/day, under $100/day, so each week tests 2 to 3 angles instead of up to 6. Fewer angles means each one gets enough spend for a fair read.'
    )
  })

  it('a very small budget tests 2 angles', () => {
    const p = monthlyPlan(2400, 40) // $79/day, 6 ads a week
    expect(p.angleRule.small).toBe(true)
    expect(p.weekly?.slots).toBe(2)
  })

  it('leaves $100/day and up alone', () => {
    const p = monthlyPlan(5400, 30) // $178/day
    expect(p.angleRule.small).toBe(false)
    expect(p.maxSlots).toBe(4)
    expect(p.weekly?.slots).toBe(4)
    expect(p.angleRule.reason).toBe('Test budget is $178/day, so each week can test up to 4 angles.')
    // Exactly $100/day is not small.
    expect(angleRule(SMALL_BUDGET_DAILY * 30.4, 12).small).toBe(false)
    expect(angleRule(99 * 30.4, 12).small).toBe(true)
  })

  it('applies in volume mode too', () => {
    const p = monthlyPlan(2800, 10, 'volume') // $92/day, would be 6 angles
    expect(p.mode).toBe('volume')
    expect(p.weekly?.slots).toBe(3)
    expect(p.maxSlots).toBe(3)
  })

  it('the two-week fallback still carries the reason', () => {
    const p = monthlyPlan(1500, 40)
    expect(p.weekly).toBeNull()
    expect(p.angleRule.small).toBe(true)
    expect(p.tooLow?.biweekly.slots).toBe(2)
  })

  it('weeklyPlan takes a slot cap', () => {
    expect(weeklyPlan(25, 3)).toEqual({ slots: 3, adsPerAdset: 5, total: 15 })
    expect(weeklyPlan(9, 3)).toEqual({ slots: 3, adsPerAdset: 3, total: 9 })
    expect(weeklyPlan(25)).toEqual({ slots: 6, adsPerAdset: 4, total: 24 })
  })
})

const winner: IterableWinner = {
  concept_id: 'T_26W49_COLD_A1_02_Meme_POV', audience: 'COLD', angle: 'School Pride', presentation: 'in_hand', scene: 'Dorm room',
  on_image_headline: 'Wear the yard', primary_text: 'Rep your school.',
}
const winners = new Map([[winner.concept_id.toLowerCase(), winner]])
const it_ = (n: number, over: Partial<IterationAd> = {}): IterationAd => ({
  at: `Slot A1 ad ${n}`, iterates_concept_id: winner.concept_id, audience: 'COLD', presentation: 'in_hand', scene: 'dorm room',
  on_image_headline: `New hook ${n}`, primary_text: `New text ${n}`, ...over,
})

describe('winner iterations: same image, new hooks', () => {
  it('accepts 2-3 new hooks on the same image', () => {
    expect(checkIterations([it_(1), it_(2), it_(3)], winners)).toEqual({ errors: [], warnings: [] })
    expect(ITERATE_INSTRUCTION).toBe('Make 2-3 new hooks on this same image')
  })

  it('only iterates real winners, case-insensitively', () => {
    expect(checkIterations([it_(1, { iterates_concept_id: winner.concept_id.toLowerCase() }), it_(2)], winners).errors).toEqual([])
    expect(checkIterations([it_(1, { iterates_concept_id: 'T_26W49_COLD_A1_03_Stat_Stat' })], winners).errors[0]).toMatch(/not a winner/)
  })

  it('keeps the image and changes the hook', () => {
    const r = checkIterations([it_(1, { presentation: 'flat_lay' }), it_(2, { on_image_headline: 'Wear  the YARD!' })], winners)
    expect(r.errors).toHaveLength(2)
    expect(r.errors[0]).toMatch(/keeps .* image/)
    expect(r.errors[1]).toMatch(/same as .*Write a new hook/)
  })

  it('each iteration needs its own hook, and 3 at most', () => {
    expect(checkIterations([it_(1), it_(2, { on_image_headline: 'New hook 1' })], winners).errors[0]).toMatch(/same on-image headline as Slot A1 ad 1/)
    expect(checkIterations([it_(1), it_(2), it_(3), it_(4)], winners).errors[0]).toMatch(/4 iterations .* 3 at most/)
  })

  it('warns on a single iteration and on reused primary text', () => {
    const r = checkIterations([it_(1, { primary_text: 'Rep your school.' })], winners)
    expect(r.errors).toEqual([])
    expect(r.warnings).toHaveLength(2)
  })

  it('stays in the winner audience and is never also a relaunch', () => {
    const r = checkIterations([it_(1, { audience: 'RT_ATC' }), it_(2, { relaunch_of: 'X' })], winners)
    expect(r.errors.some((e) => /run in its audience \(COLD\)/.test(e))).toBe(true)
    expect(r.errors.some((e) => /relaunch or an iteration/.test(e))).toBe(true)
  })

  it('iterations of one winner are never compared with each other inside an ad set', () => {
    const base: ConceptShape = { conceptId: 'a', audience: 'COLD', angle: 'x', format: 'meme', hook: 'pov', presentation: 'in_hand', scene: null, offer: 'none', products: ['p'] }
    const a = { ...base, conceptId: 'a', family: 'w' }
    const b = { ...base, conceptId: 'b', family: 'w' }
    expect(checkInsideAdset([a, b])).toEqual([])
    // Without the family they'd clash (same everything).
    expect(checkInsideAdset([{ ...a, family: null }, { ...b, family: null }]).length).toBeGreaterThan(0)
    // A normal ad next to an iteration is still checked.
    expect(checkInsideAdset([a, { ...base, conceptId: 'c' }]).length).toBeGreaterThan(0)
  })
})

describe('SCALE refresh reminder', () => {
  it('fires once per refresh window (default 21 days)', () => {
    expect(scaleRefreshDue('2026-11-20', '2026-12-10', 21)).toBeNull() // 20 days
    expect(scaleRefreshDue('2026-11-20', '2026-12-11', 21)).toEqual({ days: 21, window: 1 })
    expect(scaleRefreshDue('2026-11-20', '2026-12-30', 21)).toEqual({ days: 40, window: 1 }) // same window: no second post
    expect(scaleRefreshDue('2026-11-20', '2026-12-31', 21)).toEqual({ days: 41, window: 1 })
    expect(scaleRefreshDue('2026-11-20', '2027-01-01', 21)).toEqual({ days: 42, window: 2 })
  })

  it('the window is configurable from 14 to 28 days', () => {
    expect(scaleRefreshDue('2026-12-01', '2026-12-15', 14)).toEqual({ days: 14, window: 1 })
    expect(clampRefreshDays(7)).toBe(14)
    expect(clampRefreshDays(60)).toBe(28)
    expect(clampRefreshDays(null)).toBe(21)
  })

  it('says what to do', () => {
    expect(scaleRefreshText('T_26W49_COLD_A1_02_Meme_POV', 21)).toBe(
      'T_26W49_COLD_A1_02_Meme_POV has been in SCALE 21 days. Plan a refresh: new hooks on it, or graduate a new winner.'
    )
  })
})

describe('batch failure alerts', () => {
  const base: BatchExpectation = {
    today: '2026-12-13', launchWeekday: 1, biweekly: false, lastLaunch: '2026-12-07', adsets: [], redosOwed: 0, hasPlan: true, planNotes: [],
  }

  it('finds the next launch day', () => {
    expect(nextLaunchDate('2026-12-13', 1)).toBe('2026-12-14') // Sunday -> Monday
    expect(nextLaunchDate('2026-12-14', 1)).toBe('2026-12-14') // launch day itself
    expect(nextLaunchDate('2026-12-15', 1)).toBe('2026-12-21')
    expect(nextLaunchDate('2026-12-15', 0)).toBe('2026-12-20')
  })

  it('a batch that never arrived alerts on its deadline (the day before launch) and on launch day', () => {
    expect(checkExpectedBatch({ ...base, today: '2026-12-12' })).toBeNull() // two days out: not late yet
    const p = checkExpectedBatch(base)!
    expect(p.kind).toBe('missing')
    expect(p.launchDate).toBe('2026-12-14')
    expect(p.what).toMatch(/never arrived.*Launch is tomorrow/)
    expect(checkExpectedBatch({ ...base, today: '2026-12-14' })!.what).toMatch(/Launch is today/)
  })

  it('no alert once the batch is in', () => {
    expect(checkExpectedBatch({ ...base, adsets: [{ status: 'pending_approval' }] })).toBeNull()
    expect(checkExpectedBatch({ ...base, today: '2026-12-14', adsets: [{ status: 'live' }] })).toBeNull()
    expect(checkExpectedBatch({ ...base, today: '2026-12-14', adsets: [{ status: 'failed' }] })).toBeNull() // build failure posts its own alert
  })

  it('launch day with ad sets still waiting for approval', () => {
    const p = checkExpectedBatch({ ...base, today: '2026-12-14', adsets: [{ status: 'pending_approval' }, { status: 'approved' }] })!
    expect(p.kind).toBe('unapproved')
    expect(p.what).toBe('1 ad set launching today is still waiting for approval.')
  })

  it('a rejected ad set with no redo', () => {
    const p = checkExpectedBatch({ ...base, adsets: [{ status: 'rejected' }, { status: 'pending_approval' }], redosOwed: 1 })!
    expect(p.kind).toBe('redo_missing')
    expect(p.fix).toMatch(/redo/)
  })

  it('every two weeks: the off week is not expected', () => {
    expect(checkExpectedBatch({ ...base, biweekly: true, lastLaunch: '2026-12-07' })).toBeNull()
    expect(checkExpectedBatch({ ...base, biweekly: true, lastLaunch: '2026-11-30' })?.kind).toBe('missing')
  })

  it('no plan: the fix is the plan notes', () => {
    const p = checkExpectedBatch({ ...base, hasPlan: false, planNotes: ['No target CPA: set one in Kado.'] })!
    expect(p.fix).toBe('No target CPA: set one in Kado.')
  })

  it('build failures name the fix', () => {
    expect(buildFailureFix(['No Meta pixel: add it in Integrations'])).toMatch(/^Add the Meta pixel/)
    expect(buildFailureFix(['Built, but paused because tracking is wrong: x'])).toMatch(/URL parameters/)
    expect(buildFailureFix(['Something odd'])).toMatch(/Upload the ads by hand/)
    for (const e of ['No Meta ad account connected', 'Set the Facebook page in Creative settings', 'Error validating access token']) {
      expect(buildFailureFix([e])).not.toMatch(/—/)
    }
  })

  it('the same failure keys the same, whatever the order', () => {
    expect(failureKey(['a', 'b'])).toBe(failureKey(['b', 'a']))
    expect(failureKey(['a'])).not.toBe(failureKey(['b']))
  })

  it("reads Meta's review feedback", () => {
    expect(reviewFeedbackText({ global: { 'Personal attributes': 'Ads must not imply' } })).toBe('Personal attributes: Ads must not imply')
    expect(reviewFeedbackText(null)).toBe('no reason given')
  })

  it('the red alert has client, batch, what failed and the fix', () => {
    const m = batchAlertMessage({ clientName: 'A & B', batch: 'T_26W51_COLD_A1_X', what: 'Meta rejected 1 ad', fix: 'Edit it' })
    expect(m.title).toBe(':rotating_light: *Creative test batch problem: A &amp; B*')
    expect(m.body).toBe('*Batch:* T_26W51_COLD_A1_X\n*What failed:* Meta rejected 1 ad\n*Fix:* Edit it')
  })
})
