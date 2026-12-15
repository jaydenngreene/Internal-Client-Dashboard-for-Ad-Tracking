import { describe, expect, it, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn().mockResolvedValue({ rows: [] }) } }))

import {
  cpmJumpIssues,
  DayRow,
  evaluateDiagnostics,
  fatigueIssues,
  formatIssues,
  hookRateIssues,
  isWarmName,
  learningLimitedIssues,
  StatusRow,
  warmIssues,
  warmNotLockedIssues,
  windows,
} from '../diagnosticAlerts'
import { testingProfile } from '../creativeTesting/businessType'
import { addDays } from '../recommendations/performance'

const TODAY = '2026-12-11' // yesterday = Dec 10
const ecom = testingProfile('ecommerce')
const info = testingProfile('info_product')
const leadGen = testingProfile('lead_gen')

const row = (over: Partial<DayRow>): DayRow => ({
  date: '2026-12-10',
  platform: 'facebook_ads',
  campaign_id: 'c1',
  campaign_name: 'Prospecting',
  adset_id: 's1',
  adset_name: 'Broad',
  ad_id: 'a1',
  ad_name: 'Ad_1',
  creative_type: 'image',
  spend: 100,
  impressions: 10000,
  link_clicks: 100,
  video_3s_views: null,
  purchases: 0,
  purchase_value: 0,
  leads: 0,
  schedules: 0,
  ...over,
})

/** One row per day for each date in [from, to]. */
function days(from: string, to: string, over: Partial<DayRow>): DayRow[] {
  const out: DayRow[] = []
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(row({ date: d, ...over }))
  return out
}

const status = (over: Partial<StatusRow>): StatusRow => ({
  level: 'adset',
  entity_id: 's1',
  name: 'Broad',
  campaign_id: 'c1',
  campaign_name: 'Prospecting',
  effective_status: 'ACTIVE',
  learning_status: 'SUCCESS',
  limited_days: null,
  uses_custom_audience: false,
  frequency_7d: 1.5,
  impressions_7d: 70000,
  ...over,
})

const w = windows(TODAY)

describe('windows', () => {
  it('ends yesterday', () => {
    expect(w.last7).toEqual({ from: '2026-12-04', to: '2026-12-10' })
    expect(w.prior7).toEqual({ from: '2026-11-27', to: '2026-12-03' })
    expect(w.last3).toEqual({ from: '2026-12-08', to: '2026-12-10' })
    expect(w.before3).toEqual({ from: '2026-12-01', to: '2026-12-07' })
  })
})

describe('fatigue', () => {
  // CTR 1.0% the 7 days before, 0.6% the last 3 days.
  const ctrRows = [...days(w.before3.from, w.before3.to, { link_clicks: 100 }), ...days(w.last3.from, w.last3.to, { link_clicks: 60 })]

  it('flags frequency 3+ with link CTR falling 20%+', () => {
    const issues = fatigueIssues(ctrRows, [status({ frequency_7d: 3.4 })], TODAY, ecom)
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ rule: 'fatigue', key: 'adset:s1' })
    expect(issues[0].detail).toContain('3.4 times')
    expect(issues[0].detail).toContain('1.00% to 0.60%')
  })

  it('needs frequency 3+', () => {
    expect(fatigueIssues(ctrRows, [status({ frequency_7d: 2.9 })], TODAY, ecom)).toHaveLength(0)
  })

  it('needs CTR to fall at least 20%', () => {
    const flat = [...days(w.before3.from, w.before3.to, { link_clicks: 100 }), ...days(w.last3.from, w.last3.to, { link_clicks: 85 })]
    expect(fatigueIssues(flat, [status({ frequency_7d: 4 })], TODAY, ecom)).toHaveLength(0)
  })

  it('needs enough impressions', () => {
    const thin = ctrRows.map((r) => ({ ...r, impressions: 200, link_clicks: r.link_clicks! / 50 }))
    expect(fatigueIssues(thin, [status({ frequency_7d: 4 })], TODAY, ecom)).toHaveLength(0)
  })

  it('campaign level, but not again when its ad set already fired', () => {
    const st = [status({ frequency_7d: 3.5 }), status({ level: 'campaign', entity_id: 'c1', name: 'Prospecting', frequency_7d: 3.2 })]
    expect(fatigueIssues(ctrRows, st, TODAY, ecom).map((i) => i.key)).toEqual(['adset:s1'])
    const campOnly = [status({ frequency_7d: 2 }), status({ level: 'campaign', entity_id: 'c1', name: 'Prospecting', frequency_7d: 3.2 })]
    expect(fatigueIssues(ctrRows, campOnly, TODAY, ecom).map((i) => i.key)).toEqual(['campaign:c1'])
  })
})

