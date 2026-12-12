import { describe, it, expect } from 'vitest'
import { adsetParams, checkUrlTags, cleanLandingUrl, creativeParams, etMidnight, manualAdText, STANDARD_URL_TAGS } from '../creativeTesting/metaBuilder'

const ctx = { token: 't', account: 'act_1', pixelId: 'px', pageId: 'pg', instagramId: null, countries: ['US'], minAge: 18, urlTags: STANDARD_URL_TAGS , metaEvent: 'PURCHASE' as const}

describe('Meta builder', () => {
  it('starts at 12AM Eastern with the right offset, DST included', () => {
    expect(etMidnight('2026-12-14')).toBe('2026-12-14T00:00:00-05:00')
    expect(etMidnight('2027-07-05')).toBe('2027-07-05T00:00:00-04:00')
    expect(etMidnight('2027-03-14')).toBe('2027-03-14T00:00:00-05:00') // DST starts at 2AM that day
    expect(etMidnight('2027-11-07')).toBe('2027-11-07T00:00:00-04:00') // DST ends at 2AM that day
  })
  it('standard link tags pass; tags Kado could not match are refused', () => {
    expect(checkUrlTags(STANDARD_URL_TAGS)).toEqual([])
    expect(checkUrlTags('utm_source=facebook&utm_medium=cpc&utm_campaign={{campaign.id}}&utm_content={{ad.id}}')).toEqual([])
    expect(checkUrlTags('utm_source=facebook&utm_campaign={{campaign.name}}&utm_content={{ad.name}}')).toHaveLength(2)
    expect(checkUrlTags('')).toHaveLength(3)
  })
  it('landing pages lose old tracking and Shopify search leftovers, keep the variant', () => {
    expect(cleanLandingUrl('https://dwappeal.com/products/comedy-legends?_pos=2&_psq=come&_psid=f42&_ss=e')).toBe('https://dwappeal.com/products/comedy-legends')
    expect(cleanLandingUrl('https://x.com/products/a?variant=9&utm_source=ig#top')).toBe('https://x.com/products/a?variant=9')
  })
  it('ad set: budget in cents, Purchase on the pixel, Advantage+ audience, 7d click 1d view, no placements listed', () => {
    const p = adsetParams(ctx, { name: 'T', campaignId: 'c', dailyBudget: 12.43, launchDate: '2026-12-14' }) as any
    expect(p.daily_budget).toBe(1243)
    expect(p.promoted_object).toEqual({ pixel_id: 'px', custom_event_type: 'PURCHASE' })
    expect(p.targeting.targeting_automation.advantage_audience).toBe(1)
    expect(p.targeting.publisher_platforms).toBeUndefined()
    expect(p.attribution_spec).toHaveLength(2)
    expect(p.start_time).toBe('2026-12-14T00:00:00-05:00')
    expect(p.end_time).toBeUndefined()
  })
  it('creative: the link tags on every ad, enhancements off, story image on stories and reels', () => {
    const c = creativeParams(ctx, { name: 'n', primaryText: 'p', headline: 'h', description: 'd', link: 'https://x.com/', feedHash: 'F', storyHash: 'S' }) as any
    expect(c.url_tags).toBe(STANDARD_URL_TAGS)
    const feats = c.degrees_of_freedom_spec.creative_features_spec
    expect(feats.standard_enhancements).toBeUndefined()
    expect(feats.image_touchups).toEqual({ enroll_status: 'OPT_OUT' })
    expect(Object.values(feats).every((v: any) => v.enroll_status === 'OPT_OUT')).toBe(true)
    const story = c.asset_feed_spec.asset_customization_rules.find((r: any) => r.image_label.name === 'kado_story')
    expect(story.customization_spec.instagram_positions).toEqual(['story', 'reels'])
    expect(c.asset_feed_spec.bodies).toHaveLength(1)
  })
  it('the manual-upload text has the exact name and URL parameters', () => {
    const t = manualAdText({
      concept_id: 'T_26W51_COLD_A1_01_Meme_POV', format: 'meme', hook_type: 'pov', on_image_headline: 'x', primary_text: 'p', ad_headline: 'h',
      ad_description: 'd', landing_url: 'https://x.com/products/a?_pos=1', products: [], compliance: 'pass', compliance_note: null, image_url: null, image_url_916: null,
    }, STANDARD_URL_TAGS)
    expect(t).toContain('`T_26W51_COLD_A1_01_Meme_POV`')
    expect(t).toContain(STANDARD_URL_TAGS)
    expect(t).toContain('https://x.com/products/a\n')
  })
})
