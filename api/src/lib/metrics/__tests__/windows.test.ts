import { describe, expect, it } from 'vitest'
import { monthToDate, previousMonth, priorWindow, reportRange, settledWindow, windowEndingYesterday } from '../windows'

const now = new Date('2026-12-15T02:00:00Z') // 9 PM ET Dec 14 (UTC says Dec 15)

describe('windows', () => {
  it('windowEndingYesterday ends on ET yesterday, not UTC yesterday', () => {
    expect(windowEndingYesterday(7, now)).toEqual({ from: '2026-12-07', to: '2026-12-13', days: 7, settled: false })
  })
  it('settledWindow ends ET today minus 2', () => {
    expect(settledWindow(30, now)).toEqual({ from: '2026-11-13', to: '2026-12-12', days: 30, settled: true })
  })
  it('priorWindow is the same length right before', () => {
    expect(priorWindow(windowEndingYesterday(7, now), now)).toMatchObject({ from: '2026-11-30', to: '2026-12-06', days: 7 })
  })
  it('month windows', () => {
    expect(monthToDate(now)).toMatchObject({ from: '2026-12-01', to: '2026-12-14', days: 14, settled: false })
    expect(previousMonth(now)).toEqual({ from: '2026-11-01', to: '2026-11-30', days: 30, settled: true })
  })
  it('reportRange defaults to 30 days ending yesterday and rejects bad input', () => {
    expect(reportRange(undefined, undefined, now)).toMatchObject({ from: '2026-11-14', to: '2026-12-13', days: 30 })
    expect(reportRange('2026-12-01', '2026-12-05', now).days).toBe(5)
    expect(() => reportRange('2026-12-05', '2026-12-01', now)).toThrow()
    expect(() => reportRange('12/01/2026', null, now)).toThrow()
  })
})
