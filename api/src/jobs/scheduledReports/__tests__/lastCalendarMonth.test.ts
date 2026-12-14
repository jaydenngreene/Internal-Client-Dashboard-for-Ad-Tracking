import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))

import { lastCalendarMonth } from '../run'

describe('monthly report covers the calendar month that just ended', () => {
  it('Mar 1 covers all of February (28 days)', () => {
    expect(lastCalendarMonth(new Date('2027-03-01T08:00:00Z'))).toEqual({ from: '2027-02-01', to: '2027-02-28' })
  })
  it('leap year February, and January across the year', () => {
    expect(lastCalendarMonth(new Date('2028-03-01T08:00:00Z'))).toEqual({ from: '2028-02-01', to: '2028-02-29' })
    expect(lastCalendarMonth(new Date('2027-01-01T08:00:00Z'))).toEqual({ from: '2026-12-01', to: '2026-12-31' })
  })
})
