import { beforeEach, describe, expect, it, vi } from 'vitest'

const CLIENT = '7013f0f9-bb13-4cad-ae34-8ebfa0dce83f'
const REQ = '576afce7-a30a-4685-9339-8150338c4b3b'
const state = { request: {} as Record<string, unknown>, taken: [] as { concept_id: string }[], rejected: [] as { on_image_headline: string }[], writes: [] as { sql: string; params: unknown[] }[] }
vi.mock('../../db', () => ({
  db: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const rows = (r: unknown[]) => ({ rows: r, rowCount: r.length })
      if (/^\s*(INSERT|UPDATE)/.test(sql)) {
        state.writes.push({ sql, params })
        return rows([{ id: 'adset-1' }])
      }
      if (sql.includes('FROM ad_variation_requests r JOIN clients')) return rows([state.request])
      if (sql.includes('starts_with(concept_id')) return rows(state.taken)
      if (sql.includes('SELECT on_image_headline')) return rows(state.rejected)
      return rows([])
    }),
  },
}))
vi.mock('../recommendations/targets', () => ({ getClientTarget: async () => ({ targetCpa: null, targetRoas: null }) }))

import { decodeVariation, isRetargeting, offerBlocks, readCreative, requestedMessage, saveVariations, versionsDaily } from '../creativeTesting/variations'
import { isTestAdName, isTestAdsetName } from '../creativeTesting/naming'
import { isWinningAd } from '../recommendations/rules'

const ad = (o: Record<string, unknown> = {}) => ({
  format: 'big_headline', hook: 'question', awareness: 'problem_aware', concept: 'New hook on the Ali hoodie', on_image_headline: 'Who shook up the world?',
  primary_text: 'He stood for more than the belt.', ad_headline: 'Buy 3, Get 1 Free', ad_description: 'Black-owned', presentation: 'hero_cutout',
  background_hex: '#101010', products: [{ handle: 'a', title: 'Ali', url: 'https://dwappeal.com/products/a' }], landing_url: 'https://dwappeal.com/products/a', compliance: 'pass', ...o,
}) as any

beforeEach(() => {
  state.request = { id: REQ, client_id: CLIENT, ad_name: 'Ali_Hoodie', ad_count: 2, daily_budget: '12', status: 'queued', adset_id: null, reject_note: null, source: { primary_text: 'While he truly shook up the world' } }
  state.taken = []
  state.rejected = []
  state.writes = []
})

describe('what new versions cost', () => {
  it('whole dollars a day, 2x target CPA each over 7 days', () => {
    expect([1, 2, 3].map((n) => versionsDaily(n, 20.48))).toEqual([6, 12, 18])
  })
  it('shows the cost before the buttons and asks if the client OKed it', () => {
    const [line, actions] = offerBlocks({ clientId: CLIENT, adId: '120251674266060774', adName: 'Ali_Hoodie', daily: [6, 12, 18], note: null }) as any[]
    expect(line.text.text).toContain('7 days, up to 10')
    expect(line.text.text).toContain('2 = *$12/day* ($84)')
    expect(actions.elements.map((e: any) => e.text.text)).toEqual(['Make 1 ($6/day)', 'Make 2 ($12/day)', 'Make 3 ($18/day)'])
    expect(actions.elements[1].confirm.text.text).toContain('Did the client OK *$12 more a day*')
    expect(actions.elements[1].confirm.text.text.length).toBeLessThanOrEqual(300)
    expect(decodeVariation(actions.elements[1].action_id, actions.elements[1].value)).toEqual({ clientId: CLIENT, adId: '120251674266060774', count: 2, daily: 12 })
    expect(decodeVariation(`var:make:${CLIENT}:120251674266060774:4`, '24')).toBeNull()
  })
  it('a press swaps the buttons for one line and leaves the rest', () => {
    const blocks = [{ block_id: 'x' }, ...(offerBlocks({ clientId: CLIENT, adId: '12345', adName: 'A', daily: [6], note: null }) as any[])]
    const out = requestedMessage({ text: 't', blocks }, '12345', 'done') as any
    expect(out.blocks.map((b: any) => b.block_id)).toEqual(['x', 'var:12345'])
  })
  it('an ad that can’t be varied says why, with no buttons', () => {
    expect((offerBlocks({ clientId: CLIENT, adId: '1', adName: 'A', daily: [], note: 'Video ad.' }) as any[]).map((b) => b.type)).toEqual(['context'])
  })
})

