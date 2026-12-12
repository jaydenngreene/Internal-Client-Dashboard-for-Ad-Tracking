import { describe, it, expect } from 'vitest'
import { cutReason, fatigueReason, pairReason, pauseReason, raiseReason, CardEvidence } from '../budgetCard'
import { recentRoasOf } from '../../recClosed'

const t = { targetRoas: 3, targetCpa: 20, breakEvenRoas: null } as any
const p = (spend: number, revenue: number, sales: number, clicks = spend, impressions = spend * 40) =>
  ({ spend, impressions, clicks, tracedRevenue: revenue, tracedSales: sales, blendedRevenue: revenue, blendedSales: sales }) as any
const ev = (o: Partial<CardEvidence> = {}): CardEvidence => ({
  name: 'Set_A', long: p(400, 800, 14), recent: p(200, 360, 6, 100), last3: p(90, 150, 2), tired: ['Old_Static'],
  ads: [{ name: 'Big_Ad', spend: 150, roas7: 1.5, roas3: 1.2, spend3: 70 }, { name: 'Small_Ad', spend: 50, roas7: 2.5, roas3: null, spend3: 0 }], ...o,
})

describe('budget cards', () => {
  it('a cut card shows every metric and what it means', () => {
    const s = cutReason(ev(), { action: 'decrease', step: 0.2, longRoas: 2, recentRoas: 1.8 } as any, t, 50)
    expect(s).toContain('Set_A: It\'s well under target over both 14 and 7 days')
    expect(s).toContain('14 days 2.00x · 7 days 1.80x · 3 days 1.67x. Target 3.00x. Under target every time.')
    expect(s).toContain('Sales got 17% more expensive over the last 7 days.')
    expect(s).toContain('an early sign of a tired ad')
    expect(s).toContain('flagged on Old_Static')
    expect(s).toContain('Big_Ad gets 75% of the spend')
    expect(recentRoasOf({ reasoning: s })).toBe(1.8) // the closed-button message reads this back
  })
  it('an early winner card says why it is only 10%', () => {
    const s = raiseReason(ev({ recent: p(200, 800, 12) }), { action: 'increase', step: 0.1, early: true, pace: 'on' } as any, t, 50)
    expect(s).toContain('Early winner.')
    expect(s).toContain('go up by 10% only')
  })
  it('a pause card says how many sales the spend should have brought', () => {
    const s = pauseReason(ev({ long: p(400, 400, 5), recent: p(200, 180, 2), ads: [], tired: [], isAd: true }), { recentRoas: 0.9 }, t)
    expect(s).toContain('It spent $400 in 14 days. At target that brings about 20 sales, and it brought 5.0.')
    expect(s).toContain("under the 2.50x we leave alone")
    expect(s).toContain('not flagged as tired')
    expect(s).not.toContain('Biggest ad')
  })
  it('a tired-ad card says what got worse and what to do', () => {
    const trend = { recentShort: 27.62, priorShort: 19.23, recentLong: 23.25, priorLong: 16.99 }
    const s = fatigueReason('Neg', 'cpa', trend, 43.6, null, ev({ isAd: true }), t)
    expect(s).toContain('Cost per purchase is up 44%: $27.62 over the last 3 days, was $19.23 the 7 days before.')
    expect(s).toContain("it's a trend and not one bad day")
    expect(s).toContain('• CPM')
    expect(fatigueReason('Neg', 'roas', trend, 40, 3.47, null, t)).toContain("still at 3.47x ROAS over 7 days, so keep it on")
    expect(fatigueReason('Neg', null, null, 35, null, null, null)).toContain('CTR is down 35% vs before.')
  })
  it('a shift card covers both ad sets and fits in a Slack block', () => {
    const s = pairReason(ev(), ev({ name: 'Set_B', tired: [] }), { fromStep: 0.2, toStep: 0.15 } as any, t)
    expect(s).toContain('Set_A (slipping)')
    expect(s).toContain('Set_B (climbing)')
    expect(s.length).toBeLessThan(2700)
  })
})
