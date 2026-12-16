import { describe, it, expect } from 'vitest'
import * as plan from '../creativeTesting/plan'
import { iterationAdsWanted, monthlyPlan } from '../creativeTesting/plan'
import { checkInsideAdset, ConceptShape } from '../creativeTesting/uniqueness'
import { checkIterations, IterableWinner, IterationAd, ITERATE_INSTRUCTION, scaleQualifies, ScaleBar, ScaleStats } from '../creativeTesting/iterate'
import { checkExpectedBatch, BatchExpectation, clampRefreshDays, nextLaunchDate, scaleRefreshDue, scaleRefreshText } from '../creativeTesting/alerts'
import { batchAlertMessage, buildFailureFix, failureKey, reviewFeedbackText } from '../creativeTesting/alertLog'
import { lowLeadQuality } from '../creativeTesting/decisions'
import { isIterationAdName, isTestAdName, isTestAdsetName, isValidName, iterationAdName, iterationAdsetName, testAdName } from '../creativeTesting/naming'

describe('angles come from the budget and target CPA only', () => {
  it('has no $100/day rule any more', () => {
    expect('SMALL_BUDGET_DAILY' in plan).toBe(false)
    expect('MAX_SLOTS_SMALL_BUDGET' in plan).toBe(false)
  })

  it('a $79/day budget at a $10 CPA reads 27 ads a week: 6 angles of 4 ads', () => {
    const p = monthlyPlan(2400, 10)
    expect(p.weekly).toEqual({ slots: 6, adsPerAdset: 4, total: 24 })
    expect(p.maxSlots).toBe(6)
    expect(p.angleRule.reason).toBe('$79/day at a $10 target CPA reads 27 ads a week, so 6 angles of 4 ads.')
  })

  it('the same budget at a $30 CPA reads 9 ads: 3 angles of 3', () => {
    const p = monthlyPlan(2400, 30)
    expect(p.weekly).toEqual({ slots: 3, adsPerAdset: 3, total: 9 })
    expect(p.angleRule.reason).toBe('$79/day at a $30 target CPA reads 9 ads a week, so 3 angles of 3 ads.')
  })

  it('volume mode explains the doubling', () => {
    const p = monthlyPlan(1134, 25.91, 'volume')
    expect(p.weekly).toEqual({ slots: 3, adsPerAdset: 3, total: 9 })
    expect(p.angleRule.reason).toBe('$37/day at a $25.91 target CPA fully reads 21 ads a month; volume mode launches about twice that, 10 ads a week, so 3 angles of 3 ads.')
  })

  it('the two-week fallback says why', () => {
    const p = monthlyPlan(1500, 40)
    expect(p.weekly).toBeNull()
    expect(p.angleRule.reason).toBe('$49/day at a $40 target CPA reads 4 ads a week, under the 6 a weekly batch needs, so 2 angles of 3 ads every two weeks.')
  })
})

