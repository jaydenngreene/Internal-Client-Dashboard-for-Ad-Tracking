import { describe, it, expect, vi } from 'vitest'

const query = vi.fn(async (..._a: unknown[]) => ({ rows: [] as unknown[] }))
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))

import { MEMORY_DAYS, strategistMemory } from '../creativeTesting/weeklyPlan'

describe('strategist memory window', () => {
  it('reads the last 9 weeks counted from the ET date it is given, not the database clock', async () => {
    await strategistMemory('c1', '2026-12-16')
    const [sql, params] = query.mock.calls[0] as [string, unknown[]]
    expect(sql).not.toContain('CURRENT_DATE')
    expect(MEMORY_DAYS).toBe(63)
    expect(params).toEqual(['c1', '2026-10-14'])
  })
})
