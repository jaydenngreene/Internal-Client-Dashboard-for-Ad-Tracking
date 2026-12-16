import { describe, expect, it, vi } from 'vitest'
vi.mock('../../db', () => ({ db: { query: vi.fn(async () => ({ rows: [] })) } }))
import { AdSums, bestRates, computeMetrics, creativeScore, forecast, forecastTargets, isWarm, kindAverage, rankTop } from '../creativePerformance'
import { avgSeconds } from '../../jobs/adCosts/facebook'

const ad = (o: Partial<AdSums> = {}): AdSums => ({
  adId: '1', adName: 'Ad', campaignName: 'C', adsetName: 'S', kind: 'video', warm: null,
  spend: 200, impressions: 10_000, linkClicks: 150, outboundClicks: 120, addToCarts: 30,
  kadoPurchases: 4, kadoRevenue: 600, metaPurchases: 5, metaRevenue: 700,
  plays: 4000, views3s: 2500, thruplays: 800, p25: 2000, p50: 1200, p75: 800, p95: 500, p100: 400,
  watchSecTotal: 4000 * 6, watchSecPlays: 4000, lengthSec: 20, thumbnailUrl: null, firstDate: '2026-10-01', lastDate: '2026-12-14',
  ...o,
})

describe('the numbers for one ad', () => {
  it('works out hook rate, hold rate, retention and watch time', () => {
    const m = computeMetrics(ad(), 'kado')
    expect(m.video!.hookRate).toBeCloseTo(0.25)
    expect(m.video!.holdRate).toBeCloseTo(0.32)
    expect(m.video!.retention.map((r) => r.pct)).toEqual([100, 50, 30, 20, 12.5, 10])
    expect(m.video!.bodyRetention).toBeCloseTo(0.4)
    expect(m.video!.avgWatchSec).toBe(6)
    expect(m.video!.avgPctWatched).toBeCloseTo(0.3)
  })
  it('leaves hold rate and 95% unknown until Meta has reported them', () => {
    const m = computeMetrics(ad({ thruplays: null, p95: null }), 'kado')
    expect(m.video!.holdRate).toBeNull()
    expect(m.video!.retention[4]).toEqual({ point: '95%', pct: null })
    const avg = kindAverage([ad({ thruplays: null }), ad({ thruplays: 1000 })], 'video', 'kado')!
    expect(avg.video!.thruplays).toBe(1000)
    expect(kindAverage([ad({ thruplays: null })], 'video', 'kado')!.video!.holdRate).toBeNull()
  })
  it('uses the decision source for purchases and ROAS, and shows both ROAS', () => {
    const k = computeMetrics(ad(), 'kado')
    expect([k.purchases, k.roas, k.cpa]).toEqual([4, 3, 50])
    const m = computeMetrics(ad(), 'meta')
    expect([m.purchases, m.roas, m.cpa]).toEqual([5, 3.5, 40])
    expect([m.kadoRoas, m.metaRoas]).toEqual([3, 3.5])
  })
  it('works out the click numbers', () => {
    const m = computeMetrics(ad(), 'kado')
    expect(m.ctr).toBeCloseTo(0.015)
    expect(m.cpm).toBe(20)
    expect(m.cpc).toBeCloseTo(1.333, 2)
    expect(m.atcRate).toBeCloseTo(0.2)
  })
  it('has no video numbers for a static, and no division by zero', () => {
    expect(computeMetrics(ad({ kind: 'static' }), 'kado').video).toBeNull()
    const z = computeMetrics(ad({ impressions: 0, linkClicks: 0, spend: 0, kadoPurchases: 0, watchSecPlays: 0, lengthSec: null }), 'kado')
    expect([z.ctr, z.cpm, z.cpc, z.roas, z.cpa, z.video!.hookRate, z.video!.avgWatchSec, z.video!.avgPctWatched]).toEqual([null, null, null, null, null, null, null, null])
  })
})

