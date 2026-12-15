import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const query = vi.fn()
const connQuery = vi.fn()
const release = vi.fn()
vi.mock('../../db', () => ({
  db: { query: (...a: unknown[]) => query(...a), connect: async () => ({ query: (...a: unknown[]) => connQuery(...a), release }) },
}))

import { groupStarved, pickStarved, starvedLine, starvedSection, starvedMoreLine, STARVED_MAX_LINES } from '../starvedAdsets'
import { HANDLED_DAYS, handledAdIds } from '../handled'
import { RULE_DEFAULTS } from '../rulebook/defaults'
import type { SavedVerdict } from '../rulebook/store'

const v = (adId: string, adsetId: string, o: { days?: number; adsetSpend?: number } = {}): SavedVerdict => ({
  asOf: '2026-12-14',
  level: 'ad',
  entityId: adId,
  entityName: `Ad_${adId}`,
  campaignId: 'c1',
  campaignName: 'Prospecting',
  adsetId,
  adsetName: `Set_${adsetId}`,
  ruleId: 'starved',
  ruleName: 'Starved: Meta barely spends on it',
  action: 'starved',
  source: 'kado',
  numbers: [
    { key: 'spend7day', label: '7-day spend', value: 2, unit: 'usd' },
    { key: 'adsetSpend7', label: 'ad set 7-day spend', value: o.adsetSpend ?? 200, unit: 'usd' },
    { key: 'daysLive', label: 'days live', value: o.days ?? 9, unit: 'days' },
  ],
  otherNumbers: [],
  step: null,
  newDailyBudget: null,
  recheckOn: null,
  options: [],
  blocked: null,
  newWinner: false,
  early: false,
  pairWith: null,
  dailyBudget: null,
})

describe('grouping per ad set', () => {
  it('one line per ad set with the rule numbers from the settings', () => {
    const g = groupStarved([v('1', 'A', { days: 5 }), v('2', 'A', { days: 8 }), v('3', 'A'), v('4', 'A'), v('5', 'B')])
    expect(g.map((x) => [x.adsetId, x.count])).toEqual([['A', 4], ['B', 1]])
    expect(g[0].line).toBe("Set_A: 4 starved ads (live 5+ days, under 10% of the set's 7-day spend)")
    expect(g[1].line).toBe("Set_B: 1 starved ad (live 9+ days, under 10% of the set's 7-day spend)")
  })
  it("uses the client's own settings", () => {
    expect(starvedLine({ adset: 'Set_A', count: 2, minDaysLive: 2 }, { ...RULE_DEFAULTS, starvedMinDays: 4, starvedSpendShare: 0.05 })).toBe(
      "Set_A: 2 starved ads (live 4+ days, under 5% of the set's 7-day spend)"
    )
  })
  it('ignores verdicts that are not starved ads', () => {
    expect(groupStarved([{ ...v('1', 'A'), action: 'winner' }])).toEqual([])
  })
})

describe('at most 5 lines, then +N more', () => {
  const groups = groupStarved(['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((s, i) => v(String(i), s)))
  it('caps at 5 and counts the rest', () => {
    const p = pickStarved(groups, new Map(), '2026-12-14')
    expect(STARVED_MAX_LINES).toBe(5)
    expect(p.show).toHaveLength(5)
    expect(p.more).toBe(2)
  })
  it('the +N more line links to the ads page', () => {
    expect(starvedMoreLine(2, 'https://kado.example/clients/c/ad-breakdown')).toBe('+2 more: https://kado.example/clients/c/ad-breakdown')
    expect(starvedMoreLine(0, 'x')).toBeNull()
  })
})

describe('each ad set at most once a week, unless its count changes (ET days)', () => {
  const groups = groupStarved([v('1', 'A'), v('2', 'A')])
  const shownOn = (d: string, n = 2) => new Map([['A', { starvedCount: n, shownOn: d }]])
  it('muted 6 days after it was shown', () => {
    expect(pickStarved(groups, shownOn('2026-12-08'), '2026-12-14').show).toHaveLength(0)
  })
  it('shown again 7 days after', () => {
    expect(pickStarved(groups, shownOn('2026-12-07'), '2026-12-14').show).toHaveLength(1)
  })
  it('shown again when the starved count changes', () => {
    expect(pickStarved(groups, shownOn('2026-12-13', 1), '2026-12-14').show).toHaveLength(1)
  })
  it('a second look the same day sees the same lines', () => {
    expect(pickStarved(groups, shownOn('2026-12-14'), '2026-12-14').show).toHaveLength(1)
  })
})

describe('starvedSection', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    query.mockReset()
    connQuery.mockReset()
    release.mockReset()
    query.mockResolvedValue({ rows: [{ settings: RULE_DEFAULTS }] })
  })
  afterEach(() => vi.useRealTimers())

  it('reads and records in one transaction under a per-client lock, on the ET day', async () => {
    // 10:30 PM ET on Dec 14 is already Dec 15 in UTC.
    vi.setSystemTime(new Date('2026-12-15T03:30:00Z'))
    connQuery.mockImplementation(async (sql: string) => (sql.includes('FROM starved_adset_shown') ? { rows: [{ adset_id: 'A', starved_count: 2, shown_on: '2026-12-08' }] } : { rows: [] }))
    const out = await starvedSection('c1', [v('1', 'A'), v('2', 'A'), v('3', 'B')])
    const sqls = connQuery.mock.calls.map((c) => String(c[0]))
    expect(sqls[0]).toBe('BEGIN')
    expect(sqls[1]).toContain('pg_advisory_xact_lock')
    expect(sqls[sqls.length - 1]).toBe('COMMIT')
    // A was shown Dec 8 ET (6 days before Dec 14): muted. B is new.
    expect(out.adsets.map((g) => g.adsetId)).toEqual(['B'])
    expect(out.muted).toBe(1)
    const insert = connQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO starved_adset_shown'))!
    expect(insert[1]).toEqual(['c1', ['B'], [1], '2026-12-14'])
    expect(release).toHaveBeenCalled()
  })
  it('rolls back on an error', async () => {
    vi.setSystemTime(new Date('2026-12-14T15:00:00Z'))
    connQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT')) throw new Error('boom')
      return { rows: [] }
    })
    await expect(starvedSection('c1', [v('1', 'A')])).rejects.toThrow('boom')
    expect(connQuery.mock.calls.map((c) => String(c[0]))).toContain('ROLLBACK')
    expect(release).toHaveBeenCalled()
  })
  it('no starved ads: no transaction', async () => {
    const out = await starvedSection('c1', [])
    expect(out.adsets).toEqual([])
    expect(connQuery).not.toHaveBeenCalled()
  })
})

describe('dismiss still mutes for 7 days', () => {
  it('handled ads and to-dos look back 7 days', async () => {
    query.mockReset()
    query.mockResolvedValue({ rows: [{ ad_id: 'a1' }] })
    expect(HANDLED_DAYS).toBe(7)
    const ids = await handledAdIds('c1')
    expect(ids.has('a1')).toBe(true)
    expect(String(query.mock.calls[0][0])).toContain("status IN ('done', 'dismissed')")
    expect(query.mock.calls[0][1]).toEqual(['c1', 7])
  })
})
