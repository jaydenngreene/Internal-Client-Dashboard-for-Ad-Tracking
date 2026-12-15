import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
import { adCostSyncRange } from '../run'

describe('ad cost sync range (ET days)', () => {
  const evening = new Date('2026-12-15T03:00:00Z') // 10 PM ET Dec 14
  it('the morning run ends on ET yesterday, not UTC yesterday', () => {
    expect(adCostSyncRange(3, false, evening)).toEqual({ since: '2026-12-11', until: '2026-12-13' })
  })
  it('intraday runs include ET today', () => {
    expect(adCostSyncRange(3, true, evening)).toEqual({ since: '2026-12-12', until: '2026-12-14' })
  })
  it('backfill is 180 days', () => {
    expect(adCostSyncRange(180, false, evening).since).toBe('2026-06-17')
  })
})
