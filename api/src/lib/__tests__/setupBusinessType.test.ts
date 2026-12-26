import { describe, it, expect, vi, beforeEach } from 'vitest'

const query = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../slackUpdates', () => ({ getSlackConfig: async () => ({ teamUrl: null, clientUrl: null }), postSlack: vi.fn() }))
vi.mock('../../jobs/shopifyAnalytics/run', () => ({ shopifyAuth: vi.fn() }))

import { fixFor, healthMessage, runChecks, setupItemDef } from '../clientSetup'

function answer(niche: string) {
  query.mockImplementation(async (q: unknown) => {
    const sql = String(q)
    if (sql.includes('FROM client_integrations')) return { rows: [] }
    if (sql.includes('FROM clients WHERE id')) return { rows: [{ gcg_start_date: null, target_roas: null, target_cpa: null, pre_launch: false, niche }] }
    return { rows: [{ last_spend: null, any_spend: true, spend_7d: true, last_order: null, any_order: false, last_visit: null }] }
  })
}

// 2026-12-26: New Homes Construction (lead gen, no Shopify) got "Shopify
// orders reaching Kado is broken" and a Shopify-only pixel fix.
describe('setup checks follow the business type', () => {
  beforeEach(() => query.mockReset())

  it('a lead gen client is never alerted about Shopify', async () => {
    answer('lead_gen')
    const r = await runChecks('c1')
    expect(r.shopify_connected.applies).toBe(false)
    expect(r.shopify_app.applies).toBe(false)
    expect(r.kado_pixel.applies).toBe(true)
  })

  it('a store with no Shopify connected still gets the alert', async () => {
    answer('ecommerce')
    const r = await runChecks('c1')
    expect(r.shopify_connected).toMatchObject({ ok: false, applies: true, detail: 'Shopify not connected in Kado' })
  })

  it('the pixel fix points lead clients at their site or funnel, stores at Shopify', () => {
    const d = setupItemDef('kado_pixel')!
    for (const n of ['lead_gen', 'call', 'saas', 'info_product']) expect(fixFor(d, n)).toMatch(/landing page, funnel step/)
    expect(fixFor(d, 'ecommerce')).toMatch(/Shopify Customer Events/)
    const msg = healthMessage('New Homes Construction', ['kado_pixel'], [], { kado_pixel: { ok: false, applies: true, detail: 'The Kado pixel has never seen a visit' } }, 'lead_gen')
    expect(msg).toContain('landing page, funnel step')
    expect(msg).not.toContain('Shopify')
  })
})