describe('CPM jump', () => {
  // $100/day both weeks; impressions 10,000/day before, 7,000/day now: CPM $10 -> $14.29 (+43%).
  const jump = [...days(w.prior7.from, w.prior7.to, { impressions: 10000 }), ...days(w.last7.from, w.last7.to, { impressions: 7000 })]

  it('flags 30%+ at the account level and skips its campaigns', () => {
    const issues = cpmJumpIssues(jump, TODAY)
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ rule: 'cpm_jump', key: 'account:facebook' })
    expect(issues[0].title).toBe('CPM up 43% on Meta')
  })

  it('ignores a 20% rise', () => {
    const small = [...days(w.prior7.from, w.prior7.to, { impressions: 10000 }), ...days(w.last7.from, w.last7.to, { impressions: 8400 })]
    expect(cpmJumpIssues(small, TODAY)).toHaveLength(0)
  })

  it('ignores tiny spend', () => {
    const tiny = jump.map((r) => ({ ...r, spend: 5 })) // $35/week
    expect(cpmJumpIssues(tiny, TODAY)).toHaveLength(0)
  })

  it('flags a single campaign when the account as a whole is fine', () => {
    const other = [...days(w.prior7.from, w.prior7.to, { campaign_id: 'c2', campaign_name: 'Big', spend: 400, impressions: 40000 }), ...days(w.last7.from, w.last7.to, { campaign_id: 'c2', campaign_name: 'Big', spend: 400, impressions: 40000 })]
    const c1 = [...days(w.prior7.from, w.prior7.to, { spend: 30, impressions: 3000 }), ...days(w.last7.from, w.last7.to, { spend: 30, impressions: 2000 })]
    const issues = cpmJumpIssues([...other, ...c1], TODAY)
    expect(issues.map((i) => i.key)).toEqual(['campaign:facebook::c1'])
    expect(issues[0].title).toContain('"Prospecting"')
  })
})

describe('Learning Limited', () => {
  it('flags active ad sets limited 3+ days, in the client conversion words', () => {
    const st = [
      status({ entity_id: 's1', limited_days: 3 }),
      status({ entity_id: 's2', limited_days: 2 }),
      status({ entity_id: 's3', limited_days: 5, effective_status: 'PAUSED' }),
      status({ entity_id: 's4', limited_days: null }),
    ]
    const issues = learningLimitedIssues(st, info)
    expect(issues.map((i) => i.key)).toEqual(['adset:s1'])
    expect(issues[0].means).toContain('booked calls')
    expect(learningLimitedIssues(st, ecom)[0].means).toContain('purchases')
  })
})

describe('hook rate', () => {
  const vid = { creative_type: 'video', ad_id: 'v1', ad_name: 'UGC_Video' }

  it('flags video ads under 25% with enough impressions', () => {
    const rows = days(w.last7.from, w.last7.to, { ...vid, impressions: 1000, video_3s_views: 180 })
    const issues = hookRateIssues(rows, TODAY)
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ rule: 'weak_hook', key: 'ad:v1' })
    expect(issues[0].detail).toContain('only 18%')
  })

  it('leaves a healthy hook alone', () => {
    expect(hookRateIssues(days(w.last7.from, w.last7.to, { ...vid, impressions: 1000, video_3s_views: 300 }), TODAY)).toHaveLength(0)
  })

  it('never flags Kado TEST_ campaigns, images, or thin data', () => {
    const base = { ...vid, impressions: 1000, video_3s_views: 50 }
    expect(hookRateIssues(days(w.last7.from, w.last7.to, { ...base, campaign_name: 'TEST_COLD_Oko' }), TODAY)).toHaveLength(0)
    expect(hookRateIssues(days(w.last7.from, w.last7.to, { ...base, creative_type: 'image' }), TODAY)).toHaveLength(0)
    expect(hookRateIssues(days(w.last3.from, w.last3.to, { ...base, impressions: 500 }), TODAY)).toHaveLength(0)
    // Rows synced before 3-second plays existed don't count as 0%.
    expect(hookRateIssues(days(w.last7.from, w.last7.to, { ...base, video_3s_views: null }), TODAY)).toHaveLength(0)
  })
})