describe('reading the ad', () => {
  it('reads a feed + story image ad', () => {
    const r = readCreative({ asset_feed_spec: { images: [{ hash: 'a' }, { hash: 'b' }], bodies: [{ text: 'P' }], titles: [{ text: 'H' }], descriptions: [{ text: 'D' }], link_urls: [{ website_url: 'https://x/p' }] } })
    expect(r).toMatchObject({ ok: true, source: { hashes: ['a', 'b'], primary_text: 'P', ad_headline: 'H', ad_description: 'D', landing_url: 'https://x/p' } })
  })
  it('refuses videos, carousels and catalog ads', () => {
    for (const c of [{ video_id: '1' }, { object_story_spec: { link_data: { child_attachments: [{}] } } }, { object_story_spec: { template_data: {} } }, {}]) expect(readCreative(c).ok).toBe(false)
  })
})

it('knows a retargeting ad by its names', () => {
  expect(isRetargeting(['Retargeting_Multi_Hat_Static_Ad'])).toBe(true)
  expect(isRetargeting(['Ad', 'DW_RT_Campaign'])).toBe(true)
  expect(isRetargeting(['Ali_Hoodie', 'DW_Creative_Test_Campaign', 'Winter_Creatives', 'Shirt_Art'])).toBe(false)
})

describe('what counts as winning', () => {
  const p = (spend: number, revenue: number, sales: number) => ({ spend, tracedRevenue: revenue, tracedSales: sales, blendedRevenue: revenue, blendedSales: sales }) as any
  it('14 and 7 days decide it; the last 3 days never do', () => {
    expect(isWinningAd(p(128, 514, 7.8), p(120, 495, 8.3), { targetRoas: 2.83 })).toBe(true)
    expect(isWinningAd(p(128, 300, 7.8), p(120, 250, 7), { targetRoas: 2.83 })).toBe(false)
    expect(isWinningAd(p(128, 514, 2), p(120, 495, 2), { targetRoas: 2.83 })).toBe(false) // two sales can be luck
  })
})

describe('saving the versions', () => {
  const two = () => [ad(), ad({ hook: 'stat', on_image_headline: 'Three titles. One conscience.', primary_text: 'Three titles, one stand.' })]
  it('saves them as their own ad set at the budget the button said', async () => {
    const r = await saveVariations(CLIENT, REQ, two(), false)
    expect(r.errors).toEqual([])
    expect(r.ads!.every(isTestAdName)).toBe(true)
    const set = state.writes.find((w) => w.sql.includes('INSERT INTO creative_adsets'))!
    expect(set.params[1]).toMatch(/_COLD_V1_Ali_Hoodie$/)
    expect(isTestAdsetName(set.params[1] as string)).toBe(true)
    expect(set.params[6]).toBe(12)
    expect(state.writes.some((w) => w.sql.includes("SET status = 'made'"))).toBe(true)
  })
  it('a dry run saves nothing', async () => {
    expect((await saveVariations(CLIENT, REQ, two(), true)).ok).toBe(true)
    expect(state.writes).toEqual([])
  })
  it('takes the next free number in the week', async () => {
    const name = (await saveVariations(CLIENT, REQ, two(), true)).ads![0]
    state.taken = [{ concept_id: `${name}_X1` }]
    expect((await saveVariations(CLIENT, REQ, two(), true)).ads![0]).toContain('_COLD_V2_01_')
  })
  it('refuses the wrong count, repeated hooks, rejected hooks and the same primary text', async () => {
    expect((await saveVariations(CLIENT, REQ, [ad()], false)).errors[0]).toContain('exactly 2')
    expect((await saveVariations(CLIENT, REQ, [ad(), ad()], false)).errors.join()).toContain('needs its own hook')
    state.request = { ...state.request, adset_id: 'old', reject_note: 'too generic' }
    state.rejected = [{ on_image_headline: 'Who shook up the world?' }]
    expect((await saveVariations(CLIENT, REQ, two(), false)).errors.join()).toContain('already turned down')
    state.rejected = []
    expect((await saveVariations(CLIENT, REQ, [ad({ primary_text: 'While he truly shook up the world' }), two()[1]], false)).errors.join()).toContain('primary text is the same')
    expect(state.writes).toEqual([])
  })
  it('a request already made can’t be made twice', async () => {
    state.request = { ...state.request, status: 'made' }
    expect((await saveVariations(CLIENT, REQ, two(), false)).errors[0]).toContain('already made')
  })
})
