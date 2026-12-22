import { describe, it, expect, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn() } }))

import { checkReport, pickEarlySignals, pickFading, reportBlocks, VideoReportData, VideoWinner } from '../creativeTesting/videoReport'
import { AdSums, computeMetrics } from '../creativePerformance'

const sums = (over: Partial<AdSums> = {}): AdSums => ({
  adId: '1001', adName: 'UGC_Hook_A', campaignName: 'Cold', adsetName: 'Test', kind: 'video', warm: false,
  spend: 200, impressions: 10000, linkClicks: 150, outboundClicks: 140, addToCarts: 20,
  kadoPurchases: 3, kadoRevenue: 300, metaPurchases: 3, metaRevenue: 300,
  plays: 8000, views3s: 2500, thruplays: 500, p25: 3000, p50: 2000, p75: 1200, p95: 600, p100: 500,
  watchSecTotal: 40000, watchSecPlays: 8000, lengthSec: 20, thumbnailUrl: null, firstDate: '2026-12-10', lastDate: '2026-12-21',
  ...over,
})
// Client average: hook 25%, hold 20%.
const avg = computeMetrics(sums({ adId: 'avg' }), 'kado')

describe('early signals', () => {
  const first = new Map([['new', '2026-12-15'], ['old', '2026-10-01'], ['low', '2026-12-15']])
  it('lists new videos whose hook or hold beats the average by 25%+, and only those', () => {
    const recent = [
      sums({ adId: 'new', views3s: 4000, thruplays: 800 }), // hook 40% = 1.6x
      sums({ adId: 'old', views3s: 4000 }), // ran before the window
      sums({ adId: 'low', impressions: 900, views3s: 500 }), // under 1,000 impressions
      sums({ adId: 'avgish', views3s: 2600 }), // not new enough? no first date at all
    ]
    const e = pickEarlySignals(recent, first, avg, 'kado', '2026-12-08', '2026-12-21')
    expect(e.map((x) => x.ad_id)).toEqual(['new'])
    expect(e[0].beats).toEqual(['hook_rate'])
    expect(e[0].vs_average.hook_rate).toBe(1.6)
    expect(e[0].days_running).toBe(7)
  })
  it('hold rate counts only with 100+ three-second views', () => {
    const f = new Map([['h', '2026-12-20']])
    const few = sums({ adId: 'h', impressions: 1500, views3s: 90, thruplays: 80 })
    expect(pickEarlySignals([few], f, avg, 'kado', '2026-12-08', '2026-12-21')).toEqual([])
  })
  it('nothing without a video average', () => {
    expect(pickEarlySignals([sums()], new Map([['1001', '2026-12-20']]), null, 'kado', '2026-12-08', '2026-12-21')).toEqual([])
  })
})

describe('fading winners', () => {
  const w = { recentFrom: '2026-12-15', to: '2026-12-21', beforeFrom: '2026-11-24', beforeTo: '2026-12-14' }
  const top = [{ adId: 'a', adName: 'Winner', campaignName: 'Cold', lists: ['last_90' as const] }]
  it('flags a 20%+ hook drop and a frequency climb', () => {
    const recent = [sums({ adId: 'a', impressions: 5000, views3s: 1000 })] // hook 20%
    const before = [sums({ adId: 'a', impressions: 15000, views3s: 4500 })] // hook 30%
    const f = pickFading(top, recent, before, new Map([['a', 2.6]]), new Map([['a', 2.0]]), w)
    expect(f).toHaveLength(1)
    expect(f[0].signs).toEqual(['hook_rate', 'frequency'])
    expect(f[0].change.hook_rate).toBe(-0.33)
  })
  it('skips ads that stopped spending, steady ads, and thin data', () => {
    expect(pickFading(top, [], [sums({ adId: 'a' })], new Map(), new Map(), w)).toEqual([])
    expect(pickFading(top, [sums({ adId: 'a' })], [sums({ adId: 'a' })], new Map(), new Map(), w)).toEqual([])
    expect(pickFading(top, [sums({ adId: 'a', impressions: 500, views3s: 50 })], [sums({ adId: 'a' })], new Map(), new Map(), w)).toEqual([])
  })
  it('frequency must reach 2.0', () => {
    expect(pickFading(top, [sums({ adId: 'a' })], [sums({ adId: 'a' })], new Map([['a', 1.8]]), new Map([['a', 1.2]]), w)).toEqual([])
  })
})

const winner = (over: Partial<VideoWinner> = {}): VideoWinner => ({
  rank: 1, ad_id: 'w1', ad_name: 'VSU_UGC', campaign_name: 'Cold', retargeting: false, first_date: '2026-10-01', last_date: '2026-12-21',
  score: 1.5, vs_average: { hook_rate: 1.6 }, spend: 1500, purchases: 30, roas: 3.1, cpa: 50, ctr: 0.02, atc_rate: 0.1, hook_rate: 0.4, hold_rate: 0.2,
  thumbnail_url: null, copy: { primary_text: null, headline: null, description: null, landing_url: null, asset_url: null }, avg_pct_watched: 0.3, new_since_last_report: true,
  ...over,
})
const data: VideoReportData = {
  client_id: 'c1', client_name: 'Test Co', from: '2026-09-23', to: '2026-12-21', source: 'kado', rule: 'r', average: null, last_report: null,
  winners: { last_90: [winner()], all_time: [winner({ ad_id: 'w2', ad_name: 'Old_Winner' })] },
  early_signals: [], fading: [], rules: { early: 'early rule', fading: 'fade rule' },
}

describe('the agent report', () => {
  const good = { report_date: '2026-12-22', make_more: [{ ad_id: 'w1', why: 'Hook 1.6x the average.', ideas: ['Same opener, new product'] }] }
  it('accepts a good report', () => {
    expect(checkReport(good, data, '2026-12-22')).toEqual([])
  })
  it('refuses ads not in the lists, dashes, a wrong date and too many ideas', () => {
    const errors = checkReport(
      { report_date: '2026-12-21', make_more: [{ ad_id: 'nope', why: 'Great hook — really', ideas: ['a', 'b', 'c', 'd'] }], early: [{ ad_id: 'x', note: 'hi' }] },
      data, '2026-12-22'
    )
    expect(errors.join('\n')).toMatch(/report_date/)
    expect(errors.join('\n')).toMatch(/make_more\[0\]\.ad_id/)
    expect(errors.join('\n')).toMatch(/em or en dashes/)
    expect(errors.join('\n')).toMatch(/1 to 3 ideas/)
    expect(errors.join('\n')).toMatch(/early\[0\]\.ad_id/)
  })
  it('needs at least one pick when there are winners', () => {
    expect(checkReport({ report_date: '2026-12-22', make_more: [] }, data, '2026-12-22')).toContain('make_more: pick at least 1 of the proven winners')
  })
  it('the Slack post uses Kado numbers and says when a section is empty', () => {
    const text = JSON.stringify(reportBlocks(data, good))
    expect(text).toContain('Hook 40.0% (1.60x avg)')
    expect(text).toContain('#1 last 90 days (new)')
    expect(text).toContain('Also in the top 5: Old_Winner')
    expect(text).toContain('None this week. early rule')
    expect(text).toContain('None of the top videos is fading.')
  })
})
