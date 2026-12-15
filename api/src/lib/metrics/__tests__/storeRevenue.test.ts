import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
import { db } from '../../../db'
import {
  checkRevenueBasis,
  decideRevenueBasis,
  requestedRevenueBasis,
  revenueBasis,
  revenueBasisStatus,
  revenueSql,
  shopifyRefundNetReduction,
  shopifySalesBreakdown,
} from '../storeRevenue'

const q = db.query as unknown as ReturnType<typeof vi.fn>
const NET = { METRICS_REVENUE_BASIS: 'net_sales' } as NodeJS.ProcessEnv

describe('revenue basis flag', () => {
  it('is off by default', () => {
    expect(requestedRevenueBasis({})).toBe('total_price')
    expect(revenueBasis()).toBe('total_price')
    expect(revenueSql('p', 'total_price')).toBe('p.revenue')
  })
  it('never mixes bases: net_sales reads only net_sales', () => {
    expect(requestedRevenueBasis(NET)).toBe('net_sales')
    expect(revenueSql('p', 'net_sales')).toBe('p.net_sales')
    expect(revenueSql('', 'net_sales')).toBe('net_sales')
    expect(revenueSql('p', 'net_sales')).not.toMatch(/COALESCE|revenue/)
  })
})

describe('net sales coverage guard', () => {
  it('pure decision', () => {
    expect(decideRevenueBasis('net_sales', 0)).toBe('net_sales')
    expect(decideRevenueBasis('net_sales', 1)).toBe('total_price')
    expect(decideRevenueBasis('net_sales', null)).toBe('total_price')
    expect(decideRevenueBasis('total_price', 0)).toBe('total_price')
  })
  it('refuses with 1 uncovered purchase and says so on health', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    q.mockResolvedValueOnce({ rows: [{ n: '1' }] })
    const s = await checkRevenueBasis(NET)
    expect(s).toMatchObject({ revenueBasisRequested: 'net_sales', revenueBasisEffective: 'total_price', revenueBasisUncovered: 1 })
    expect(revenueBasis()).toBe('total_price')
    expect(revenueSql('p')).toBe('p.revenue')
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })
  it('accepts with 0 uncovered', async () => {
    q.mockResolvedValueOnce({ rows: [{ n: '0' }] })
    await checkRevenueBasis(NET)
    expect(revenueBasisStatus()).toMatchObject({ revenueBasisRequested: 'net_sales', revenueBasisEffective: 'net_sales', revenueBasisUncovered: 0, revenueBasisError: null })
    expect(revenueSql('p')).toBe('p.net_sales')
  })
  it('a failed check stays on total_price', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    q.mockRejectedValueOnce(new Error('db down'))
    const s = await checkRevenueBasis(NET)
    expect(s).toMatchObject({ revenueBasisEffective: 'total_price', revenueBasisUncovered: null, revenueBasisError: 'db down' })
    err.mockRestore()
  })
  it('flag off: no query, total_price', async () => {
    q.mockClear()
    const s = await checkRevenueBasis({})
    expect(q).not.toHaveBeenCalled()
    expect(s).toMatchObject({ revenueBasisRequested: 'total_price', revenueBasisEffective: 'total_price', revenueBasisUncovered: null })
  })
})

describe('Shopify net sales', () => {
  it('US shop: subtotal after discounts, no tax, no shipping', () => {
    const b = shopifySalesBreakdown({
      subtotal_price: '45.00', total_tax: '3.60', total_discounts: '5.00', taxes_included: false,
      total_shipping_price_set: { shop_money: { amount: '6.95' } },
      line_items: [{ price: '50.00', quantity: 1, total_discount: '5.00' }],
    })
    expect(b).toEqual({ netSales: 45, grossSales: 50, discounts: 5, tax: 3.6, shipping: 6.95, taxesIncluded: false })
  })
  it('tax-included shop: the line item tax comes out', () => {
    const b = shopifySalesBreakdown({
      subtotal_price: '120.00', total_tax: '21.00', taxes_included: true, total_discounts: '0',
      line_items: [{ price: '120.00', quantity: 1, tax_lines: [{ price: '20.00' }] }],
    })
    expect(b.netSales).toBe(100) // shipping tax (1.00) was never in the subtotal
    expect(b.tax).toBe(21)
  })
  it('gift cards sold are not sales', () => {
    const b = shopifySalesBreakdown({
      subtotal_price: '75.00', total_tax: '0', taxes_included: false,
      line_items: [{ price: '25.00', quantity: 1 }, { price: '50.00', quantity: 1, gift_card: true }],
    })
    expect(b.netSales).toBe(25)
  })
  it('uses current_ values so edits and refunds are reflected', () => {
    expect(shopifySalesBreakdown({ subtotal_price: '80', current_subtotal_price: '40', line_items: [] }).netSales).toBe(40)
  })
  it('refunds: items come off, a shipping-only refund takes nothing', () => {
    expect(shopifyRefundNetReduction([{ subtotal: '20.00', total_tax: '1.60' }], false)).toBe(20)
    expect(shopifyRefundNetReduction([{ subtotal: '24.00', total_tax: '4.00' }], true)).toBe(20)
    expect(shopifyRefundNetReduction([], false)).toBe(0)
    expect(shopifyRefundNetReduction([{ subtotal: '50', line_item: { gift_card: true } }], false)).toBe(0)
  })
})
