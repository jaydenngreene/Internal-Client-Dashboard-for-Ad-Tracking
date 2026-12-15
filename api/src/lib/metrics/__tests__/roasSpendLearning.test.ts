import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
import { formatPurchases, formatRoas, labelledRoas, ROAS_LABEL, wholePurchases } from '../roas'
import { runRateFromRows } from '../spend'
import { learningFromRow, learningState } from '../learning'
import { mergeDailyRows, DailyAdRow } from '../adStats'

describe('ROAS names', () => {
  it('three names only', () => {
    expect(ROAS_LABEL).toEqual({ kado: 'Kado ROAS', meta: 'Meta ROAS', mer: 'MER' })
    expect(labelledRoas('meta', 2.4)).toBe('Meta ROAS 2.40x')
    expect(formatRoas(null)).toBe('n/a')
  })
  it('purchases are whole', () => {
    expect(formatPurchases(2.6)).toBe('3 purchases')
    expect(formatPurchases(1)).toBe('1 purchase')
    expect(formatPurchases(0.4)).toBe('0 purchases')
    expect(wholePurchases(-1)).toBe(0)
  })
})

describe('account run rate', () => {
  it('counts each budget once, where it lives', () => {
    const rr = runRateFromRows([
      { level: 'campaign', id: 'c1', name: 'CBO', campaignId: 'c1', dailyBudget: 100, budgetLevel: 'campaign', checkedAt: null },
      { level: 'adset', id: 's1', name: 'in CBO', campaignId: 'c1', dailyBudget: 30, budgetLevel: 'campaign', checkedAt: null },
      { level: 'adset', id: 's2', name: 'ABO', campaignId: 'c2', dailyBudget: 40, budgetLevel: 'adset', checkedAt: new Date('2026-12-14T09:00:00Z') },
    ])
    expect(rr.dailyTotal).toBe(140)
    expect(rr.byObject.map((o) => o.id)).toEqual(['c1', 's2'])
  })
})

describe('learning', () => {
  const now = new Date('2026-12-14T12:00:00Z')
  const base = {
    entity_id: 's1', learning_status: 'LEARNING', last_sig_edit_at: null, budget_changed_at: null, kado_budget_change_at: null,
    created_time: '2026-12-10T03:00:00Z', daily_budget: '50', budget_level: 'adset', uses_custom_audience: false,
    checked_at: '2026-12-14T09:00:00Z', effective_status: 'ACTIVE',
  }
  it('maps Meta statuses', () => {
    expect(learningState('FAIL')).toBe('limited')
    expect(learningState('SUCCESS')).toBe('learned')
    expect(learningState(null)).toBe('unknown')
  })
  it('created date is the ET day; latest edit wins; stale after 30 hours', () => {
    const l = learningFromRow({ ...base, last_sig_edit_at: '2026-12-01T00:00:00Z', kado_budget_change_at: '2026-12-13T00:00:00Z' }, now)
    expect(l.createdDate).toBe('2026-12-09') // 10 PM ET Dec 9
    expect(l.lastSignificantEdit?.toISOString()).toBe('2026-12-13T00:00:00.000Z')
    expect(l.recentlyEdited).toBe(true)
    expect(l.stale).toBe(false)
    expect(learningFromRow({ ...base, checked_at: '2026-12-12T00:00:00Z' }, now).stale).toBe(true)
  })
})

describe('daily rows for the backtest', () => {
  const row = (over: Partial<DailyAdRow>): DailyAdRow => ({
    date: '2026-12-01', platform: 'facebook_ads', campaignId: 'c', campaignName: 'C', adsetId: 's', adsetName: 'S', adId: 'a',
    adName: 'A', spend: 10, impressions: 100, linkClicks: 5, addToCarts: 1, frequency: 1.2, frequency7d: 1.5, linkCtr: 5, linkCtr7d: 4, metaPurchases: 1, metaRevenue: 40,
    metaWindowKnown: true, kadoPurchases: 0, kadoRevenue: 0, ...over,
  })
  it('puts Kado purchases on the ad-day, and unplaced ones on their own row', () => {
    const out = mergeDailyRows([row({})], [
      { date: '2026-12-01', platform: 'facebook_ads', campaignId: 'c', adsetId: 's', adId: 'a', purchases: 2, revenue: 90 },
      { date: '2026-12-01', platform: 'facebook_ads', campaignId: 'c', adsetId: 's', adId: null, purchases: 1, revenue: 30 },
    ])
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ adId: 'a', kadoPurchases: 2, kadoRevenue: 90, spend: 10 })
    expect(out[1]).toMatchObject({ adId: null, adsetId: 's', kadoPurchases: 1, spend: 0 })
  })
})
