import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A tiny Meta and database: enough to prove the setup check lists every gap and
// that Try again never makes an ad twice.
const q = vi.hoisted(() => vi.fn())
vi.mock('../../db', () => ({ db: { query: q } }))
// The funding guard (2026-12-16): funded unless a test says otherwise.
const fundingCheck = vi.hoisted(() => vi.fn())
vi.mock('../creativeTesting/funding', async (orig) => ({
  ...(await orig<typeof import('../creativeTesting/funding')>()),
  checkFunding: (...a: unknown[]) => fundingCheck(...a),
  testTargetCpa: async () => 30,
}))

import { buildAdset, failureBlocks, failureLines, pausedForTracking, rateLimitWait, retryBuild, STANDARD_URL_TAGS } from '../creativeTesting/metaBuilder'
import { checkBuildSetup } from '../creativeTesting/setupCheck'
import { applyDecision, approvalBlocks, ApprovalAdset, decidedMessage } from '../creativeTesting/slackApproval'

const ID = '11111111-2222-3333-4444-555555555555'
const ad = (n: number) => ({
  concept_id: `T_AD_${n}`, format: 'meme', hook_type: 'pov', on_image_headline: 'H', primary_text: 'p', ad_headline: 'h', ad_description: 'd',
  landing_url: 'https://shop.example.com/products/x', products: [{ handle: 'x' }], compliance: 'pass', compliance_note: null,
  image_url: 'https://cdn.example.com/a.png', image_url_916: 'https://cdn.example.com/b.png',
})
let adset: ApprovalAdset
let settings: Record<string, unknown>
let config: Record<string, string> | null
let lastError: string | null
let savedAds: Record<string, string | null>
let metaAdsets: Record<string, unknown>[]
let metaAds: Record<string, unknown>[]
let posts: { path: string; body: URLSearchParams }[]
let adTags: string
let fail: ((path: string) => { status: number; error: Record<string, unknown> } | null) | null

beforeEach(() => {
  adset = {
    id: ID, client_id: 'c', client_name: 'Client', name: 'T_SET', angle: 'A', audience: 'COLD', launch_date: '2099-01-05',
    daily_budget: 12, redo_round: 0, status: 'failed', testing_on: true, ads: [ad(1), ad(2)],
  }
  settings = { pixel_id: null, page_id: '555555', instagram_actor_id: '777777', url_tags: null, enabled: true }
  config = { access_token: 't', ad_account_id: '1', pixel_id: '99999' }
  lastError = null
  savedAds = { T_AD_1: null, T_AD_2: null }
  metaAdsets = []
  metaAds = []
  posts = []
  adTags = STANDARD_URL_TAGS
  fail = null
  fundingCheck.mockReset()
  fundingCheck.mockResolvedValue({ ok: true, note: 'Funded.' })

  q.mockReset()
  q.mockImplementation(async (sql: string, p: unknown[] = []) => {
    const rows = (r: unknown[]) => ({ rows: r, rowCount: r.length })
    if (sql.includes("SET status = 'building'")) {
      if (adset.status !== p[1]) return rows([])
      adset.status = 'building'
      return rows([{ client_id: 'c' }])
    }
    if (/UPDATE creative_adsets SET status = \$2/.test(sql)) adset.status = String(p[1])
    if (/UPDATE creative_concepts SET meta_ad_id/.test(sql)) savedAds[String(p[3])] = String(p[1])
    if (sql.includes('FROM creative_adsets s\n     JOIN clients')) return rows([{ ...adset }])
    if (sql.includes('SELECT error FROM creative_adsets')) return rows([{ error: lastError }])
    if (sql.includes('SELECT meta_adset_id, meta_campaign_id')) return rows([{ meta_adset_id: null, meta_campaign_id: null }])
    if (sql.includes('SELECT concept_id, meta_ad_id')) return rows(Object.entries(savedAds).map(([concept_id, meta_ad_id]) => ({ concept_id, meta_ad_id })))
    if (sql.includes("platform IN ('facebook_ads', 'facebook_capi')")) return rows(config?.pixel_id ? [{ platform: 'facebook_ads', pixel_id: config.pixel_id }] : [])
    if (sql.includes('SELECT config FROM client_integrations')) return rows(config ? [{ config }] : [])
    if (sql.includes('AS campaign_id')) return rows([{ campaign_id: null, brand_code: null, name: 'Client' }])
    if (sql.includes('FROM creative_settings')) return rows([settings])
    if (sql.includes('SELECT niche')) return rows([{ niche: null }])
    if (sql.includes('INSERT INTO brief_todos')) return rows([{ id: ID, who: 'Media buyer', text: 'x', first_brief_date: '2026-12-12', priority: 'high' }])
    return rows([])
  })

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: URLSearchParams }) => {
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })
    if (!String(url).includes('graph.facebook.com')) return new Response('img')
    const path = String(url).split('/').slice(4).join('/').split('?')[0]
    const f = fail?.(path)
    if (f) return json({ error: f.error }, f.status)
    if (init?.method === 'POST') {
      posts.push({ path, body: init.body! })
      if (path.endsWith('/adimages')) return json({ images: { a: { hash: 'h' } } })
      return json({ id: `new_${posts.length}` })
    }
    if (path === 'act_1') return json({ id: 'act_1', account_status: 1 })
    if (path === 'act_1/adspixels') return json({ data: [{ id: '99999' }] })
    if (path === 'act_1/adsets') return json({ data: metaAdsets })
    if (path.endsWith('/ads')) return json({ data: path === 'act_1/ads' ? [] : metaAds })
    if (path.endsWith('/instagram_accounts') || path.endsWith('/promote_pages')) return json({ data: [] })
    return json({ id: path, creative: { url_tags: adTags, asset_feed_spec: { link_urls: [{ website_url: 'https://shop.example.com/products/x' }] } } })
  }))
})
afterEach(() => vi.unstubAllGlobals())

