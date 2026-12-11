import { describe, it, expect } from 'vitest'
import { pairVerdict } from '../recommendations/rules'

describe('pairVerdict (slipping ad set A vs climbing ad set B)', () => {
  const t = { targetRoas: 2, targetCpa: 30, source: 'goal', breakEvenRoas: null, baselineMonthlyRevenue: null, revenuePace30d: null, label: '2x' } as any
  const e = (spend: number, revenue: number, sales: number) =>
    ({ key: 'k', level: 'adset', platform: 'facebook_ads', campaignId: 'c', campaignName: 'C', adsetId: 'a', adsetName: 'A', adId: null, adName: null,
       spend, impressions: 0, clicks: 0, avgFrequency: null, tracedRevenue: revenue, tracedSales: sales, blendedRevenue: revenue, blendedSales: sales }) as any
  it('flags A slipping and B climbing on less spend', () => {
    // A: 14d 3.0x CPA $40, last 7d 1.5x CPA $75. B: 14d 2.8x, last 7d 3.4x CPA $35 on less spend.
    const v = pairVerdict(e(1200, 3600, 30), e(600, 900, 8), e(400, 1120, 10), e(280, 952, 8), t, 90)
    expect(v).not.toBeNull()
    expect(v!.fromStep).toBe(0.2) // A is now below target
    expect(v!.toStep).toBe(0.2) // B is well above it
    expect(v!.confidence).toBe('high')
  })
  it('stays quiet when A is steady or B is not better', () => {
    expect(pairVerdict(e(1200, 3600, 30), e(600, 1800, 15), e(400, 1120, 10), e(280, 952, 8), t, 90)).toBeNull()
    expect(pairVerdict(e(1200, 3600, 30), e(600, 960, 8), e(400, 1120, 10), e(280, 700, 4), t, 90)).toBeNull()
    // B already spends more than A: no shift.
    expect(pairVerdict(e(1200, 3600, 30), e(300, 480, 4), e(900, 2520, 22), e(500, 1700, 14), t, 90)).toBeNull()
  })
})
