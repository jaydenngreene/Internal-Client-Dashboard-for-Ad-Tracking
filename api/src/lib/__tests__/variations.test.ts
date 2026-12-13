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

import sharp from 'sharp'
import { audienceOf, decodeVariation, offerBlocks, readCreative, requestedMessage, saveVariations, suggestedCount, versionsDaily } from '../creativeTesting/variations'
import { difference, findByName, fingerprint, parseAsk, SAME_IMAGE } from '../creativeTesting/variationAsk'
import { catalogCreativeParams, copiedAdsetParams } from '../creativeTesting/metaBuilder'
import { compareAdText } from '../creativeTesting/productImages'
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
    const [line, actions] = offerBlocks({ clientId: CLIENT, adId: '120251674266060774', adName: 'Ali_Hoodie', daily: [6, 12, 18], note: null, suggested: 2 }) as any[]
    expect(line.text.text).toContain('up to 10 if')
    expect(line.text.text).toContain('*$12/day* extra for 7 days ($84)')
    expect(actions.elements.map((e: any) => e.text.text)).toEqual(['Make 1 ($6/day)', 'Make 2 ($12/day)', 'Make 3 ($18/day)', 'Dismiss'])
    expect(line.text.text).toContain('Kado suggests *2*')
    expect(actions.elements.map((e: any) => e.style)).toEqual([undefined, 'primary', undefined, undefined])
    expect(decodeVariation(actions.elements[3].action_id, actions.elements[3].value)).toMatchObject({ verb: 'dismiss', adId: '120251674266060774' })
    expect(actions.elements[1].confirm.text.text).toContain('Did the client OK *$12 more a day*')
    expect(actions.elements[1].confirm.text.text.length).toBeLessThanOrEqual(300)
    expect(decodeVariation(actions.elements[1].action_id, actions.elements[1].value)).toEqual({ verb: 'make', clientId: CLIENT, adId: '120251674266060774', count: 2, daily: 12 })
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
  it('reads a catalog ad: text only, no image', () => {
    expect(readCreative({ product_set_id: '9', object_story_spec: { template_data: { message: 'Come back', name: '{{product.name}}', link: 'https://x' } } })).toMatchObject({ ok: true, source: { kind: 'catalog', primary_text: 'Come back', ad_headline: '{{product.name}}', hashes: [] } })
  })
  it('refuses videos and carousels', () => {
    for (const c of [{ video_id: '1' }, { product_set_id: '9', object_story_spec: { template_data: { child_attachments: [{ static_card: true, video_id: '3' }] } } }, { object_story_spec: { link_data: { child_attachments: [{}] } } }, {}]) expect(readCreative(c).ok).toBe(false)
  })
})

const reach = (...n: string[]) => audienceOf({ targeting: { custom_audiences: n.map((name) => ({ name })) } }).audience
it('knows who an ad set reaches from its audiences', () => {
  expect(reach('ATC - 45 Days', 'Abandoned Cart - 45 Days')).toBe('RT_ATC')
  expect(reach('Instagram Retargeting - 45 Days', 'Website Visitors - 45 Days')).toBe('RT_WEB')
  expect(reach('Video Retargeting - 45 Days', 'Lookalike (US, 1%) - People Who Purchased')).toBe('COLD')
  expect(reach()).toBe('COLD')
})
it('suggests as many versions as cost no more a day than the ad spends', () => {
  expect([3, 11, 17, 50].map((d) => suggestedCount([6, 12, 18], d))).toEqual([1, 1, 2, 3])
})

describe('asking Kado in the channel', () => {
  it('reads the number, typos included', () => {
    expect(parseAsk('<@U1> make 2 variaitons of this', true)).toEqual({ count: 2 })
    expect(parseAsk('<@U1> three new versions of Ali_Hoodie', false)).toEqual({ count: 3 })
    expect(parseAsk('<@U1> variations please', true)).toEqual({ count: null })
    expect(parseAsk('<@U1>', true)).toEqual({ count: null }) // just the ad's image
  })
  it('leaves the video ad form and other messages alone', () => {
    expect(parseAsk('<@U1> new ad', true)).toBeNull()
    expect(parseAsk('<@U1> thanks', false)).toBeNull()
  })
  it('finds the ad by name: the longest match, running first', () => {
    const a = (id: string, name: string, on = true) => ({ id, name, on, created: id, hashes: [], url: null })
    const ads = [a('1', 'Ali_Hoodie', false), a('2', 'Ali_Hoodie'), a('3', 'Ali_Hoodie_V2')]
    expect(findByName('make 2 variations of ali hoodie', ads)!.id).toBe('2')
    expect(findByName('make 2 variations of Ali_Hoodie_V2', ads)!.id).toBe('3')
    expect(findByName('make 2 variations of this', ads)).toBeNull()
  })
  it('the same picture resized matches, another one does not', async () => {
    const pic = (c: string) => sharp(Buffer.from(`<svg width="1080" height="1350"><rect width="1080" height="1350" fill="#f2e6d5"/><rect x="250" y="300" width="580" height="800" fill="${c}"/></svg>`)).png().toBuffer()
    const [a, b] = [await pic('#111111'), await pic('#7a1f1f')]
    const small = await sharp(a).resize(300).jpeg({ quality: 60 }).toBuffer()
    expect(difference(await fingerprint(a), await fingerprint(small))).toBeLessThan(SAME_IMAGE)
    expect(difference(await fingerprint(a), await fingerprint(b))).toBeGreaterThan(SAME_IMAGE)
  })
})

