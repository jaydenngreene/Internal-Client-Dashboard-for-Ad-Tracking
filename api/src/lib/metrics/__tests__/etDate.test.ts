import { describe, expect, it } from 'vitest'
import {
  addDays, daysBetween, etClock, etDateOf, etDayRangeUtc, etMidnightUtc, etToday, etYesterday, isEtDate,
  monthEnd, monthStart, weekStartMonday, formatEtTime,
} from '../etDate'

describe('etDate', () => {
  it('midnight rollover: 11:59 PM ET is still that ET day, UTC is already the next', () => {
    const lateEvening = new Date('2026-12-15T04:59:00Z') // 11:59 PM EST Dec 14
    expect(etToday(lateEvening)).toBe('2026-12-14')
    expect(etYesterday(lateEvening)).toBe('2026-12-13')
    expect(etToday(new Date('2026-12-15T05:00:00Z'))).toBe('2026-12-15')
  })

  it('spring forward 2027-03-14: the day is 23 hours long', () => {
    const { start, end } = etDayRangeUtc('2027-03-14', '2027-03-14')
    expect(start.toISOString()).toBe('2027-03-14T05:00:00.000Z')
    expect(end.toISOString()).toBe('2027-03-15T04:00:00.000Z')
    expect((end.getTime() - start.getTime()) / 3_600_000).toBe(23)
    expect(etDateOf(new Date('2027-03-15T03:59:00Z'))).toBe('2027-03-14')
  })

  it('fall back 2027-11-07: the day is 25 hours long', () => {
    const { start, end } = etDayRangeUtc('2027-11-07', '2027-11-07')
    expect(start.toISOString()).toBe('2027-11-07T04:00:00.000Z')
    expect(end.toISOString()).toBe('2027-11-08T05:00:00.000Z')
    expect((end.getTime() - start.getTime()) / 3_600_000).toBe(25)
  })

  it('addDays crosses DST and month ends without skipping', () => {
    expect(addDays('2027-03-13', 1)).toBe('2027-03-14')
    expect(addDays('2027-03-14', 1)).toBe('2027-03-15')
    expect(addDays('2027-11-07', 1)).toBe('2027-11-08')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28')
    expect(daysBetween('2027-03-01', '2027-03-31')).toBe(31)
    expect(daysBetween('2026-12-14', '2026-12-14')).toBe(1)
  })

  it('etClock reads the New York wall clock', () => {
    const c = etClock(new Date('2026-12-14T09:45:00Z'))
    expect(c).toEqual({ date: '2026-12-14', hour: 4, minute: 45, weekday: 1 })
    expect(etClock(new Date('2027-07-01T04:30:00Z')).hour).toBe(0)
  })

  it('helpers', () => {
    expect(isEtDate('2026-02-30')).toBe(false)
    expect(isEtDate('2026-12-14')).toBe(true)
    expect(monthStart('2026-12-14')).toBe('2026-12-01')
    expect(monthEnd('2027-02-10')).toBe('2027-02-28')
    expect(weekStartMonday('2026-12-13')).toBe('2026-12-07')
    expect(weekStartMonday('2026-12-14')).toBe('2026-12-14')
    expect(etMidnightUtc('2026-07-04').toISOString()).toBe('2026-07-04T04:00:00.000Z')
    expect(formatEtTime(new Date('2026-12-14T09:45:00Z'))).toBe('4:45 AM ET')
  })
})
