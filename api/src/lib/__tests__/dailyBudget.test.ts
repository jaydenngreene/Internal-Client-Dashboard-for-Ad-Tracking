import { describe, it, expect, vi, beforeEach } from 'vitest'

const query = vi.fn()
const connQuery = vi.fn()
vi.mock('../../db', () => ({
  db: { query: (...a: unknown[]) => query(...a), connect: async () => ({ query: (...a: unknown[]) => connQuery(...a), release: () => undefined }) },
}))
const getAdSpend = vi.fn()
vi.mock('../metrics/spend', () => ({ getAdSpend: (...a: unknown[]) => getAdSpend(...a) }))

import { dailyAfterRaise, explainMonthly, monthlyFromDaily, previewDailyBudget, rollDailyBudgets, setDailyBudget, validDaily } from '../dailyBudget'

// 3:00 PM ET on these days.
const at = (d: string) => new Date(`${d}T20:00:00Z`)

beforeEach(() => {
  query.mockReset()
  connQuery.mockReset()
  getAdSpend.mockReset()
})

describe('monthly budget from $X/day', () => {
  it('this month: spent so far plus X for every day left, today included', () => {
    // Dec 16: days 16 to 31 = 16 days left.
    expect(monthlyFromDaily(145, 2976.4, '2026-12-16')).toEqual({
      month: '2026-12', daily: 145, spentBeforeToday: 2976.4, daysLeft: 16, daysInMonth: 31, monthly: 2976.4 + 145 * 16,
    })
  })
  it('on the 1st: X x days in the month, nothing spent yet', () => {
    expect(monthlyFromDaily(100, 999, '2027-02-01')).toMatchObject({ spentBeforeToday: 0, daysLeft: 28, daysInMonth: 28, monthly: 2800 })
  })
  it('last day of the month: one day left', () => {
    expect(monthlyFromDaily(50, 1000, '2026-12-31')).toMatchObject({ daysLeft: 1, monthly: 1050 })
  })
  it('the sentence shown in Settings', () => {
    expect(explainMonthly(monthlyFromDaily(145, 2976.4, '2026-12-16'))).toBe('$145.00/day: $2,976.40 already spent this month + $145.00 x 16 days left = $5,296.40')
    expect(explainMonthly(monthlyFromDaily(100, 0, '2027-01-01'))).toBe('$100.00/day x 31 days = $3,100.00')
  })
  it('valid daily amounts', () => {
    expect(validDaily(0)).toBe(true)
    expect(validDaily(150.5)).toBe(true)
    expect(validDaily(-1)).toBe(false)
    expect(validDaily(Number.NaN)).toBe(false)
    expect(validDaily('150')).toBe(false)
  })
  it('a Slack raise spreads over the days left', () => {
    // +$160 with 16 days left = +$10/day.
    expect(dailyAfterRaise(145, 160, '2026-12-16')).toBe(155)
  })
})

describe('preview and save', () => {
  it('preview reads spend through ET yesterday and saves nothing', async () => {
    getAdSpend.mockResolvedValue(1044.25)
    const m = await previewDailyBudget('c1', 66, at('2026-12-16'))
    const w = getAdSpend.mock.calls[0][1]
    expect([w.from, w.to]).toEqual(['2026-12-01', '2026-12-15'])
    expect(m.monthly).toBe(1044.25 + 66 * 16)
    expect(query).not.toHaveBeenCalled()
    expect(connQuery).not.toHaveBeenCalled()
  })
  it('on the 1st it does not read spend', async () => {
    const m = await previewDailyBudget('c1', 100, at('2027-01-01'))
    expect(getAdSpend).not.toHaveBeenCalled()
    expect(m.monthly).toBe(3100)
  })
  it('save writes daily, month and monthly in one transaction with who and why', async () => {
    getAdSpend.mockResolvedValue(2000)
    connQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FOR UPDATE')) return { rows: [{ before: '4350' }] }
      if (sql.startsWith('UPDATE')) return { rows: [{ after: '4320' }] }
      return { rows: [] }
    })
    await setDailyBudget('c1', 145, { label: 'Jayden G', via: 'dashboard' }, at('2026-12-16'))
    const sqls = connQuery.mock.calls.map((c) => c[0] as string)
    expect(sqls[0]).toBe('BEGIN')
    expect(connQuery.mock.calls[1][1]).toEqual(['Jayden G', 'dashboard', expect.stringContaining('already spent this month')])
    const upd = connQuery.mock.calls.find((c) => (c[0] as string).startsWith('UPDATE'))!
    expect(upd[1]).toEqual(['c1', 145, '2026-12', 2000 + 145 * 16])
    expect(sqls).toContain('COMMIT')
  })
  it('turning it off keeps the monthly figure', async () => {
    connQuery.mockImplementation(async (sql: string) => (sql.includes('FOR UPDATE') ? { rows: [{ before: '4350' }] } : { rows: [{ after: '4350' }] }))
    await setDailyBudget('c1', null, { label: 'J', via: 'dashboard' })
    const upd = connQuery.mock.calls.find((c) => (c[0] as string).startsWith('UPDATE'))!
    expect(upd[0]).not.toContain('monthly_budget_target =')
    expect(upd[1]).toEqual(['c1', null, null])
  })
})

describe('new month roll-over', () => {
  it('sets X x days in the month for clients not yet rolled, and logs it as Kado', async () => {
    query.mockResolvedValue({ rows: [{ id: 'c1', daily: '145.00' }] })
    connQuery.mockImplementation(async (sql: string) => (sql.includes('FOR UPDATE') ? { rows: [{ before: '5296.4' }] } : { rows: [{ after: '4495' }] }))
    const n = await rollDailyBudgets(at('2027-01-01'))
    expect(n).toBe(1)
    expect(query.mock.calls[0][1]).toEqual(['2027-01'])
    const upd = connQuery.mock.calls.find((c) => (c[0] as string).startsWith('UPDATE'))!
    expect(upd[1]).toEqual(['c1', 145, '2027-01', 4495])
    expect(connQuery.mock.calls[1][1]).toEqual(['Kado', 'kado', 'New month: $145.00/day x 31 days = $4,495.00'])
  })
  it('nothing to roll mid-month once done', async () => {
    query.mockResolvedValue({ rows: [] })
    expect(await rollDailyBudgets(at('2027-01-15'))).toBe(0)
    expect(connQuery).not.toHaveBeenCalled()
  })
})
