import { describe, expect, it } from 'vitest'
import { warmAudienceSpecs } from '../creativeTesting/warmAudiences'

const ctx = { pixelId: 'PX', pageId: 'PG', instagramId: 'IG', metaEvent: 'PURCHASE' as const }

describe('warm audiences', () => {
  it('names say HOT, WARM or EXCLUDE plus what it is and its window', () => {
    const names = warmAudienceSpecs(ctx, ['V1']).map((s) => s.name)
    expect(names).toEqual([
      'HOT | Added to cart or started checkout | 14 days | Kado',
      'WARM | Website visitors | 30 days | Kado',
      'WARM | Video viewers 50%+ | 90 days | Kado',
      'WARM | Facebook page engagers | 90 days | Kado',
      'WARM | Instagram engagers | 90 days | Kado',
      'EXCLUDE | Purchasers | 180 days | Kado',
    ])
    expect(JSON.stringify(warmAudienceSpecs(ctx, ['V1']))).not.toMatch(/[–—]/)
  })

  it('hot = add to cart or checkout on the pixel, 14 days', () => {
    const hot = warmAudienceSpecs(ctx, [])[0]
    const rule = JSON.parse(String(hot.params!.rule))
    expect(rule.inclusions.rules).toHaveLength(2)
    expect(rule.inclusions.rules[0].event_sources).toEqual([{ id: 'PX', type: 'pixel' }])
    expect(rule.inclusions.rules[0].retention_seconds).toBe(14 * 86400)
    expect(rule.inclusions.rules.map((r: any) => r.filter.filters[0].value)).toEqual(['AddToCart', 'InitiateCheckout'])
  })

  it('skips what the client has no source for', () => {
    const s = warmAudienceSpecs({ ...ctx, instagramId: null, metaEvent: 'LEAD' }, [])
    expect(s.find((x) => x.key === 'hot_cart')?.params).toBeNull()
    expect(s.find((x) => x.key === 'warm_video')?.skip).toMatch(/No ad videos/)
    expect(s.find((x) => x.key === 'warm_ig')?.params).toBeNull()
    expect(s.find((x) => x.key === 'exclude_buyers')?.name).toBe('EXCLUDE | Leads | 180 days | Kado')
  })
})
