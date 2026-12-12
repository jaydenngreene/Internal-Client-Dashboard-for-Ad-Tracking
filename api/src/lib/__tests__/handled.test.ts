import { beforeEach, describe, expect, it, vi } from 'vitest'

const query = vi.fn()
const budget = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../adBudget', () => ({ getDailyBudgetBase: (...a: unknown[]) => budget(...a) }))

import { closeChangedBudgets, closeOffTodos, todoSubjectAd } from '../handled'

beforeEach(() => { query.mockReset(); budget.mockReset() })
const sqls = () => query.mock.calls.map((c) => String(c[0]))

describe('anything already handled stays gone', () => {
  it('knows which single ad a to-do is about', () => {
    const names = ['VSU_UGC', 'VSU_UGC_2', 'Dr_J', 'Ali']
    expect(todoSubjectAd('VSU_UGC is at 2.43 ROAS', names)).toBe('VSU_UGC')
    expect(todoSubjectAd('VSU_UGC_2 has spent $9', names)).toBe('VSU_UGC_2')
    expect(todoSubjectAd('Dr_J and Ali got under $1', names)).toBeNull()
    expect(todoSubjectAd('Dr_J, Ali got under $1', names)).toBeNull()
    expect(todoSubjectAd('Dr_J_New is at 2 ROAS', names)).toBeNull()
    expect(todoSubjectAd('Revenue is down', names)).toBeNull()
  })

  it('closes to-dos about an off ad, keeps ones where any copy still runs', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 't1', text: 'Off_Ad is at 1.2 ROAS' }, { id: 't2', text: 'Two_Copies is at 1.2 ROAS' }] })
      .mockResolvedValueOnce({ rows: [
        { ad_name: 'Off_Ad', ad_id: '1', platform: 'facebook_ads' },
        { ad_name: 'Two_Copies', ad_id: '2', platform: 'facebook_ads' },
        { ad_name: 'Two_Copies', ad_id: '3', platform: 'facebook_ads' },
      ] })
      .mockResolvedValueOnce({ rowCount: 1 })
    const live = { ads: new Set(['3']), adsets: new Set<string>(), campaigns: new Set<string>() }
    expect(await closeOffTodos('c', live)).toBe(1)
    expect(query.mock.calls[2][1]).toEqual([['t1']])
    expect(await closeOffTodos('c', null)).toBe(0)
  })

  it('closes budget advice once the budget was changed in Meta, and logs the change', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'b1', kind: 'increase', platform: 'facebook_ads', to_campaign_id: 's1', current_daily_budget: '24.00', config: {}, updated_at: 'x' }] })
      .mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] })
    budget.mockResolvedValue({ daily: 28 })
    expect(await closeChangedBudgets('c')).toBe(1)
    expect(sqls()[1]).toContain("status = 'expired'")
    expect(sqls()[3]).toContain('INSERT INTO budget_changes')
  })

  it('leaves it open when the budget is the same or Meta fails', async () => {
    const row = { id: 'b1', kind: 'increase', platform: 'facebook_ads', to_campaign_id: 's1', current_daily_budget: '24.00', config: {} }
    query.mockResolvedValue({ rows: [row] })
    budget.mockResolvedValueOnce({ daily: 24 }).mockRejectedValueOnce(new Error('rate limit'))
    expect(await closeChangedBudgets('c')).toBe(0)
    expect(await closeChangedBudgets('c')).toBe(0)
    expect(query).toHaveBeenCalledTimes(2)
  })
})
