import { beforeEach, describe, expect, it, vi } from 'vitest'
const query = vi.fn(), budget = vi.fn(), live = vi.fn(), target = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../adBudget', () => ({ getDailyBudgetBase: (...a: unknown[]) => budget(...a) }))
vi.mock('../liveAds', async (orig) => ({ ...(await orig<typeof import('../liveAds')>()), getLiveMeta: () => live() }))
vi.mock('../recommendations/targets', () => ({ getClientTarget: () => target() }))
import { explainClosed } from '../recClosed'

const row = {
  client_id: 'c', platform: 'facebook_ads', status: 'expired', resolved_at: '2026-12-12T19:40:14Z',
  from_campaign_id: 'set1', to_campaign_id: null, current_daily_budget: '47.80',
  reasoning: 'Cut its daily budget 20%. Blended ROAS 3.66x over 14 days (2.98x last 7) vs. 7.38x.',
}
const given = (r: object | null) => query.mockImplementation(async (sql: string) => ({ rows: /client_integrations/.test(sql) ? [{ config: {} }] : r ? [r] : [] }))

describe('explainClosed', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    live.mockResolvedValue({ ads: new Set(['ad1']), adsets: new Set(['set1']), campaigns: new Set() })
    budget.mockResolvedValue({ daily: 47.8 })
    target.mockResolvedValue({ breakEvenRoas: null })
  })
  it('says the 2.50 rule closed a budget cut, when, and that nothing changed', async () => {
    given(row)
    const m = await explainClosed('d', 'x')
    expect(m).toContain('2.98x ROAS over 7 days')
    expect(m).toContain('2.50x or better')
    expect(m).toContain('2:40 PM ET')
    expect(m).toContain('Nothing was changed')
  })
  it('says the same for a pause', async () => {
    given({ ...row, ad_id: 'ad1', recent_roas: '2.9450' })
    expect(await explainClosed('p', 'x')).toContain('turn it off, do it in Meta')
  })
  it("doesn't credit the rule when it doesn't apply", async () => {
    given({ ...row, reasoning: '(1.20x last 7)' })
    expect(await explainClosed('d', 'x')).toContain('no longer call for it')
    given(row); target.mockResolvedValue({ breakEvenRoas: 3 })
    expect(await explainClosed('d', 'x')).toContain('no longer call for it')
  })
  it('says when the budget changed or it is off in Meta', async () => {
    given(row); budget.mockResolvedValue({ daily: 38.24 })
    expect(await explainClosed('d', 'x')).toContain('$38.24/day now')
    live.mockResolvedValue({ ads: new Set(), adsets: new Set(), campaigns: new Set() })
    expect(await explainClosed('d', 'x')).toContain('already off in Meta')
  })
  it('covers done, dismissed, missing and errors', async () => {
    given({ ...row, status: 'confirmed' }); expect(await explainClosed('d', 'x')).toContain('already done')
    given({ ...row, status: 'dismissed' }); expect(await explainClosed('d', 'x')).toContain('already dismissed')
    given(null); expect(await explainClosed('d', 'x')).toContain("can't find")
    query.mockRejectedValue(new Error('down')); expect(await explainClosed('d', 'x')).toContain('already closed')
  })
})