describe('the top 3', () => {
  it('only lets in ads with $150+, 5,000+ impressions, 100+ clicks and 3+ purchases', () => {
    const list = rankTop(
      [
        ad({ adId: 'ok' }),
        ad({ adId: 'spend', spend: 149 }),
        ad({ adId: 'impr', impressions: 4999 }),
        ad({ adId: 'clicks', linkClicks: 99 }),
        ad({ adId: 'sales', kadoPurchases: 2 }),
      ],
      'video',
      'kado'
    )
    expect(list.ads.map((a) => a.adId)).toEqual(['ok'])
    expect(list.note).toBe('Only 1 of 5 video ads had $150+ spent, 5,000+ impressions, 100+ link clicks and 3+ purchases, so only one is shown.')
  })
  it('ranks by the creative score, not by ROAS or purchases', () => {
    const list = rankTop(
      [
        ad({ adId: 'rich', kadoRevenue: 5000, kadoPurchases: 40 }), // sells most, average creative
        ad({ adId: 'clicks', linkClicks: 300 }), // double CTR (and half the cart rate)
        ad({ adId: 'carts', addToCarts: 60 }), // double cart rate
        ad({ adId: 'hook', views3s: 5000 }), // double hook rate
        ad({ adId: 'static', kind: 'static', linkClicks: 900 }),
      ],
      'video',
      'kado'
    )
    expect(list.ads[0].adId).toBe('carts')
    expect(list.ads.at(-1)!.adId).toBe('rich') // the top seller, with average rates, ranks last
    expect(list.ads.map((a) => a.adId)).not.toContain('static')
    expect(list.ads[0].score).toBeGreaterThan(1)
  })
  it('returns up to 5, and only explains a short list under 3', () => {
    const many = Array.from({ length: 7 }, (_, i) => ad({ adId: `a${i}`, linkClicks: 150 + i * 10 }))
    const five = rankTop(many, 'video', 'kado')
    expect(five.ads).toHaveLength(5)
    expect(five).toMatchObject({ qualified: 7, note: null })
    expect(rankTop(many.slice(0, 4), 'video', 'kado').note).toBeNull()
  })
  it('says so when nothing qualifies or nothing ran', () => {
    expect(rankTop([ad({ kadoPurchases: 1 })], 'video', 'kado').note).toBe(
      '1 video ad ran, but none had $150+ spent, 5,000+ impressions, 100+ link clicks and 3+ purchases.'
    )
    expect(rankTop([ad()], 'catalog', 'kado').note).toBe('No catalog ads ran in this period.')
  })
})

describe('the creative score', () => {
  const avg = computeMetrics(ad(), 'kado')
  it('weights CTR and cart rate 30% each, hook and hold 20% each, against the average', () => {
    const m = computeMetrics(ad({ linkClicks: 300, addToCarts: 60 }), 'kado') // CTR 2x, cart rate 1x
    const { score, parts } = creativeScore(m, avg, 'video')
    expect(parts.map((p) => [p.key, p.weight])).toEqual([['ctr', 0.3], ['atcRate', 0.3], ['hookRate', 0.2], ['holdRate', 0.2]])
    expect(score).toBeCloseTo(0.3 * 2 + 0.3 * 1 + 0.2 + 0.2)
  })
  it('caps any one rate at 3x the average', () => {
    const m = computeMetrics(ad({ addToCarts: 1500 }), 'kado') // 50x the cart rate
    expect(creativeScore(m, avg, 'video').parts.find((p) => p.key === 'atcRate')!.vsAverage).toBe(3)
  })
  it('hands hold rate its share when Meta has not reported it yet', () => {
    const m = computeMetrics(ad({ thruplays: null }), 'kado')
    const { parts } = creativeScore(m, avg, 'video')
    expect(parts.map((p) => p.key)).toEqual(['ctr', 'atcRate', 'hookRate'])
    expect(parts.reduce((t, p) => t + p.weight, 0)).toBeCloseTo(1)
    expect(parts[0].weight).toBeCloseTo(0.375)
  })
  it('scores statics and catalog ads on CTR and cart rate only', () => {
    expect(creativeScore(computeMetrics(ad({ kind: 'static' }), 'kado'), avg, 'static').parts.map((p) => [p.key, p.weight])).toEqual([['ctr', 0.5], ['atcRate', 0.5]])
    expect(creativeScore(avg, null, 'video').score).toBeNull()
  })
})