describe('warm name', () => {
  it('matches RT / WARM as words and RETARGET anywhere', () => {
    for (const n of ['RT_ATC_30d', 'TEST_RT_Oko', 'WARM_CONTENT_Reels', 'WARM_OFFER_BF', 'Retargeting - site visitors', 'bb4u rt engagers']) {
      expect(isWarmName(n)).toBe(true)
    }
    for (const n of ['Sports_Cold', 'START_Broad', 'Prospecting', 'Warmup_Broad', null]) expect(isWarmName(n)).toBe(false)
  })
})

describe('warm monitor', () => {
  const cold = (over: Partial<DayRow> = {}) => days(w.last7.from, w.last7.to, { spend: 100, ...over })
  const warm = (over: Partial<DayRow> = {}) =>
    days(w.last7.from, w.last7.to, { campaign_id: 'w1', campaign_name: 'RT_Site_Visitors', adset_id: 'ws1', spend: 10, ...over })

  it('says nothing when there are no warm campaigns', () => {
    expect(warmIssues(cold(), [], TODAY, ecom)).toHaveLength(0)
  })

  it('flags warm share over the max for ecommerce but not for info products', () => {
    const rows = [...cold({ spend: 60 }), ...warm({ spend: 40 })] // 40%
    expect(warmIssues(rows, [], TODAY, ecom).map((i) => `${i.rule}:${i.key}`)).toEqual(['warm_share:high'])
    expect(warmIssues(rows, [], TODAY, info).filter((i) => i.rule === 'warm_share')).toHaveLength(0)
  })

  it('flags warm share under 5%', () => {
    const rows = [...cold({ spend: 100 }), ...warm({ spend: 3 })]
    expect(warmIssues(rows, [], TODAY, ecom).map((i) => `${i.rule}:${i.key}`)).toEqual(['warm_share:low'])
  })

  it('treats ad sets targeting custom audiences as warm even without a warm name', () => {
    const rows = [...cold({ spend: 60 }), ...days(w.last7.from, w.last7.to, { campaign_id: 'c9', campaign_name: 'Site visitors 30d', adset_id: 's9', spend: 40 })]
    expect(warmIssues(rows, [], TODAY, ecom)).toHaveLength(0)
    const st = [status({ entity_id: 's9', campaign_id: 'c9', uses_custom_audience: true })]
    expect(warmIssues(rows, st, TODAY, ecom).map((i) => i.rule)).toEqual(['warm_share'])
  })

  it('counts an Advantage+ audience ad set as cold, even one called Retargeting', () => {
    // Kado stores uses_custom_audience false when Advantage+ audience is on.
    const rows = days(w.last7.from, w.last7.to, { campaign_id: 'c1', campaign_name: 'Brand_RT', adset_id: 'a1', adset_name: 'Retargeting', spend: 100 })
    const st = [status({ entity_id: 'a1', name: 'Retargeting', campaign_id: 'c1', campaign_name: 'Brand_RT', uses_custom_audience: false })]
    expect(warmIssues(rows, st, TODAY, ecom)).toHaveLength(0)
  })

  it('judges warm per ad set, not for the whole campaign', () => {
    const rows = [
      ...days(w.last7.from, w.last7.to, { campaign_id: 'c1', campaign_name: 'Main', adset_id: 'a1', spend: 80 }),
      ...days(w.last7.from, w.last7.to, { campaign_id: 'c1', campaign_name: 'Main', adset_id: 'a2', spend: 20 }),
    ]
    const st = [
      status({ entity_id: 'a1', campaign_id: 'c1', uses_custom_audience: false }),
      status({ entity_id: 'a2', campaign_id: 'c1', uses_custom_audience: true }),
    ]
    // 20% warm: inside 5-30% for ecommerce, so no warm share alert.
    expect(warmIssues(rows, st, TODAY, ecom).filter((i) => i.rule === 'warm_share')).toHaveLength(0)
  })

  it('flags warm frequency 5+', () => {
    const rows = [...cold({ spend: 85 }), ...warm({ spend: 15 })]
    const st = [status({ level: 'campaign', entity_id: 'w1', name: 'RT_Site_Visitors', frequency_7d: 6.2 })]
    const issues = warmIssues(rows, st, TODAY, ecom)
    expect(issues.map((i) => `${i.rule}:${i.key}`)).toEqual(['warm_frequency:campaign:w1'])
    expect(issues[0].detail).toContain('6.2 times')
  })

  it('flags warm ROAS not beating cold (purchase clients)', () => {
    const rows = [...cold({ spend: 85, purchases: 1, purchase_value: 255 }), ...warm({ spend: 15, purchases: 0, purchase_value: 30 })]
    // cold 3.0x, warm 2.0x
    const issues = warmIssues(rows, [], TODAY, ecom)
    expect(issues.map((i) => `${i.rule}:${i.key}`)).toEqual(['warm_vs_cold:roas'])
    expect(issues[0].detail).toContain('warm Meta ROAS 2.00x vs cold 3.00x')
    const good = [...cold({ spend: 85, purchases: 1, purchase_value: 255 }), ...warm({ spend: 15, purchases: 1, purchase_value: 90 })]
    expect(warmIssues(good, [], TODAY, ecom)).toHaveLength(0)
  })

  it('flags warm cost per lead not beating cold (lead clients), in their words', () => {
    // cold: $595 for 7 leads = $85; warm: $105 for 1 lead = $105
    const rows = [...cold({ spend: 85, leads: 1 }), ...warm({ spend: 15, leads: 0 }), row({ date: w.last7.to, campaign_id: 'w1', campaign_name: 'RT_Site_Visitors', spend: 0, leads: 1 })]
    const issues = warmIssues(rows, [], TODAY, leadGen)
    expect(issues.map((i) => `${i.rule}:${i.key}`)).toEqual(['warm_vs_cold:cpa'])
    expect(issues[0].detail).toContain('cost per lead $105 vs cold $85')
  })

  it('skips warm vs cold when either side is too small', () => {
    const rows = [...cold({ spend: 95, purchases: 1, purchase_value: 300 }), ...warm({ spend: 5, purchases: 0, purchase_value: 0 })]
    expect(warmIssues(rows, [], TODAY, ecom).filter((i) => i.rule === 'warm_vs_cold')).toHaveLength(0)
  })
})

