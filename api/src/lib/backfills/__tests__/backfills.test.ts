import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
import { db } from '../../../db'
import { parseBackfillArgs, redact } from '../common'
import { coverageReport, gqlOrderToMoney, markProcessorAmounts, netSalesCoverage } from '../shopifyNetSales'
import { reconcileTop } from '../klaviyoDaily'
import { shopifySalesBreakdown } from '../../metrics/storeRevenue'

describe('backfill args', () => {
  it('dry run is the default; only --write writes, and --dry-run always wins', () => {
    expect(parseBackfillArgs([], 180)).toEqual({ write: false, days: 180, clientId: null, coverage: false, csvDir: null })
    expect(parseBackfillArgs(['--write'], 90).write).toBe(true)
    expect(parseBackfillArgs(['--write', '--dry-run'], 90).write).toBe(false)
    expect(parseBackfillArgs(['--days', '30', '--client', '11111111-2222-3333-4444-555555555555'], 90)).toMatchObject({ days: 30 })
    expect(() => parseBackfillArgs(['--days', '0'], 90)).toThrow()
    expect(() => parseBackfillArgs(['--force'], 90)).toThrow()
  })
  it('never prints tokens', () => {
    expect(redact('GET https://graph.facebook.com/x?access_token=EAAB123&limit=1')).toBe('GET https://graph.facebook.com/x?access_token=[REDACTED]&limit=1')
  })
})

describe('Shopify GraphQL order -> net sales', () => {
  it('matches the webhook math', () => {
    const m = gqlOrderToMoney({
      id: 'gid://shopify/Order/1',
      taxesIncluded: true,
      currentSubtotalPriceSet: { shopMoney: { amount: '60.00' } },
      currentTotalTaxSet: { shopMoney: { amount: '10.00' } },
      currentTotalDiscountsSet: { shopMoney: { amount: '0.00' } },
      totalShippingPriceSet: { shopMoney: { amount: '5.00' } },
      lineItems: { nodes: [{ quantity: 1, originalUnitPriceSet: { shopMoney: { amount: '60.00' } }, taxLines: [{ priceSet: { shopMoney: { amount: '10.00' } } }] }] },
    })
    expect(shopifySalesBreakdown(m)).toMatchObject({ netSales: 50, shipping: 5, tax: 10, taxesIncluded: true })
  })
})

describe('Klaviyo reconcile', () => {
  it('picks the campaign with the most daily revenue', () => {
    const r = (campaignId: string, revenue: number) => ({ campaignId, campaignName: campaignId, messageId: 'm', channel: 'email' as const, date: '2026-12-01', recipients: 0, opens: 0, clicks: 0, revenue, orders: 1 })
    expect(reconcileTop([r('a', 10), r('b', 30), r('a', 15)])).toEqual({ campaignId: 'b', name: 'b', revenue: 30, orders: 1 })
    expect(reconcileTop([])).toBeNull()
  })
})

describe('net-sales --coverage (read-only)', () => {
  const q = db.query as unknown as ReturnType<typeof vi.fn>
  it('--coverage never writes, even with --write', () => {
    expect(parseBackfillArgs(['--coverage', '--write'], 0)).toMatchObject({ coverage: true, write: false })
  })
  it('counts uncovered purchases per client with internal ids only, and only SELECTs', async () => {
    q.mockReset()
    q.mockResolvedValueOnce({
      rows: [
        { client_id: 'c1', name: 'A', purchases: '10', uncovered: '10', sample: ['p1', 'p2'] },
        { client_id: 'c2', name: 'B', purchases: '5', uncovered: '0', sample: null },
      ],
    })
    const c = await netSalesCoverage()
    expect(q.mock.calls[0][0]).toMatch(/^\s*SELECT/)
    expect(q.mock.calls[0][0]).not.toMatch(/UPDATE|INSERT|DELETE|email|order_id/i)
    expect(c).toMatchObject({ total: 15, uncovered: 10 })
    const r = coverageReport(c)
    expect(r.exitCode).toBe(1)
    expect(r.lines.join('\n')).toContain('TOTAL: 10 of 15 uncovered (33.3% covered)')
    expect(r.lines.join('\n')).toContain('NOT ready')
  })
  it('0 uncovered is ready', () => {
    const r = coverageReport({ rows: [{ clientId: 'c', name: 'A', purchases: 3, uncovered: 0, sample: [] }], total: 3, uncovered: 0 })
    expect(r.exitCode).toBe(0)
    expect(r.lines.at(-1)).toContain('OK to set METRICS_REVENUE_BASIS=net_sales')
  })
  it('processor amounts: dry run only counts', async () => {
    q.mockReset()
    q.mockResolvedValueOnce({ rows: [{ n: '4' }] })
    expect(await markProcessorAmounts({ write: false, clientId: null })).toBe(4)
    expect(q.mock.calls[0][0]).toMatch(/^SELECT COUNT/)
  })
})