describe('the client average', () => {
  it('shows spend, purchases and impressions per ad, not the total', () => {
    const avg = kindAverage([ad({ spend: 100, kadoPurchases: 2 }), ad({ spend: 300, kadoPurchases: 6 })], 'video', 'kado')!
    expect(avg.spend).toBe(200)
    expect(avg.purchases).toBe(4)
    expect(avg.impressions).toBe(10_000)
    expect(avg.ctr).toBeCloseTo(0.015) // rates unchanged
  })
  it('works out hold rate only from ads Meta reported ThruPlays for', () => {
    const avg = kindAverage([ad({ thruplays: 1000, views3s: 2000 }), ad({ thruplays: null, views3s: 8000 })], 'video', 'kado')!
    expect(avg.video!.holdRate).toBeCloseTo(0.5)
  })
  it('pools every ad of that kind with 1,000+ impressions', () => {
    const avg = kindAverage([ad({ views3s: 2000 }), ad({ views3s: 3000 }), ad({ views3s: 9000, impressions: 500 }), ad({ kind: 'static' })], 'video', 'kado')!
    expect(avg.video!.hookRate).toBeCloseTo(0.25)
    expect(avg.video!.avgPctWatched).toBeCloseTo(0.3)
    expect(kindAverage([ad({ impressions: 10 })], 'video', 'kado')).toBeNull()
  })
})

describe("Meta's average watch time", () => {
  it('reads the decimal seconds', () => {
    expect(avgSeconds([{ action_type: 'video_view', value: '6.4' }])).toBe(6.4)
    expect(avgSeconds(undefined)).toBeNull()
  })
})

describe('the what-if forecast', () => {
  // 10,000 impressions, CTR 1.5%, 150 clicks, cart rate 20% (30 carts), 4 purchases (13.3% of carts), $150 order, $200 spend.
  const m = computeMetrics(ad(), 'kado')
  it('keeps spend, CPM, cart-to-purchase and order value, and moves the rate', () => {
    const f = forecast(m, [{ label: 'CTR to 3%', ctr: 0.03 }])!
    expect(f.now.purchases).toBeCloseTo(4)
    expect(f.rows[0].purchases).toBeCloseTo(8)
    expect(f.rows[0].revenue).toBeCloseTo(1200)
    expect(f.rows[0].cpa).toBeCloseTo(25)
    expect(f.rows[0].roas).toBeCloseTo(6)
    expect(f.rows[0].extraPurchases).toBeCloseTo(4)
    expect(f.rows[0].extraRevenue).toBeCloseTo(600)
  })
  it('has no forecast without clicks, carts or purchases', () => {
    expect(forecast(computeMetrics(ad({ addToCarts: 0 }), 'kado'), [])).toBeNull()
    expect(forecast(computeMetrics(ad({ kadoPurchases: 0 }), 'kado'), [])).toBeNull()
  })
  it('offers the client average, the best ad and +25%, only when they are higher', () => {
    const avg = computeMetrics(ad({ linkClicks: 200, addToCarts: 20 }), 'kado') // CTR 2% (higher), cart rate 10% (lower)
    const labels = forecastTargets(m, avg, { ctr: 0.04, atcRate: 0.3 }).map((t) => t.label)
    expect(labels).toEqual([
      'CTR to 2.00% (client average)',
      'CTR to 4.00% (best ad of this kind)',
      'CTR to 1.88% (25% better)',
      'Add-to-cart rate to 30.0% (best ad of this kind)',
      'Add-to-cart rate to 25.0% (25% better)',
      'CTR and add-to-cart rate both 25% better',
    ])
  })
  it('finds the best rates among qualifying ads of the same kind, not counting this ad', () => {
    const best = bestRates(
      [ad({ adId: 'me', linkClicks: 900 }), ad({ adId: 'b', linkClicks: 250 }), ad({ adId: 'tiny', linkClicks: 900, spend: 10 }), ad({ adId: 's', kind: 'static', linkClicks: 900 })],
      'video', 'kado', 'me'
    )
    expect(best.ctr).toBeCloseTo(0.025)
  })
})

describe('the retargeting tag', () => {
  it("uses Meta's custom-audience flag, then GCG's names", () => {
    expect(isWarm(true, ['Prospecting'])).toBe(true)
    expect(isWarm(false, ['TEST_Campaign', 'RT_ATC_7d', 'Ad'])).toBe(true)
    expect(isWarm(undefined, ['Sales', 'ATC_ABC_Audience', 'Ad'])).toBe(true)
    expect(isWarm(null, [null, null, 'Abandoned_Cart_Retargeting_2'])).toBe(true)
    expect(isWarm(false, ['COLD_Broad', 'Ad Set 1', 'VSU_UGC'])).toBe(false)
    expect(isWarm(undefined, ['COLD_Broad', 'Ad Set 1', 'Startup_Story'])).toBeNull() // "start" and "art" aren't "RT"
  })
})
