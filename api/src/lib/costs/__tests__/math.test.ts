import { describe, expect, it } from 'vitest'
import {
  actualPaymentFee,
  adBreakEvens,
  breakEvenFromSummary,
  chooseClientBreakEven,
  fulfillmentCost,
  fulfillmentMode,
  lineNet,
  MIN_ORDERS_AD,
  MIN_ORDERS_CLIENT,
  missingCostProducts,
  orderCogs,
  orderFee,
  summarizeOrders,
  type CostLine,
  type CostSettings,
  type OrderCostRow,
} from '../math'

const line = (o: Partial<CostLine> = {}): CostLine => ({ quantity: 1, unitPrice: 30, lineDiscount: 0, unitCost: null, ...o })
const S: CostSettings = { cogsPercent: 30, feePercent: 3, fulfillmentFlat: 5, fulfillmentPerItem: null }
const order = (o: Partial<OrderCostRow> = {}): OrderCostRow => ({
  purchaseId: 'p',
  sales: 100,
  grossSales: 110,
  netSales: 100,
  totalCharged: 108,
  lines: [line({ quantity: 2, unitPrice: 50, unitCost: 10 })],
  actualFee: 3,
  ...o,
})

describe('COGS per order: costed vs fallback', () => {
  it('a line with a Shopify cost is quantity x unit cost', () => {
    const c = orderCogs([line({ quantity: 3, unitCost: 4.3 })], 30)
    expect(c.costedCogs).toBeCloseTo(12.9)
    expect(c.fallbackCogs).toBe(0)
    expect(c.unitsCosted).toBe(3)
    expect(c.unknown).toBe(false)
  })
  it('a line with no cost uses the COGS % of its net price (after discounts) and is marked fallback', () => {
    const l = line({ quantity: 2, unitPrice: 40, lineDiscount: 10, unitCost: null })
    expect(lineNet(l)).toBe(70)
    const c = orderCogs([l], 30)
    expect(c.fallbackCogs).toBeCloseTo(21)
    expect(c.unitsFallback).toBe(2)
    expect(c.unitsCosted).toBe(0)
  })
  it('mixed lines add up; gift cards carry no COGS and no units', () => {
    const c = orderCogs([line({ unitCost: 8 }), line({ unitPrice: 20 }), line({ unitPrice: 50, giftCard: true })], 25)
    expect(c.cogs).toBeCloseTo(8 + 5)
    expect(c.units).toBe(2)
  })
  it('no cost and no COGS % = unknown (counted as 0)', () => {
    const c = orderCogs([line()], null)
    expect(c.cogs).toBe(0)
    expect(c.unknown).toBe(true)
  })
  it('a cost of 0 is a real cost, not a fallback', () => {
    expect(orderCogs([line({ unitCost: 0 })], 30).unitsCosted).toBe(1)
  })
})

describe('payment fee source selection', () => {
  const tx = (o: Record<string, unknown>) => ({ kind: 'SALE', status: 'SUCCESS', gateway: 'shopify_payments', fees: [{ amount: { amount: '3.20' } }], ...o })
  it('the actual Shopify Payments fee from successful sale or capture transactions', () => {
    expect(actualPaymentFee([tx({}), tx({ kind: 'CAPTURE', fees: [{ amount: { amount: '0.30' } }] })])).toEqual({ amount: 3.5, gateways: ['shopify_payments'] })
  })
  it('authorized but not captured, failed, or refund transactions give no actual fee', () => {
    expect(actualPaymentFee([tx({ kind: 'AUTHORIZATION' })])).toBeNull()
    expect(actualPaymentFee([tx({ status: 'FAILURE' })])).toBeNull()
    expect(actualPaymentFee([tx({ kind: 'REFUND' })])).toBeNull()
    expect(actualPaymentFee([tx({ gateway: 'paypal', fees: [] })])).toBeNull()
    expect(actualPaymentFee(null)).toBeNull()
  })
  it('actual fee wins; else the fee % of the total charged', () => {
    expect(orderFee(3.2, 100, 2.9)).toEqual({ fee: 3.2, source: 'shopify_payments' })
    expect(orderFee(null, 100, 2.9)).toEqual({ fee: expect.closeTo(2.9), source: 'fallback_pct' })
    expect(orderFee(null, 100, null)).toEqual({ fee: 0, source: 'fallback_pct' })
    expect(orderFee(0, 100, 2.9).source).toBe('shopify_payments')
  })
})

