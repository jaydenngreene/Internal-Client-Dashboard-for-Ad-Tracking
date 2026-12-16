import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = {
  niche: 'ecommerce',
  // 30 settled days of Meta data: $3,000 spent, 100 of the client's conversions = $30.
  ads: { spend30: '3000', spend3: '300', conv30: '100', first: '2026-01-01' },
}
vi.mock('../../db', () => ({
  db: {
    query: vi.fn(async (sql: string) => {
      const rows = (r: unknown[]) => ({ rows: r, rowCount: r.length })
      if (sql.includes('SELECT c.niche')) return rows([{ niche: state.niche, conversion_event: null, quality_tag: null }])
      if (sql.includes('AS spend30')) return rows([state.ads])
      return rows([])
    }),
  },
}))
const getClientTarget = vi.fn(async () => ({ targetCpa: 35.24, targetRoas: 3.53, label: 'the last 30 settled days on Kado numbers: $35.24 CPA, 3.53x ROAS' }))
vi.mock('../recommendations/targets', () => ({ getClientTarget: () => getClientTarget() }))

import { getPlan, type CreativeSettings } from '../creativeTesting/store'

const settings = (o: Partial<CreativeSettings> = {}) =>
  ({ enabled: true, cold_test_budget: 727, cold_target_cpa: 20, rt_enabled: false, rt_test_budget: 300, rt_target_cpa: 15, test_mode: 'standard', target_roas: null, iterate_min_roas: 2 }) as unknown as CreativeSettings

describe('getPlan COLD target comes from the rulebook (2026-12-16)', () => {
  beforeEach(() => {
    state.niche = 'ecommerce'
    getClientTarget.mockClear()
  })

  it('purchase clients use the rulebook target, not cold_target_cpa or the Meta 30-day CPA', async () => {
    const p = await getPlan('c1', settings(), 'COLD')
    expect(getClientTarget).toHaveBeenCalledTimes(1)
    expect(p.inputs.targetCpa).toBe(35.24)
    expect(p.inputs.notes[0]).toBe('Target CPA $35.24: the last 30 settled days on Kado numbers: $35.24 CPA, 3.53x ROAS.')
  })

  it('no rulebook target means no plan, with the rulebook wording', async () => {
    getClientTarget.mockResolvedValueOnce({ targetCpa: null, targetRoas: null, label: 'no target yet' } as never)
    const p = await getPlan('c1', settings(), 'COLD')
    expect(p.inputs.targetCpa).toBeNull()
    expect(p.plan).toBeNull()
    expect(p.inputs.notes).toContain('No target CPA yet: set a target in Settings, or wait for 30 days of sales.')
  })

  it("the settings page's what-if CPA wins over the rulebook target, and is labeled", async () => {
    const p = await getPlan('c1', settings(), 'COLD', { previewCpa: 25 })
    expect(p.inputs.targetCpa).toBe(25)
    expect(p.inputs.notes[0]).toBe('Target CPA $25.00: typed in for this preview.')
  })

  it('lead clients keep the 30-day CPA on their own conversion (the rulebook counts purchases only)', async () => {
    state.niche = 'lead_gen'
    const p = await getPlan('c1', settings(), 'COLD')
    expect(getClientTarget).not.toHaveBeenCalled()
    expect(p.inputs.targetCpa).toBe(30)
  })

  it('retargeting keeps rt_target_cpa', async () => {
    const p = await getPlan('c1', settings(), 'RT')
    expect(getClientTarget).not.toHaveBeenCalled()
    expect(p.inputs.targetCpa).toBe(15)
  })
})
