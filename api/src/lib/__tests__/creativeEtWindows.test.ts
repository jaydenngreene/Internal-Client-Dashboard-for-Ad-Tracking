import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const query = vi.fn(async (..._a: unknown[]) => ({ rows: [] as unknown[], rowCount: 0 }))
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../recommendations/targets', () => ({ getClientTarget: vi.fn(async () => ({ targetCpa: 30, targetRoas: null })) }))

import { getPlan, getSettings } from '../creativeTesting/store'
import { missedLaunch } from '../creativeTesting/toggle'
import { listIterationsDue } from '../creativeTesting/iterate'

// 11:30 PM ET on Dec 16 is already Dec 17 in UTC: every window must follow ET.
const LATE_ET = new Date('2026-12-17T04:30:00Z')

describe('creative testing uses ET dates', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(LATE_ET)
    query.mockClear()
  })
  afterEach(() => vi.useRealTimers())

  it('sizes the plan from the last 30 ET days ending yesterday, and the last 3', async () => {
    const s = await getSettings('c1')
    await getPlan('c1', { ...s, cold_test_budget: 600 }, 'COLD')
    const call = query.mock.calls.find(([sql]) => String(sql).includes('AS spend30')) as [string, unknown[]]
    expect(call[0]).not.toContain('CURRENT_DATE')
    expect(call[1]).toEqual(['c1', '2026-11-16', '2026-12-13', '2026-12-15'])
  })

  it('looks for proven SCALE ads over ET days ending yesterday', async () => {
    await listIterationsDue('c1', { targetCpa: { COLD: 30, RT: null }, targetRoas: null, iterateMinRoas: 2 }, 'COLD')
    const call = query.mock.calls.find(([sql]) => String(sql).includes('c.scale_ad_id, r.spend')) as [string, unknown[]] | undefined
    expect(call).toBeDefined()
    expect(call![0]).not.toContain('CURRENT_DATE')
    expect(call![1][1]).toBe('2026-12-02')
    expect(call![1][2]).toBe('2026-12-15')
  })

  it('finds the missed launch on ET dates', () => {
    // Wednesday Dec 16: the Thursday before Monday Dec 21 hasn't passed.
    expect(missedLaunch('2026-12-16', 1)).toBeNull()
    // Friday Dec 18: it has, so Dec 21 is missed.
    expect(missedLaunch('2026-12-18', 1)).toBe('2026-12-21')
  })
})
