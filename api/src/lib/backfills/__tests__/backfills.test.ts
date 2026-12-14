import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
import { parseBackfillArgs, redact } from '../common'
import { gqlOrderToMoney } from '../shopifyNetSales'
import { reconcileTop } from '../klaviyoDaily'
import { shopifySalesBreakdown } from '../../metrics/storeRevenue'

describe('backfill args', () => {
  it('dry run is the default; only --write writes, and --dry-run always wins', () => {
    expect(parseBackfillArgs([], 180)).toEqual({ write: false, days: 180, clientId: null })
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