describe('fulfillment modes', () => {
  it('per order, per item, both, none', () => {
    expect(fulfillmentMode({ fulfillmentFlat: 5, fulfillmentPerItem: null })).toBe('per_order')
    expect(fulfillmentMode({ fulfillmentFlat: null, fulfillmentPerItem: 1.5 })).toBe('per_item')
    expect(fulfillmentMode({ fulfillmentFlat: 5, fulfillmentPerItem: 1.5 })).toBe('both')
    expect(fulfillmentMode({ fulfillmentFlat: 0, fulfillmentPerItem: null })).toBe('none')
  })
  it('cost = $ per order + $ per item x units', () => {
    expect(fulfillmentCost({ fulfillmentFlat: 5, fulfillmentPerItem: null }, 3)).toBe(5)
    expect(fulfillmentCost({ fulfillmentFlat: null, fulfillmentPerItem: 1.5 }, 3)).toBe(4.5)
    expect(fulfillmentCost({ fulfillmentFlat: 5, fulfillmentPerItem: 1.5 }, 3)).toBe(9.5)
  })
})

describe('client break-even from real orders', () => {
  it('contribution = sales - COGS - fees - fulfillment; break-even = sales / contribution', () => {
    const sum = summarizeOrders([order()], S)
    // 100 - 20 COGS - 3 fee - 5 fulfillment = 72
    expect(sum.contribution).toBeCloseTo(72)
    expect(breakEvenFromSummary(sum)).toBeCloseTo(100 / 72)
  })
  it('orders with no line items are left out', () => {
    expect(summarizeOrders([order({ lines: [] })], S).orders).toBe(0)
  })
  it(`with ${MIN_ORDERS_CLIENT} orders it uses real orders; with ${MIN_ORDERS_CLIENT - 1} it keeps the margin formula`, () => {
    const many = Array.from({ length: MIN_ORDERS_CLIENT }, () => order())
    const real = chooseClientBreakEven(summarizeOrders(many, S), 1.8)
    expect(real.source).toBe('real_orders')
    expect(real.roas).toBeCloseTo(100 / 72)
    expect(real.unitsCostedPct).toBe(100)
    const few = chooseClientBreakEven(summarizeOrders(many.slice(1), S), 1.8)
    expect(few).toMatchObject({ source: 'margins', roas: 1.8 })
    expect(few.reason).toBe('19 real orders with line items in the last 30 settled days (needs 20)')
    expect(chooseClientBreakEven(summarizeOrders([], S), null)).toMatchObject({ source: 'unknown', roas: null })
  })
  it('products without a cost and no COGS % set: not real orders', () => {
    const rows = Array.from({ length: 25 }, () => order({ lines: [line()] }))
    const be = chooseClientBreakEven(summarizeOrders(rows, { ...S, cogsPercent: null }), null)
    expect(be.source).toBe('unknown')
    expect(be.reason).toMatch(/no Shopify cost and no COGS %/)
  })
  it('a margin of 5% or less gives no break-even', () => {
    expect(breakEvenFromSummary({ sales: 100, contribution: 5 })).toBeNull()
    expect(breakEvenFromSummary({ sales: 100, contribution: -10 })).toBeNull()
  })
})

describe('per-ad break-even: the 5-order threshold', () => {
  const rows = (adId: string, n: number, unitCost: number) => Array.from({ length: n }, () => order({ adId, lines: [line({ quantity: 1, unitPrice: 100, unitCost })] }))
  it(`${MIN_ORDERS_AD - 1} orders uses the client's; ${MIN_ORDERS_AD} gets its own`, () => {
    const m = adBreakEvens([...rows('a4', 4, 60), ...rows('a5', 5, 60)], S, 1.6)
    expect(m.get('a4')).toMatchObject({ scope: 'client', roas: 1.6, orders: 4 })
    const own = m.get('a5')!
    expect(own.scope).toBe('ad')
    expect(own.orders).toBe(5)
    // 100 - 60 - 3 - 5 = 32 -> 3.125
    expect(own.roas).toBeCloseTo(100 / 32)
    expect(own.aov).toBe(100)
  })
  it('orders not tied to an ad are ignored', () => {
    expect(adBreakEvens([order({ adId: null })], S, 2).size).toBe(0)
  })
})

describe('products with no Shopify cost', () => {
  it('top 5 by units with % of all units, then "+N more"', () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ title: `Cap ${i}`, variantTitle: 'Default Title', units: 10 - i, costed: false }))
    const r = missingCostProducts([...rows, { title: 'Hoodie', variantTitle: 'Large', units: 50, costed: true }], 100)
    expect(r.top).toHaveLength(5)
    expect(r.top[0]).toEqual({ title: 'Cap 0', units: 10, pct: 10 })
    expect(r.more).toBe(2)
  })
  it('variant names show, Default Title does not', () => {
    const r = missingCostProducts([{ title: 'Hoodie', variantTitle: 'Large', units: 2, costed: false }], 4)
    expect(r.top[0]).toEqual({ title: 'Hoodie (Large)', units: 2, pct: 50 })
  })
})