describe('iterations are paid for first, in their own ad set', () => {
  it('2-3 hooks per source ad, 6 ads at most', () => {
    expect(iterationAdsWanted(0)).toBe(0)
    expect(iterationAdsWanted(1)).toBe(3)
    expect(iterationAdsWanted(2)).toBe(6)
    expect(iterationAdsWanted(5)).toBe(6)
    expect(monthlyPlan(4560, 30, 'standard', 12).iterations.wanted).toBe(6)
  })

  it('$150/day at a $30 CPA with one proven SCALE ad: 3 iteration ads, then 4 angles of 3', () => {
    const p = monthlyPlan(150 * 30.4, 30, 'standard', iterationAdsWanted(1))
    expect(p.iterations).toMatchObject({ wanted: 3, ads: 3, dailyBudget: 25.71, waiting: false })
    expect(p.uniqueTestBudget).toBe(3778.42)
    expect(p.testBudget).toBe(4560)
    expect(p.weeklyCapacity).toBe(14)
    expect(p.weekly).toEqual({ slots: 4, adsPerAdset: 3, total: 12 })
    expect(p.adsetDailyBudget).toBe(25.71)
    expect(p.summary).toBe('Iterations: 3 ads, $25.71/day. Unique tests: 4 angles x 3 ads a week, $25.71/day per ad set.')
    expect(p.angleRule.reason).toBe('$124/day at a $30 target CPA reads 14 ads a week, so 4 angles of 3 ads.')
    expect(p.iterations.reason).toBe('3 iteration ads at $60 each over the week (2x target CPA) is $25.71/day, taken out first. The other $124/day sizes the unique tests.')
    // Without iterations the whole budget sizes the unique slots.
    const none = monthlyPlan(4560, 30)
    expect(none.weekly).toEqual({ slots: 4, adsPerAdset: 4, total: 16 })
    expect(none.iterations).toMatchObject({ ads: 0, waiting: false })
    expect(none.summary).toBe('Iterations: none due. Unique tests: 4 angles x 4 ads a week, $34.29/day per ad set.')
  })

  it('iteration ads never use up the unique slot count limit, only budget', () => {
    const p = monthlyPlan(4560, 30, 'standard', 6)
    expect(p.iterations.ads).toBe(6)
    expect(p.weekly!.slots).toBeGreaterThanOrEqual(2)
  })

  it('fits fewer iterations when that keeps a weekly unique test', () => {
    const p = monthlyPlan(2200, 30, 'standard', 3)
    expect(p.iterations).toMatchObject({ wanted: 3, ads: 2, dailyBudget: 17.14, waiting: false })
    expect(p.weekly).toEqual({ slots: 2, adsPerAdset: 3, total: 6 })
    expect(p.iterations.reason).toMatch(/3 wanted; the budget fits 2/)
  })

  it('waits when the budget cannot cover iterations plus the minimum unique test', () => {
    const p = monthlyPlan(2200, 40, 'standard', 3)
    expect(p.iterations).toMatchObject({ wanted: 3, ads: 0, dailyBudget: 0, waiting: true })
    expect(p.weekly).toEqual({ slots: 2, adsPerAdset: 3, total: 6 }) // unique tests keep the whole budget
    expect(p.iterations.reason).toBe(
      'Iterations wait: 2 iteration ads plus the minimum unique test (2 angles x 3 ads every week) need about $92/day of test budget, and this one is $72/day. They run once the budget allows.'
    )
    expect(p.summary).toMatch(/^Iterations: wait this week\. Unique tests: 2 angles x 3 ads a week/)
    // Too low for weekly testing at all: iterations wait too.
    expect(monthlyPlan(1500, 40, 'standard', 3).iterations.waiting).toBe(true)
  })

  it('volume mode keeps volume for the unique slots', () => {
    const p = monthlyPlan(1134, 25.91, 'volume', 3)
    expect(p.mode).toBe('volume')
    expect(p.iterations).toMatchObject({ ads: 3, dailyBudget: 22.21 })
    expect(p.weekly).toEqual({ slots: 2, adsPerAdset: 3, total: 6 })
    expect(p.adsetDailyBudget).toBeCloseTo(7.55, 2)
  })
})

describe('iteration names', () => {
  it('ad set T_<week>_<audience>_ITER, ads I<k> in place of A<slot>', () => {
    expect(iterationAdsetName({ launchDate: '2026-12-14', audience: 'COLD' })).toBe('T_26W51_COLD_ITER')
    expect(iterationAdsetName({ launchDate: '2026-12-14', audience: 'RT_ATC' })).toBe('T_26W51_RT_ATC_ITER')
    const name = iterationAdName({ launchDate: '2026-12-14', audience: 'COLD', source: 1, n: 2, format: 'native_ugc', hook: 'objection_flip' })
    expect(name).toBe('T_26W51_COLD_I1_02_Native_UGC_Objection_Flip')
    expect(isValidName(name)).toBe(true)
    expect(isValidName('T_26W51_COLD_ITER')).toBe(true)
  })

  it('isTestAdName accepts angle slot and iteration ads, nothing else', () => {
    expect(isTestAdName('T_26W50_COLD_A2_03_Native_UGC_Objection_Flip')).toBe(true)
    expect(isTestAdName(testAdName({ launchDate: '2026-12-14', audience: 'RT_ATC', slot: 1, n: 3, format: 'comparison', hook: 'question' }))).toBe(true)
    expect(isTestAdName('T_26W51_COLD_I1_02_Native_UGC_Objection_Flip')).toBe(true)
    expect(isTestAdName('T_26W51_RT_VC_I2_01_Meme_POV')).toBe(true)
    for (const bad of ['T_26W51_COLD_X1_01_Meme_POV', 'T_26W51_COLD_I1_1_Meme_POV', 'T_26W51_COLD_ITER', 'T_26W51_WARM_I1_01_Meme_POV', 'T_26W51_COLD_I1_01', 'T 26W51_COLD_I1_01_Meme_POV']) {
      expect(isTestAdName(bad)).toBe(false)
    }
    expect(isIterationAdName('T_26W51_COLD_I1_02_Native_UGC_Objection_Flip')).toBe(true)
    expect(isIterationAdName('T_26W50_COLD_A2_03_Native_UGC_Objection_Flip')).toBe(false)
  })

  it('isTestAdsetName accepts angle slots and the ITER ad set', () => {
    expect(isTestAdsetName('T_26W51_COLD_A1_Bloat_Pain')).toBe(true)
    expect(isTestAdsetName('T_26W51_COLD_ITER')).toBe(true)
    expect(isTestAdsetName('T_26W51_RT_ATC_ITER')).toBe(true)
    expect(isTestAdsetName('T_26W51_COLD_ITER_Extra')).toBe(false)
    expect(isTestAdsetName('T_26W51_COLD_I1_Bloat')).toBe(false)
  })
})

