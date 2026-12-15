import { beforeEach, describe, expect, it, vi } from 'vitest'

const query = vi.fn()
const step = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../adBudget', () => ({
  executeBudgetStep: (...a: unknown[]) => step(...a),
  getDailyBudgetBase: async () => ({ daily: 100, hasLifetimeBudget: false }),
}))
vi.mock('../slackPost', async (orig) => ({ ...(await orig<typeof import('../slackPost')>()), postColored: async () => undefined }))

import { recBlocks, stepSingleBudget, type RecItem } from '../recActions'
import { annotate } from '../budgetCards'
import { headroom } from '../rulebook'

const id = '66666666-6666-6666-6666-666666666666'
beforeEach(() => {
  query.mockReset()
  step.mockReset()
})

describe('budget buttons respect the 72h cooldown (Kado and Ads Manager changes)', () => {
  it('refuses, keeps the recommendation open, and never touches Meta', async () => {
    query.mockImplementation(async (sql: string) => {
      if (/UPDATE budget_reallocation_suggestions SET status = 'confirmed'/.test(sql))
        return { rows: [{ id, client_id: 'c1', platform: 'facebook_ads', kind: 'increase', to_campaign_id: '777', to_campaign_name: 'Winner', current_daily_budget: '100', level: 'adset' }] }
      if (/FROM client_integrations/.test(sql)) return { rows: [{ config: { access_token: 't' } }] }
      if (/FROM budget_changes/.test(sql)) return { rows: [{ object_id: '777', created_at: new Date(Date.now() - 5 * 3600000), before_daily: '90', after_daily: '100' }] }
      return { rows: [], rowCount: 0 }
    })
    const r = await stepSingleBudget(id, 'increase', 20, { label: 'Jo', via: 'slack' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toMatch(/Next change allowed/)
    expect(step).not.toHaveBeenCalled()
    expect(query.mock.calls.some((c) => /SET status = 'pending'/.test(String(c[0])))).toBe(true)
  })
})

describe('raise and cut cards', () => {
  const h = headroom({ monthlyBudget: 3100, spentMtd: 1300, runRateDaily: 100, today: '2026-12-14' })
  it('a raise that does not fit shows Shift / Raise the monthly budget and do it / Dismiss and the headroom line', () => {
    const item: RecItem = { kind: 'b', id, adName: 'Winner', why: 'Raise 20%.', dailyBudget: 100, step: 0.2, objectId: '777' }
    const [section, actions] = recBlocks({ ...item, budget: annotate(item, h, new Map(), [])! }) as any[]
    expect(section.text.text).toContain('Ad budget: $0.00/day of headroom left this month')
    expect(actions.elements.map((e: any) => e.text.text)).toEqual(['Shift (+20% from another ad set)', 'Raise the monthly budget and do it (+20%)', 'Dismiss'])
    expect(actions.elements[1].confirm.text.text).toContain('Account leads and admins only')
  })
  it('in cooldown the buttons give way to "Next change allowed"', () => {
    const item: RecItem = { kind: 'd', id, adName: 'Loser', why: 'Cut 20%.', dailyBudget: 100, objectId: '888' }
    const blocks = recBlocks({ ...item, budget: annotate(item, h, new Map([['888', 'Next change allowed Wed Dec 16, 2:05 PM ET']]), [])! }) as any[]
    expect(blocks[1].elements.map((e: any) => e.text.text)).toEqual(['Dismiss'])
    expect(blocks[2].elements[0].text).toContain('Next change allowed Wed Dec 16, 2:05 PM ET')
    expect(blocks[0].text.text).toContain('Frees $20.00/day.')
  })
  it('a pair side in cooldown shows the line instead of its buttons', () => {
    const item: RecItem = {
      kind: 's', id, adName: 'A / B', why: 'Shift.',
      pair: { campaign: null, from: { name: 'A', daily: 100, suggested: 0.2, open: true }, to: { name: 'B', daily: 50, suggested: 0.2, open: true }, fromId: 'a', toId: 'b' },
    }
    const blocks = recBlocks({ ...item, budget: annotate(item, h, new Map([['a', 'Next change allowed Wed Dec 16, 2:05 PM ET']]), [])! }) as any[]
    const ids = blocks.map((b) => b.block_id)
    expect(ids).toEqual([`rec:s:${id}`, `rec:s:${id}:from`, `rec:s:${id}:to`, `recact:s:${id}:to`])
    expect(blocks[1].text.text).toContain('Next change allowed')
  })
  it('a card with no annotation is unchanged', () => {
    const blocks = recBlocks({ kind: 'b', id, adName: 'W', why: 'x', dailyBudget: 100 }) as any[]
    expect(blocks[1].elements.map((e: any) => e.text.text)).toEqual(['+10% (+$10.00)', '+15% (+$15.00)', '+20% (+$20.00)', 'Dismiss'])
  })
})
