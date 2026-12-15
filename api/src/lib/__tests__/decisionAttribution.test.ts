import { describe, expect, it, vi } from 'vitest'
vi.mock('../../db', () => ({ db: { query: vi.fn() } }))
import { AdIndexRow, ClickSession, clickPlatform, isPaidClick, matchClick, pickDecisionClick } from '../decisionAttribution'

const buy = new Date('2026-12-10T20:00:00Z')
const s = (over: Partial<ClickSession>): ClickSession => ({
  id: 'x', utm_source: null, utm_medium: null, utm_campaign: null, utm_term: null, utm_content: null,
  fbclid: null, gclid: null, msclkid: null, ttclid: null, started_at: '2026-12-09T12:00:00Z', ...over,
})
const ads: AdIndexRow[] = [
  { platform: 'facebook_ads', campaign_id: 'c1', campaign_name: 'Prospecting', adset_id: 's1', adset_name: 'Broad', ad_id: 'a1', ad_name: 'UGC_Hook_1' },
  { platform: 'facebook_ads', campaign_id: 'c1', campaign_name: 'Prospecting', adset_id: 's2', adset_name: 'LAL', ad_id: 'a2', ad_name: 'UGC_Hook_1' },
  { platform: 'facebook_ads', campaign_id: 'c1', campaign_name: 'Prospecting', adset_id: 's2', adset_name: 'LAL', ad_id: 'a3', ad_name: 'Static_2' },
  { platform: 'facebook_ads', campaign_id: 'c9', campaign_name: 'Retargeting', adset_id: 's9', adset_name: 'Warm', ad_id: 'a9', ad_name: 'Static_2' },
]

describe('which click counts', () => {
  it('organic does not steal: a later direct or organic visit leaves credit on the paid click', () => {
    const paid = s({ id: 'paid', utm_source: 'facebook', utm_medium: 'cpc', started_at: '2026-12-08T12:00:00Z' })
    const direct = s({ id: 'direct', started_at: '2026-12-10T19:00:00Z' })
    const organic = s({ id: 'organic', utm_source: 'instagram', utm_medium: 'social', started_at: '2026-12-10T19:30:00Z' })
    expect(pickDecisionClick([paid, direct, organic], buy)?.id).toBe('paid')
  })
  it('a paid click 8 days before gets nothing', () => {
    expect(pickDecisionClick([s({ fbclid: 'fb', started_at: '2026-12-02T19:00:00Z' })], buy)).toBeNull()
    expect(pickDecisionClick([s({ fbclid: 'fb', started_at: '2026-12-03T20:30:00Z' })], buy)).not.toBeNull()
  })
  it('fbclid alone is paid and Meta', () => {
    const c = s({ fbclid: 'abc' })
    expect(isPaidClick(c)).toBe(true)
    expect(clickPlatform(c)).toBe('facebook_ads')
    expect(matchClick(c, ads)).toMatchObject({ platform: 'facebook_ads', matchLevel: 'unmatched_paid' })
  })
  it('the last paid click wins across two visitors (phone and laptop)', () => {
    const phone = s({ id: 'phone', visitor_id: 'v1', fbclid: 'p', utm_content: 'a1', started_at: '2026-12-09T01:00:00Z' })
    const laptop = s({ id: 'laptop', visitor_id: 'v2', utm_source: 'fb', utm_medium: 'paid', utm_content: 'a3', started_at: '2026-12-10T18:00:00Z' })
    expect(pickDecisionClick([laptop, phone], buy)?.id).toBe('laptop')
  })
  it('clicks after the purchase do not count', () => {
    expect(pickDecisionClick([s({ fbclid: 'x', started_at: '2026-12-10T21:00:00Z' })], buy)).toBeNull()
  })
})

describe('tying the click to an ad', () => {
  it('ad id first', () => {
    expect(matchClick(s({ fbclid: 'x', utm_content: 'a2', utm_campaign: 'c1' }), ads)).toMatchObject({ matchLevel: 'ad_id', adId: 'a2', adsetId: 's2' })
  })
  it('ad name inside its campaign, not another campaign with the same name', () => {
    const m = matchClick(s({ utm_source: 'facebook', utm_medium: 'cpc', utm_campaign: 'Retargeting', utm_content: 'Static_2' }), ads)
    expect(m).toMatchObject({ matchLevel: 'ad_name', adId: 'a9', campaignId: 'c9' })
  })
  it('a duplicated ad name is narrowed by the ad set in utm_term', () => {
    const m = matchClick(s({ fbclid: 'x', utm_campaign: 'Prospecting', utm_term: 'LAL', utm_content: 'UGC_Hook_1' }), ads)
    expect(m).toMatchObject({ matchLevel: 'ad_name', adId: 'a2' })
  })
  it('falls back to ad set, then campaign', () => {
    expect(matchClick(s({ fbclid: 'x', utm_campaign: 'c1', utm_term: 's1', utm_content: 'gone' }), ads)).toMatchObject({ matchLevel: 'adset', adsetId: 's1', adId: null })
    expect(matchClick(s({ fbclid: 'x', utm_campaign: 'c1', utm_content: 'UGC_Hook_1' }), ads)).toMatchObject({ matchLevel: 'campaign', campaignId: 'c1' })
  })
  it('a paid click on another platform does not match Meta ads', () => {
    expect(matchClick(s({ gclid: 'g', utm_content: 'a1' }), ads)).toMatchObject({ platform: 'google_ads', matchLevel: 'unmatched_paid' })
  })
})