describe('SCALE ads proven over 14 days', () => {
  const bar: ScaleBar = { targetCpa: 30, conversion: 'purchase', minRoas: 3.5, medianConvRate: 3, medianLinkCtr: 1.2 }
  const good: ScaleStats = { spend: 450, conversions: 15, revenue: 1800, linkClicks: 400, impressions: 25000 }

  it('qualifies with the numbers in the reason', () => {
    expect(scaleQualifies(good, bar)).toEqual({
      ok: true,
      reason:
        'Proven in SCALE over the last 14 days: $450 spent (needs $90), 15 purchases at $30 CPA (target $30), conversion rate 3.75% (median 3.00%), link CTR 1.60% (median 1.20%), Meta ROAS 4.00 (needs 3.50).',
    })
  })

  it('needs 3x target CPA of spend', () => {
    expect(scaleQualifies({ ...good, spend: 89, revenue: 400 }, bar)).toMatchObject({ ok: false, reason: expect.stringMatching(/under 3x target CPA \(\$90\)/) })
  })
  it('needs CPA on target', () => {
    expect(scaleQualifies({ ...good, conversions: 14 }, bar)).toMatchObject({ ok: false, reason: expect.stringMatching(/over the \$30 target/) })
    expect(scaleQualifies({ ...good, conversions: 0 }, bar).ok).toBe(false)
  })
  it('needs conversion rate and link CTR at or above the median', () => {
    expect(scaleQualifies({ ...good, linkClicks: 600 }, bar)).toMatchObject({ ok: false, reason: expect.stringMatching(/Conversion rate 2\.50% is under/) })
    expect(scaleQualifies({ ...good, impressions: 40000 }, bar)).toMatchObject({ ok: false, reason: expect.stringMatching(/Link CTR 1\.00% is under/) })
    // Exactly the median passes.
    expect(scaleQualifies(good, { ...bar, medianConvRate: 3.75, medianLinkCtr: 1.6 }).ok).toBe(true)
  })
  it('purchase clients need ROAS of max(iterate_min_roas, target ROAS)', () => {
    expect(scaleQualifies({ ...good, revenue: 1500 }, bar)).toMatchObject({ ok: false, reason: 'Meta ROAS 3.33 is under 3.50.' })
    expect(scaleQualifies({ ...good, revenue: 1700 }, { ...bar, minRoas: 4 }).ok).toBe(false)
    expect(scaleQualifies({ ...good, revenue: 1575 }, { ...bar, minRoas: 3.5 }).ok).toBe(true)
  })
  it('lead and booked-call clients: no ROAS, but lead quality must not be flagged', () => {
    const lead: ScaleBar = { ...bar, conversion: 'lead', qualityRate: 0.4, qualityTag: 'showed' }
    expect(scaleQualifies({ ...good, revenue: 0 }, lead).ok).toBe(true)
    expect(scaleQualifies({ ...good, revenue: 0, quality: { leads: 10, good: 4 } }, lead).ok).toBe(true)
    const low = scaleQualifies({ ...good, revenue: 0, quality: { leads: 10, good: 1 } }, lead)
    expect(low.ok).toBe(false)
    expect(low.reason).toMatch(/Lead quality is low\. Only 1 of 10 traced leads/)
    const call = scaleQualifies({ ...good, revenue: 0 }, { ...bar, conversion: 'schedule' })
    expect(call.reason).toMatch(/15 booked calls at \$30 CPA/)
  })
  it('the judge and the SCALE check share the lead quality rule', () => {
    expect(lowLeadQuality({ leads: 6, good: 0 }, 0.4, 'showed')).toMatch(/Only 0 of 6/)
    expect(lowLeadQuality({ leads: 6, good: 3 }, 0.4, 'showed')).toBeNull()
    expect(lowLeadQuality({ leads: 3, good: 0 }, 0.4, 'showed')).toBeNull() // too few to tell
    expect(lowLeadQuality({ leads: 6, good: 0 }, null, 'showed')).toBeNull()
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

  it('only iterates ads on the iterate list, case-insensitively', () => {
    expect(checkIterations([it_(1, { iterates_concept_id: winner.concept_id.toLowerCase() }), it_(2)], winners).errors).toEqual([])
    expect(checkIterations([it_(1, { iterates_concept_id: 'T_26W49_COLD_A1_03_Stat_Stat' })], winners).errors[0]).toMatch(/not on this client.s iterate list/)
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
    expect(buildFailureFix(['Something odd'])).toMatch(/Then press Try again/)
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