const adPosts = () => posts.filter((p) => p.path === 'act_1/ads').map((p) => p.body.get('name'))

describe('Meta call limits', () => {
  const limited = { status: 400, error: { code: 17, message: 'Too many calls from this ad-account' } }
  const was = { ...rateLimitWait }
  beforeEach(() => { rateLimitWait.ms = 1 })
  afterEach(() => { Object.assign(rateLimitWait, was) })

  it('waits the limit out and finishes, with nothing made twice', async () => {
    let n = 0
    fail = (path) => (path !== 'act_1/promote_pages' && ++n % 3 === 0 ? limited : null)
    const r = await buildAdset(ID, { from: 'failed', announce: false })
    expect(r).toMatchObject({ status: 'live', failed: [] })
    expect(adPosts()).toEqual(['T_AD_1', 'T_AD_2'])
    expect(posts.filter((p) => p.path === 'act_1/campaigns')).toHaveLength(1)
    expect(posts.filter((p) => p.path === 'act_1/adsets')).toHaveLength(1)
  })
  it('gives up after a few waits and says why', async () => {
    fail = (path) => (path === 'act_1/adsets' ? limited : null)
    const r = await buildAdset(ID, { from: 'failed', announce: false })
    expect(r.status).toBe('failed')
    expect(r.failed[0].error).toContain('Too many calls')
    expect(posts).toEqual([])
  })
  it('two builds for one client run one after the other', async () => {
    const claims: string[] = []
    const real = q.getMockImplementation()!
    let running = 0
    q.mockImplementation(async (sql: string, p: unknown[] = []) => {
      if (sql.includes('build line')) return { rows: [{ client_id: 'c' }] }
      if (sql.includes("SET status = 'building'")) {
        claims.push(`start ${++running}`)
        adset.status = 'building'
        return { rows: [{ client_id: 'c' }], rowCount: 1 }
      }
      if (/UPDATE creative_adsets SET status = \$2/.test(sql)) running--
      return real(sql, p)
    })
    await Promise.all([buildAdset(ID, { from: 'failed', announce: false }), buildAdset(ID, { from: 'failed', announce: false })])
    expect(claims).toEqual(['start 1', 'start 1'])
  })
})

