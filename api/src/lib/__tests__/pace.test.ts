import { describe, expect, it } from 'vitest'
import { buildPeriods, periodsFor } from '../pace'
import { weekStart } from '../../jobs/paceAlerts/run'

describe('pace periods', () => {
  it('picks the period count from the range length', () => {
    expect(periodsFor(7)).toBe(4)
    expect(periodsFor(14)).toBe(4)
    expect(periodsFor(30)).toBe(6)
    expect(periodsFor(60)).toBe(6)
    expect(periodsFor(90)).toBe(4)
    expect(periodsFor(200)).toBe(2)
  })

  it('builds back-to-back periods of equal length ending on the range end', () => {
    const p = buildPeriods('2026-12-02', '2026-12-08', 'days')
    expect(p).toEqual([
      { from: '2026-11-11', to: '2026-11-17', end: '2026-11-17' },
      { from: '2026-11-18', to: '2026-11-24', end: '2026-11-24' },
      { from: '2026-11-25', to: '2026-12-01', end: '2026-12-01' },
      { from: '2026-12-02', to: '2026-12-08', end: '2026-12-08' },
    ])
  })

  it('uses 6 calendar months, the current one running to the month end', () => {
    const p = buildPeriods('2026-12-01', '2026-12-08', 'months')
    expect(p).toHaveLength(6)
    expect(p[0]).toEqual({ from: '2026-07-01', to: '2026-07-31', end: '2026-07-31' })
    expect(p[4]).toEqual({ from: '2026-11-01', to: '2026-11-30', end: '2026-11-30' })
    expect(p[5]).toEqual({ from: '2026-12-01', to: '2026-12-08', end: '2026-12-31' })
  })

  it('handles a complete last month and February', () => {
    const p = buildPeriods('2027-02-01', '2027-02-28', 'months')
    expect(p[5]).toEqual({ from: '2027-02-01', to: '2027-02-28', end: '2027-02-28' })
    expect(p[0].from).toBe('2026-09-01')
  })

  it('dedupes pace alerts by the Monday of the week', () => {
    expect(weekStart('2026-12-08')).toBe('2026-12-07') // Tue → Mon
    expect(weekStart('2026-12-07')).toBe('2026-12-07')
    expect(weekStart('2026-12-13')).toBe('2026-12-07') // Sun → Mon
  })
})

import { isLeadBusiness, leadKey, type PacePeriod } from '../pace'

describe('lead businesses (2026-12-26)', () => {
  it('lead gen, call, SaaS and info product are lead businesses; stores are not', () => {
    for (const n of ['lead_gen', 'call', 'saas', 'info_product']) expect(isLeadBusiness(n)).toBe(true)
    for (const n of ['ecommerce', 'other', null]) expect(isLeadBusiness(n)).toBe(false)
  })
  it("uses Kado's form fills when the pixel saw any, else Meta's lead count", () => {
    const p = (leads: number, metaLeads: number) => ({ totals: { leads, metaLeads } }) as unknown as PacePeriod
    expect(leadKey([p(0, 5), p(1, 5)])).toBe('leads')
    expect(leadKey([p(0, 5), p(0, 4)])).toBe('metaLeads')
    expect(leadKey([p(0, 0)])).toBe('leads')
  })
})
