import { describe, it, expect, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn() } }))

import { averageOf, toWinner } from '../creativeTesting/accountWinners'
import type { AdMetrics, RankedAd } from '../creativePerformance'

const metrics = (over: Partial<AdMetrics> = {}): AdMetrics => ({
  spend: 1902.5432, impressions: 34681, cpm: 54.86, linkClicks: 1696, ctr: 0.048903, cpc: 1.12, outboundClicks: 1500, outboundCtr: 0.0432,
  addToCarts: 483, atcRate: 0.284787, purchases: 41, revenue: 6100, roas: 3.20634, cpa: 46.4035, kadoPurchases: 41, kadoRoas: 3.2, metaPurchases: 50, metaRoas: 3.9,
  video: { plays: 30000, views3s: 19164, hookRate: 0.552579, holdRate: 0.319714, thruplays: 6127, retention: [], bodyRetention: 0.5, avgWatchSec: 7, lengthSec: 20, avgPctWatched: 0.35 },
  ...over,
})

const ad: RankedAd = {
  adId: '120200000000000001', adName: 'VSU_UGC', campaignName: 'Cold', thumbnailUrl: 'https://x/t.jpg', firstDate: '2026-10-01', lastDate: '2026-12-14', warm: false,
  score: 2.04567, scoreParts: [{ key: 'ctr', weight: 0.3, vsAverage: 1.4321 }, { key: 'atcRate', weight: 0.3, vsAverage: 2.5 }, { key: 'hookRate', weight: 0.2, vsAverage: 1.1 }, { key: 'holdRate', weight: 0.2, vsAverage: 0.95 }],
  metrics: metrics(),
}

describe('account winners for the agents', () => {
  it('keeps the rates, score, money and copy, rounded and in snake_case', () => {
    const copy = { primary_text: 'Real buckets', headline: 'Shop now', description: null, landing_url: 'https://x/p', asset_url: null }
    const w = toWinner(ad, 1, copy)
    expect(w).toMatchObject({
      rank: 1, ad_id: '120200000000000001', ad_name: 'VSU_UGC', retargeting: false, score: 2.05,
      spend: 1902.54, purchases: 41, roas: 3.21, cpa: 46.4, ctr: 0.0489, atc_rate: 0.2848, hook_rate: 0.5526, hold_rate: 0.3197,
      vs_average: { ctr: 1.43, atc_rate: 2.5, hook_rate: 1.1, hold_rate: 0.95 },
      copy,
    })
  })

  it('statics have no hook or hold rate, and missing copy is empty, never invented', () => {
    const w = toWinner({ ...ad, metrics: metrics({ video: null }), scoreParts: [] }, 2, undefined)
    expect(w.hook_rate).toBeNull()
    expect(w.hold_rate).toBeNull()
    expect(w.copy).toEqual({ primary_text: null, headline: null, description: null, landing_url: null, asset_url: null })
  })

  it('averages carry the same rates', () => {
    expect(averageOf(metrics())).toEqual({ ctr: 0.0489, atc_rate: 0.2848, hook_rate: 0.5526, hold_rate: 0.3197, roas: 3.21, cpa: 46.4 })
    expect(averageOf(null)).toBeNull()
  })
})
