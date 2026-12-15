import { describe, expect, it, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn() } }))

import { starvedFromVerdicts, verdictGroups } from '../agents'
import type { SavedVerdict } from '../../lib/rulebook/store'

// Starved ads come from today's rulebook verdicts now (2026-12-14), not the
// old $5 / $20 bars: live 3+ days, under 10% of the ad set's 7-day spend and
// under 0.5x target CPA.
const v = (o: Partial<SavedVerdict>): SavedVerdict => ({
  asOf: '2026-12-14',
  level: 'ad',
  entityId: 'a2',
  entityName: 'Starved',
  campaignId: 'c1',
  campaignName: 'Prospecting',
  adsetId: 's1',
  adsetName: 'Prospecting_Broad',
  ruleId: 'starved',
  ruleName: 'Starved: under 10% of the ad set spend and under 0.5x target CPA',
  action: 'starved',
  source: 'kado',
  numbers: [
    { key: 'spend7day', label: '7-day spend', value: 4, unit: 'usd' },
    { key: 'adsetSpend7', label: 'ad set 7-day spend', value: 200, unit: 'usd' },
    { key: 'daysLive', label: 'days live', value: 9, unit: 'days' },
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
  ...o,
})

describe('starved ads from verdicts', () => {
  it('lists only starved verdicts, with the rule and numbers', () => {
    const out = starvedFromVerdicts([v({}), v({ entityId: 'a1', action: 'turn_off', ruleId: 'ad_no_sales' })])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ adId: 'a2', name: 'Starved', spend7d: 4, adsetSpend7d: 200, daysLive: 9 })
    expect(out[0].line).toContain('Starved')
    expect(out[0].line).toContain('7-day spend $4.00')
  })
  it('groups every verdict for the brief', () => {
    const g = verdictGroups([v({}), v({ entityId: 'a3', action: 'turn_off', ruleId: 'ad_cpa_over' }), v({ entityId: 's1', level: 'adset', action: 'rollback', ruleId: 'budget_rollback', step: 0.2 })])
    expect(g.starved.map((x) => x.id)).toEqual(['a2'])
    expect(g.turnOff.map((x) => x.ruleId)).toEqual(['ad_cpa_over'])
    expect(g.cut[0]).toMatchObject({ id: 's1', action: 'rollback', step: 0.2 })
    expect(g.turnOff[0].sourceLine).toContain('Decided on Kado tracked')
  })
})
