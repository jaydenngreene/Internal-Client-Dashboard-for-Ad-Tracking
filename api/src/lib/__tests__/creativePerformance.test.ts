import { describe, expect, it, vi } from 'vitest'
vi.mock('../../db', () => ({ db: { query: vi.fn(async () => ({ rows: [] })) } }))
import { AdSums, computeMetrics, kindAverage, rankTop } from '../creativePerformance'
import { avgSeconds } from '../../jobs/adCosts/facebook'

const ad = (o: Partial<AdSums> = {}): AdSums => ({
  adId: '1', adName: 'Ad', campaignName: 'C', adsetName: 'S', kind: 'video',
  spend: 100, impressions: 10_000, linkClicks: 150, outboundClicks: 120, addToCarts: 30,
  kadoPurchases: 4, kadoRevenue: 300, metaPurchases: 5, metaRevenue: 350,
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
    expect([k.purchases, k.roas, k.cpa]).toEqual([4, 3, 25])
    const m = computeMetrics(ad(), 'meta')
    expect([m.purchases, m.roas, m.cpa]).toEqual([5, 3.5, 20])
    expect([m.kadoRoas, m.metaRoas]).toEqual([3, 3.5])
  })
  it('works out the click numbers', () => {
    const m = computeMetrics(ad(), 'kado')
    expect(m.ctr).toBeCloseTo(0.015)
    expect(m.cpm).toBe(10)
    expect(m.cpc).toBeCloseTo(0.667, 2)
    expect(m.atcRate).toBeCloseTo(0.2)
  })
  it('has no video numbers for a static, and no division by zero', () => {
    expect(computeMetrics(ad({ kind: 'static' }), 'kado').video).toBeNull()
    const z = computeMetrics(ad({ impressions: 0, linkClicks: 0, spend: 0, kadoPurchases: 0, watchSecPlays: 0, lengthSec: null }), 'kado')
    expect([z.ctr, z.cpm, z.cpc, z.roas, z.cpa, z.video!.hookRate, z.video!.avgWatchSec, z.video!.avgPctWatched]).toEqual([null, null, null, null, null, null, null, null])
  })
})

describe('the top 3', () => {
  it('ranks by ROAS among ads with 2+ purchases and $50+ spent', () => {
    const list = rankTop(
      [
        ad({ adId: 'a', kadoRevenue: 200 }),
        ad({ adId: 'b', kadoRevenue: 500 }),
        ad({ adId: 'c', kadoRevenue: 900, kadoPurchases: 1 }), // one lucky sale
        ad({ adId: 'd', kadoRevenue: 900, spend: 40 }), // too little spend
        ad({ adId: 'e', kadoRevenue: 400 }),
        ad({ adId: 'f', kadoRevenue: 300 }),
        ad({ adId: 's', kind: 'static', kadoRevenue: 5000 }),
      ],
      'video',
      'kado'
    )
    expect(list.ads.map((a) => a.adId)).toEqual(['b', 'e', 'f'])
    expect(list).toMatchObject({ ran: 6, qualified: 4, note: null })
  })
  it('says so when fewer than 3 qualify', () => {
    const one = rankTop([ad({ adId: 'a' }), ad({ adId: 'b', kadoPurchases: 0 })], 'video', 'kado')
    expect(one.ads).toHaveLength(1)
    expect(one.note).toBe('Only 1 of 2 video ads had 2+ purchases and $50+ spent, so only one is shown.')
    expect(rankTop([ad({ kadoPurchases: 1 })], 'video', 'kado').note).toBe('1 video ad ran, but none had 2+ purchases and $50+ spent.')
    expect(rankTop([ad()], 'static', 'kado').note).toBe('No static ads ran in this period.')
  })
})

describe('the client average', () => {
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