describe('building retargeting and catalog versions', () => {
  it('copies the original audience, with its own budget', () => {
    const targeting = { custom_audiences: [{ id: '1' }], excluded_custom_audiences: [{ id: '2' }] }
    expect(copiedAdsetParams({ targeting, promoted_object: { pixel_id: 'p' }, billing_event: 'IMPRESSIONS', optimization_goal: 'OFFSITE_CONVERSIONS', attribution_spec: [] }, { name: 'n', campaignId: 'c', dailyBudget: 8, launchDate: '2026-12-20' }))
      .toMatchObject({ targeting, campaign_id: 'c', daily_budget: 800, promoted_object: { pixel_id: 'p' } })
  })
  it('a catalog version changes the text and keeps the products', () => {
    const p = catalogCreativeParams({ product_set_id: '9', object_story_spec: { page_id: '1', template_data: { message: 'Old', name: '{{product.name}}', link: 'https://x' } } }, { name: 'n', primaryText: 'New', headline: '{{product.name}}', description: '', urlTags: 't' }) as any
    expect(p.product_set_id).toBe('9')
    expect(p.object_story_spec.template_data).toEqual({ message: 'New', name: '{{product.name}}', link: 'https://x' })
    expect(() => catalogCreativeParams({}, { name: 'n', primaryText: 'N', headline: '', description: '', urlTags: 't' })).toThrow(/no longer a catalog ad/)
  })
  it('saves catalog versions from text alone, under the retargeting audience', async () => {
    state.request = { ...state.request, ad_name: 'Abandoned_Cart', ad_count: 1, source: { kind: 'catalog', audience: 'RT_ATC', adset_id: '5', primary_text: 'Come back', ad_headline: '{{product.name}}', ad_description: '', landing_url: 'https://x.com/' } }
    const r = await saveVariations(CLIENT, REQ, [{ hook: 'question', awareness: 'most_aware', concept: 'Nudge', primary_text: 'Still thinking about it?', compliance: 'pass' } as any], false)
    expect(r.errors).toEqual([])
    expect(r.ads![0]).toMatch(/_RT_ATC_V1_01_Catalog_Question$/)
    expect(isTestAdName(r.ads![0])).toBe(true)
    expect(state.writes.find((w) => w.sql.includes('INSERT INTO creative_adsets'))!.params[2]).toBe('RT_ATC')
  })
})

it('the words read on an image must match the approved copy', () => {
  expect(compareAdText(['The Greatest', 'Shop now'], ['THE GREATEST', 'SHOP NOW'])).toEqual([])
  expect(compareAdText(['The Greatest'], ['The Gratest']).join()).toContain('misspelled')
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
  it("a competitor rebuild may keep its own copy (it was written for the client)", async () => {
    state.request = { ...state.request, ad_count: 1, source: { kind: 'competitor', primary_text: 'While he truly shook up the world' } }
    const r = await saveVariations(CLIENT, REQ, [ad({ primary_text: 'While he truly shook up the world' })], true)
    expect(r.errors.join()).not.toContain('primary text is the same')
  })
  it('a request another run is working on is left alone', async () => {
    const source = { ...(state.request.source as object), claim: { run: 'night', at: new Date().toISOString() } }
    state.request = { ...state.request, source }
    expect((await saveVariations(CLIENT, REQ, [ad()], true, 'button')).errors[0]).toContain('Another run')
    state.request = { ...state.request, source: { ...source, claim: { run: 'night', at: new Date(Date.now() - 3_600_000).toISOString() } } }
    expect((await saveVariations(CLIENT, REQ, [ad()], true, 'button')).errors.join()).not.toContain('Another run')
  })
  it('versions written but never posted can be replaced', async () => {
    state.request = { ...state.request, status: 'made', posted_at: null, adset_id: 'old-set' }
    expect(await saveVariations(CLIENT, REQ, [ad(), ad({ hook: 'stat', on_image_headline: 'Three heavyweight titles', primary_text: 'Three titles. One voice.' })], false)).toMatchObject({ ok: true, saved: true })
    expect(state.writes[0].sql).toContain("status = 'rejected'")
  })
  it('a request already made can’t be made twice', async () => {
    state.request = { ...state.request, status: 'made', posted_at: '2026-12-12' }
    expect((await saveVariations(CLIENT, REQ, two(), false)).errors[0]).toContain('already made')
  })
})