describe('setup check', () => {
  it('nothing missing', async () => {
    expect(await checkBuildSetup(adset)).toEqual([])
  })
  it('lists every gap at once', async () => {
    config = { access_token: 't', ad_account_id: '1' }
    settings = { ...settings, page_id: null, url_tags: 'utm_source=x' }
    adset.daily_budget = null
    adset.ads[1].image_url_916 = null
    const what = (await checkBuildSetup(adset)).map((g) => g.what).join(' | ')
    for (const w of ['story image', 'No daily budget', 'link tags', 'No Meta pixel', 'which Facebook page']) expect(what).toContain(w)
  })
  it('no Instagram account anywhere is a gap, but not for catalog ads', async () => {
    settings.instagram_actor_id = null
    expect((await checkBuildSetup(adset)).map((g) => g.what)).toEqual(['No Instagram account found for the ads'])
    expect(await checkBuildSetup({ ...adset, version_kind: 'catalog' })).toEqual([])
  })
  it('a dead token is a gap; Meta being down is not', async () => {
    fail = () => ({ status: 400, error: { code: 190, message: 'Session has expired' } })
    expect((await checkBuildSetup(adset))[0].fix).toContain('access token')
    fail = () => ({ status: 400, error: { code: 80004, message: 'Too many calls from this ad-account' } })
    expect(await checkBuildSetup(adset)).toEqual([])
    fail = () => ({ status: 503, error: { code: 2, message: 'Service unavailable' } })
    expect(await checkBuildSetup(adset)).toEqual([])
  })
  it('gaps show on the approval post and go away once decided', () => {
    const blocks = approvalBlocks(adset, [{ what: 'No Meta pixel', fix: 'Add it.' }]) as { block_id?: string }[]
    expect(JSON.stringify(blocks)).toContain('Fix before approving')
    expect(JSON.stringify(approvalBlocks(adset))).not.toContain('Fix before approving')
    expect(JSON.stringify(decidedMessage({ text: 't', blocks }, 'ok'))).not.toContain('Fix before approving')
  })
})

describe('Try again', () => {
  it('builds what is missing', async () => {
    const r = await retryBuild(ID)
    expect(JSON.stringify(r)).toContain('Built in Meta')
    expect(adPosts()).toEqual(['T_AD_1', 'T_AD_2'])
    expect(adset.status).toBe('live')
  })
  it('reuses an ad set and ad already in Meta, even ones made by hand', async () => {
    metaAdsets = [{ id: 'S', name: 'T_SET', effective_status: 'ACTIVE', campaign_id: 'C' }]
    metaAds = [{ id: 'HAND', name: 'T_AD_1', effective_status: 'ACTIVE' }]
    const r = await retryBuild(ID)
    expect(r.ok).toBe(true)
    expect(posts.some((p) => p.path.endsWith('/adsets') || p.path.endsWith('/campaigns'))).toBe(false)
    expect(adPosts()).toEqual(['T_AD_2'])
    expect(savedAds.T_AD_1).toBe('HAND')
  })
  it("makes nothing when it can't see what is already there", async () => {
    metaAdsets = [{ id: 'S', name: 'T_SET', effective_status: 'ACTIVE', campaign_id: 'C' }]
    fail = (path) => (path === 'S/ads' ? { status: 400, error: { code: 100, message: 'no' } } : null)
    const r = await retryBuild(ID)
    expect(adPosts()).toEqual([])
    expect(JSON.stringify(r)).toContain('Try again')
    expect(adset.status).toBe('failed')
  })
  it('an ad paused over tracking goes live only once its tracking is right', async () => {
    metaAdsets = [{ id: 'S', name: 'T_SET', effective_status: 'ACTIVE', campaign_id: 'C' }]
    metaAds = [{ id: 'A1', name: 'T_AD_1', effective_status: 'PAUSED' }, { id: 'A2', name: 'T_AD_2', effective_status: 'PAUSED' }]
    lastError = 'T_AD_1: Built, but paused because tracking is wrong: x.'
    adTags = 'utm_source=wrong'
    expect(JSON.stringify(await retryBuild(ID))).toContain('tracking is wrong')
    expect(posts).toEqual([])
    adTags = STANDARD_URL_TAGS
    expect(JSON.stringify(await retryBuild(ID))).toContain('Built in Meta')
    expect(posts.map((p) => p.path)).toEqual(['A1'])
  })
  it('stops on a gap, a finished ad set and a build in progress', async () => {
    config = { access_token: 't', ad_account_id: '1' }
    expect(JSON.stringify(await retryBuild(ID))).toContain('Add the Pixel ID')
    expect(adset.status).toBe('failed')
    for (const [status, text] of [['live', 'already in Meta'], ['building', 'already building'], ['manual_done', 'by hand']]) {
      adset.status = status
      expect(JSON.stringify(await retryBuild(ID))).toContain(text)
    }
    expect(posts).toEqual([])
  })
})

