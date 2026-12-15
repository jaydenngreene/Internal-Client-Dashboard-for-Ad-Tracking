import { describe, it, expect } from 'vitest'
import { fatigueReason, CardEvidence } from '../budgetCard'
import { recentRoasOf } from '../../recClosed'

const t = { targetRoas: 3, targetCpa: 20, breakEvenRoas: null } as any
const p = (spend: number, revenue: number, sales: number, clicks = spend, impressions = spend * 40) =>
  ({ spend, impressions, clicks, tracedRevenue: revenue, tracedSales: sales, blendedRevenue: revenue, blendedSales: sales }) as any
const ev = (o: Partial<CardEvidence> = {}): CardEvidence => ({
  name: 'Set_A', long: p(400, 800, 14), recent: p(200, 360, 6, 100), last3: p(90, 150, 2), tired: ['Old_Static'],
  ads: [{ name: 'Big_Ad', spend: 150, roas7: 1.5, roas3: 1.2, spend3: 70 }, { name: 'Small_Ad', spend: 50, roas7: 2.5, roas3: null, spend3: 0 }], ...o,
})

describe('budget cards', () => {
  it('the closed-button message reads the 7-day ROAS back from old cards', () => {
    expect(recentRoasOf({ reasoning: 'ROAS (14 / 7 / 3 days): 2.00x / 1.80x / 1.67x' })).toBe(1.8)
  })
  it('a tired-ad card says what got worse', () => {
    const trend = { recentShort: 27.62, priorShort: 19.23, recentLong: 23.25, priorLong: 16.99 }
    const s = fatigueReason('Neg', 'cpa', trend, 43.6, null, ev({ isAd: true }), t)
    expect(s).toContain('Cost per purchase up 44%: 3 days $27.62 vs $19.23 the 7 before, 7 days $23.25 vs $16.99 the 14 before.')
    expect(s).toContain('· CPM')
    expect(fatigueReason('Neg', 'roas', trend, 40, 3.47, null, t)).toContain("Still 3.47x over 7 days, so keep it on")
    expect(fatigueReason('Neg', null, null, 35, null, null, null)).toContain('CTR down 35% vs before.')
  })
})
