import { describe, it, expect, beforeAll } from 'vitest'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// The Products page's logic lives in the dashboard (dashboard/src/lib/products.ts),
// loaded at run time like metaSwitchesUi.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let m: any
beforeAll(async () => {
  const file = resolve(__dirname, '..', '..', '..', '..', 'dashboard', 'src', 'lib', 'products.ts')
  m = await import(/* @vite-ignore */ pathToFileURL(file).href)
})

const row = (title: string, sales: number, units: number, orders: number, profit: number | null) => ({ title, sales, units, orders, profitAfterCost: profit })

describe('Products page helpers', () => {
  it('sorts by the chosen column, blank profit last, ties by name', () => {
    const rows = [row('B hat', 100, 2, 2, null), row('A hat', 100, 5, 1, 40), row('C hat', 50, 9, 3, 60)]
    expect(m.sortProducts(rows, 'sales').map((r: { title: string }) => r.title)).toEqual(['A hat', 'B hat', 'C hat'])
    expect(m.sortProducts(rows, 'units').map((r: { title: string }) => r.title)).toEqual(['C hat', 'A hat', 'B hat'])
    expect(m.sortProducts(rows, 'orders').map((r: { title: string }) => r.title)).toEqual(['C hat', 'B hat', 'A hat'])
    expect(m.sortProducts(rows, 'profit').map((r: { title: string }) => r.title)).toEqual(['C hat', 'A hat', 'B hat'])
    expect(rows[0].title).toBe('B hat') // not sorted in place
  })

  it('says what a cost is based on', () => {
    expect(m.costNote('real')).toBeNull()
    expect(m.costNote('cogs_pct')).toMatch(/COGS %/)
    expect(m.costNote('partly_cogs_pct')).toMatch(/Some units/)
    expect(m.costNote('unknown')).toMatch(/Settings/)
  })

  it('names where an order came from, with no em dashes', () => {
    expect(m.sourceLabel(null)).toBe('Not traced to an ad')
    expect(m.sourceLabel({ platform: 'facebook_ads', campaignName: 'TOF', adName: 'UGC A', matchLevel: 'ad_id' })).toBe('Meta / TOF / UGC A')
    expect(m.sourceLabel({ platform: 'facebook_ads', campaignName: 'TOF', adName: null, matchLevel: 'campaign' })).toBe('Meta / TOF')
    expect(m.sourceLabel({ platform: 'facebook_ads', campaignName: null, adName: null, matchLevel: 'unmatched_paid' })).toBe('Meta ad, not sure which')
    expect(m.sourceLabel({ platform: 'google_ads', campaignName: 'Brand', adName: null, matchLevel: 'campaign' })).toBe('Google / Brand')
    for (const b of ['real', 'cogs_pct', 'partly_cogs_pct', 'unknown']) expect(m.costNote(b) ?? '').not.toContain('—')
  })
})