describe('funding guard (2026-12-16)', () => {
  const refusal = {
    ok: false, reason: 'no_headroom', message: 'Not built: this ad set needs $12.00/day and only $0.00/day is free.', targetCpa: 30,
    headroom: { known: true, message: null, monthlyBudget: 3000, spentMtd: 1500, runRateDaily: 110, daysLeft: 15, projectedMonth: 3150, remaining: -150, headroomDaily: -10, pacing: 'over' },
    plan: {
      needed: { ads: 2, perDay: 18, days: 7, total: 126 }, steps: [{ kind: 'shift', id: '120001', name: 'Loser', amountDaily: 30, move: 'pause', fromDaily: 30, toDaily: 0, cpa: 60, loser: true }],
      coveredDaily: 18, gapDaily: 0, fullyFunded: true, fundedNow: false, canLaunch: false, options: ['raise_monthly_budget'], fewerAds: null, longerTestDays: null,
    },
  }

  it('never makes an unfunded ad set: no Meta ad set, and the funding card instead of the hand-upload post', async () => {
    fundingCheck.mockResolvedValue(refusal)
    const r = await retryBuild(ID)
    expect(fundingCheck).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c', ads: 2, targetCpa: 30, adsetDaily: 12 }))
    expect(posts.filter((p) => p.path === 'act_1/adsets' || p.path === 'act_1/ads')).toEqual([])
    expect(adset.status).toBe('failed')
    const body = JSON.stringify(r)
    expect(body).toContain("isn't funded")
    expect(body).toContain('Move $30.00/day from Loser (CPA $60.00 vs $30.00 target) and build')
    expect(body).toContain('Try again')
    expect(body).not.toContain('upload by hand')
  })

  it('Approve is refused when unfunded: not approved, and the card comes back with the Approve choices on its buttons', async () => {
    adset.status = 'pending_approval'
    fundingCheck.mockResolvedValue(refusal)
    const r = await applyDecision({ kind: 'approve', adsetId: ID, budgetMultiplier: 1.5, launchDate: null, landing: 'product', note: '' }, 'U1')
    expect(fundingCheck).toHaveBeenCalledWith(expect.objectContaining({ ads: 2, adsetDaily: 18 }))
    expect(r.ok).toBe(false)
    expect(adset.status).toBe('pending_approval')
    expect(q.mock.calls.some(([sql]) => String(sql).includes("SET status = 'approved'"))).toBe(false)
    const blocks = !r.ok && 'blocks' in r ? JSON.stringify(r.blocks) : ''
    expect(blocks).toContain('Move $30.00/day from Loser')
    expect(blocks).toContain('\\"m\\":1.5')
  })

  it('a funded build goes ahead as before', async () => {
    const r = await buildAdset(ID, { from: 'failed', announce: false })
    expect(r.status).toBe('live')
    expect(fundingCheck).toHaveBeenCalledTimes(1)
  })

  it('an ad set already in Meta (a retry) is not checked again: only new ad sets are guarded', async () => {
    const real = q.getMockImplementation()!
    q.mockImplementation(async (sql: string, p: unknown[] = []) =>
      sql.includes('SELECT meta_adset_id, meta_campaign_id') ? { rows: [{ meta_adset_id: 'as_1', meta_campaign_id: 'cp_1' }], rowCount: 1 } : real(sql, p)
    )
    fundingCheck.mockResolvedValue(refusal)
    await buildAdset(ID, { from: 'failed', announce: false })
    expect(fundingCheck).not.toHaveBeenCalled()
  })
})

describe('red post', () => {
  const same = { adsetId: ID, status: 'failed' as const, built: [], failed: [{ conceptId: 'T_AD_1', error: 'E' }, { conceptId: 'T_AD_2', error: 'E' }] }
  it('says one shared error once, and names ads when they differ', () => {
    expect(failureLines(same)).toBe('E')
    expect(failureLines({ ...same, failed: [same.failed[0], { conceptId: 'T_AD_2', error: 'F' }] })).toBe('`T_AD_1`: E\n`T_AD_2`: F')
  })
  it('has Try again above the upload details', () => {
    const b = failureBlocks(adset, same, STANDARD_URL_TAGS, 'TEST_COLD_X', { type: 'section' }) as { type: string; text?: { text: string } }[]
    const button = b.findIndex((x) => x.type === 'actions')
    expect(button).toBe(2)
    expect(b.findIndex((x) => x.text?.text.includes('upload by hand'))).toBeGreaterThan(button)
    expect(b.length).toBeLessThanOrEqual(50)
  })
  it('remembers which ads were paused over tracking', () => {
    expect(pausedForTracking('T_AD_1: Built, but paused because tracking is wrong: x', 'T_AD_1')).toBe(true)
    expect(pausedForTracking('T_AD_1: Built, but paused because tracking is wrong: x', 'T_AD_2')).toBe(false)
    expect(pausedForTracking(null, 'T_AD_1')).toBe(false)
  })
})