describe('retargeting not fully warm', () => {
  it('names active retargeting ad sets that Meta can expand, once', () => {
    const out = warmNotLockedIssues([
      status({ entity_id: 'a', name: 'Retargeting', campaign_name: 'Cold_V1' }),
      status({ entity_id: 'b', name: 'Retargeting_CT', campaign_name: 'Cold_V1' }),
      status({ entity_id: 'c', name: 'Broad' }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ rule: 'warm_not_locked', key: 'adsets' })
    expect(out[0].title).toBe('Retargeting ad sets "Retargeting", "Retargeting_CT" aren\'t fully warm')
  })

  it('skips locked, paused, unknown and Kado test ad sets', () => {
    expect(
      warmNotLockedIssues([
        status({ name: 'Retargeting', uses_custom_audience: true }),
        status({ name: 'Retargeting', effective_status: 'PAUSED' }),
        status({ name: 'Retargeting', uses_custom_audience: null }),
        status({ name: 'T_RT_1', campaign_name: 'TEST_RT_Client' }),
      ])
    ).toHaveLength(0)
  })

  it('counts a retargeting campaign name too', () => {
    expect(warmNotLockedIssues([status({ name: 'Ad Set 1', campaign_name: 'Retargeting 30d' })])[0].title).toContain("isn't fully warm")
  })
})

describe('message', () => {
  it('says what Kado saw and what to do, with no lesson and no em dashes', () => {
    const rows = [...days(w.prior7.from, w.prior7.to, { impressions: 10000 }), ...days(w.last7.from, w.last7.to, { impressions: 7000 })]
    const st = [status({ limited_days: 4 })]
    const issues = evaluateDiagnostics(rows, st, TODAY, ecom)
    expect(issues.map((i) => i.rule).sort()).toEqual(['cpm_jump', 'learning_limited'])
    const m = formatIssues('OKO', issues)
    expect(m.title).toContain('OKO: ad account checks')
    expect(m.body).not.toContain('means')
    expect(m.body).toContain('_Do:_')
    expect(m.title + m.body).not.toMatch(/—/)
  })
})
