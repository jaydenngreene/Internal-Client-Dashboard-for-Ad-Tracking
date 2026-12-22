import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

vi.mock('../../db', () => ({ db: { query: vi.fn() } }))

import { db } from '../../db'
import { STANDARD_URL_TAGS } from '../creativeTesting/metaBuilder'
import { adsetBlockId, buildVideoModal, currentChoice, MAX_VIDEOS, ModalData, ModalMeta, PAGE_SIZE, validateFirstPage, validateSubmission, vid, ViewState, VAD_OPEN, VIDEO_VIEW } from '../videoAds/modal'
import { clientForChannel, CLIENT_CHANNEL, kadoUserFor, NOT_GCG_CHANNEL } from '../videoAds/gate'
import { audienceText, clearVideoAdCache, launchVideoAd, onAppMention, submitVideoAd } from '../videoAds/flow'
import { videoAdsetParams, VideoContext, videoTiming } from '../videoAds/meta'
import { VideoAdRequest } from '../videoAds/modal'
import { ffmpeg } from '../videoAds/stripMetadata'
import sharp from 'sharp'
import { slackCommandRoutes } from '../../routes/slackCommands'
import { slackInteractionRoutes } from '../../routes/slackInteractions'

const CLIENT = '11111111-2222-4333-8444-555555555555'
const KADO_USER = '99999999-2222-4333-8444-555555555555'
const TEAM_CH = 'CTEAM'
const CLIENT_CH = 'CCLIENT'

// ---------- fakes ----------

interface Fake { role: string | null; email: string; guest: boolean; userExists: boolean }
let fake: Fake
const dbQuery = db.query as unknown as ReturnType<typeof vi.fn>

// The client's "Remove metadata" setting. Off for the older tests, whose files are placeholders.
let strip = false

function fakeDb() {
  dbQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT strip_ad_metadata')) return { rows: [{ strip_ad_metadata: strip }] }
    if (sql.includes("NULLIF(ci.config->>'slack_team_channel_id', '') IS NULL")) return { rows: [
      { client_id: 'NBB', name: 'Nothing But Buckets', slug: null },
      { client_id: 'DW', name: 'DW Appeal', slug: null },
      { client_id: 'BB', name: 'BlackB4U', slug: null },
    ] }
    if (sql.includes("platform = 'alerts'") && sql.includes('slack_team_channel_id')) {
      const ch = params[0]
      if (ch === TEAM_CH) return { rows: [{ client_id: CLIENT, name: 'oko', team: TEAM_CH, client: CLIENT_CH }] }
      if (ch === CLIENT_CH) return { rows: [{ client_id: CLIENT, name: 'oko', team: TEAM_CH, client: CLIENT_CH }] }
      return { rows: [] }
    }
    if (sql.includes('FROM users WHERE LOWER(email)')) return { rows: fake.userExists ? [{ id: KADO_USER }] : [] }
    if (sql.includes('owner_user_id = $2 AS is_owner')) return { rows: [{ is_owner: false, collab_role: fake.role, team_role: null }] }
    if (sql.includes("platform = 'facebook_ads'")) return { rows: [{ config: { access_token: 'tok', ad_account_id: '123' } }] }
    if (sql.includes('SELECT * FROM creative_settings')) return { rows: [{ pixel_id: 'PIX', page_id: 'PAGE', instagram_actor_id: 'IG', countries: ['US'], min_age: 18, brand_code: 'OKO' }] }
    if (sql.includes('SELECT niche, name FROM clients')) return { rows: [{ niche: 'ecommerce', name: 'oko' }] }
    if (sql.includes('INSERT INTO slack_video_ads')) return { rows: [{ id: 'row1' }] }
    return { rows: [] }
  })
}

type Call = { url: string; method: string; body: unknown }
let calls: Call[]
let exifJpg: Buffer = Buffer.alloc(0)
let metaFailOn: string | null

function slackJson(method: string, body: Record<string, unknown>, bigFile = false, channelParam = ''): Record<string, unknown> {
  if (method === 'users.info') return { ok: true, user: { is_restricted: fake.guest, profile: { email: fake.email } } }
  if (method === 'views.open') return { ok: true, view: { id: 'V1' } }
  if (method === 'chat.postMessage') return { ok: true, ts: '111.222' }
  if (method === 'conversations.info') return { ok: true, channel: { name: ({ CNBB: 'gcg-nbb', CDW: 'gcg-dw-appeal', CBB: 'gcg-blackb4u', CNBBCLIENT: 'client-nbb' } as Record<string, string>)[String((body as { channel?: string })?.channel ?? channelParam)] ?? 'general' } }
  if (method === 'files.info') return { ok: true, file: { url_private_download: 'https://files.slack.com/files-pri/T/F/video.mp4', size: bigFile ? 900 * 1024 * 1024 : 1000, name: 'clip.mp4' } }
  return { ok: true, body }
}

function fakeFetch() {
  let polls = 0
  let creatives = 0
  let ads = 0
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    let body: unknown = init?.body
    if (typeof body === 'string' && body.startsWith('{')) body = JSON.parse(body)
    else if (body instanceof URLSearchParams) body = Object.fromEntries(body)
    else if (body instanceof FormData) body = Object.fromEntries([...body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : 'FILE']))
    calls.push({ url, method, body })
    const json = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } })
    const slack = /^https:\/\/slack\.com\/api\/([a-zA-Z.]+)/.exec(url)
    if (slack) return json(slackJson(slack[1], body as Record<string, unknown>, url.includes('FBIG') || JSON.stringify(body ?? '').includes('FBIG'), new URL(url).searchParams.get('channel') ?? ''))
    if (url === 'https://cdn.test/exif.jpg') return new Response(new Uint8Array(exifJpg), { status: 200, headers: { 'content-type': 'image/jpeg' } })
    if (url.startsWith('https://cdn.test/') && /\.mp4$/.test(url)) return new Response(new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]), { status: 200, headers: { 'content-type': 'video/mp4' } })
    if (url.startsWith('https://cdn.test/') && /\.(jpe?g|png)$/.test(url)) return new Response(new Uint8Array([9, 9]), { status: 200, headers: { 'content-type': 'image/jpeg' } })
    if (url.startsWith('https://files.slack.com/')) return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'video/mp4' } })
    if (url.includes('graph')) {
      if (metaFailOn && url.includes(metaFailOn)) return json({ error: { message: 'Invalid parameter', error_user_msg: 'The budget is too low', code: 100 } }, 400)
      if (url.includes('/advideos')) return json({ id: 'VID1' })
      if (url.includes('/adimages')) return json({ images: { 'pic.jpg': { hash: 'HASH1' } } })
      if (url.includes('/VID1/thumbnails')) return json({ data: [{ uri: 'https://x/t1.jpg' }, { uri: 'https://x/t2.jpg', is_preferred: true }] })
      if (url.includes('/VID1?')) return json({ status: { video_status: polls++ ? 'ready' : 'processing' } })
      if (url.includes('/adcreatives')) return json({ id: `CR${++creatives}` })
      if (method === 'POST' && url.includes('/campaigns')) return json({ id: 'CAMP_NEW' })
      if (url.includes('/adsets')) return json({ id: 'AS_NEW' })
      if (url.includes('/ads')) return json({ id: `AD${++ads}` })
      if (url.includes('/campaigns')) return json({ data: [{ id: 'C1', name: 'Prospecting', effective_status: 'ACTIVE' }, { id: 'C2', name: 'CBO Scale', effective_status: 'ACTIVE', daily_budget: '10000' }] })
      if (url.includes('/customaudiences')) return json({ data: [{ id: 'A1', name: 'Website visitors 30d', subtype: 'WEBSITE' }, { id: 'A2', name: 'Purchasers 180d', subtype: 'WEBSITE' }] })
    }
    return json({})
  })
}

beforeEach(() => {
  strip = false
  vi.clearAllMocks()
  clearVideoAdCache()
  calls = []
  metaFailOn = null
  fake = { role: 'media_buyer', email: 'jayden@gcg.test', guest: false, userExists: true }
  process.env.KADO_SLACK_BOT_TOKEN = 'xoxb-test'
  process.env.KADO_SLACK_SIGNING_SECRET = 'secret'
  videoTiming.pollMs = 0
  fakeDb()
  vi.stubGlobal('fetch', fakeFetch())
})
afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.KADO_SLACK_BOT_TOKEN
  delete process.env.KADO_SLACK_SIGNING_SECRET
})

// ---------- modal ----------

const data: ModalData = {
  campaigns: [
    { id: 'C1', name: 'Prospecting', status: 'ACTIVE', cbo: false, dailyBudget: null },
    { id: 'C2', name: 'CBO Scale', status: 'ACTIVE', cbo: true, dailyBudget: 100 },
  ],
  adsets: [{ id: 'AS1', name: 'Broad US', status: 'ACTIVE' }],
  audiences: [
    { id: 'A1', name: 'Website visitors 30d', group: 'website' },
    { id: 'A2', name: 'Purchasers 180d', group: 'customers' },
  ],
  defaults: { adName: 'VID_OKO_2026_12_11', adsetName: 'VID_OKO_2026_12_11_Adset', landingUrl: 'https://oko.test/products/gummies', urlTags: STANDARD_URL_TAGS },
}
const meta = (m: Partial<ModalMeta> = {}): ModalMeta => ({ clientId: CLIENT, channelId: TEAM_CH, placement: 'existing_adset', campaignId: null, cbo: false, ...m })
type Block = { type: string; block_id?: string; element?: Record<string, any> }
const ids = (v: { blocks: unknown[] }) => (v.blocks as Block[]).map((b) => b.block_id).filter(Boolean)

describe('video ad form', () => {
  it('has the shared fields, prefilled, and defaults to paused', () => {
    const v = buildVideoModal(meta(), data)
    expect(v.callback_id).toBe(VIDEO_VIEW)
    expect(ids(v)).toEqual(expect.arrayContaining(['video_file', 'video_url', 'ad_name', 'primary_text', 'headline', 'description', 'cta', 'landing_url', 'url_tags', 'placement', 'campaign', 'status']))
    const blocks = v.blocks as Block[]
    const get = (id: string) => blocks.find((b) => b.block_id === id)!
    expect(get('video_file').element!.filetypes).toEqual(['mp4', 'mov'])
    expect(get('url_tags').element!.initial_value).toBe(STANDARD_URL_TAGS)
    expect(get('landing_url').element!.initial_value).toBe('https://oko.test/products/gummies')
    expect(get('ad_name').element!.initial_value).toBe('VID_OKO_2026_12_11')
    expect(get('status').element!.initial_option.value).toBe('PAUSED')
    expect(JSON.parse(v.private_metadata)).toMatchObject({ clientId: CLIENT, channelId: TEAM_CH })
  })

  it('existing ad set: asks for a campaign first, then lists its ad sets', () => {
    expect(ids(buildVideoModal(meta(), data)).some((id) => id!.startsWith('adset_'))).toBe(false)
    const v = buildVideoModal(meta({ campaignId: 'C1' }), data)
    expect(ids(v)).toContain(adsetBlockId('C1'))
    expect(ids(v)).not.toContain('daily_budget')
    expect(ids(v)).not.toContain('audience')
  })

  it('new ad set: budget, audiences, purchasers preselected for exclusion', () => {
    const v = buildVideoModal(meta({ placement: 'new_adset', campaignId: 'C1' }), data)
    expect(ids(v)).toEqual(expect.arrayContaining(['adset_name', 'daily_budget', 'audience', 'rt_audiences', 'exclude_audiences']))
    const ex = (v.blocks as Block[]).find((b) => b.block_id === 'exclude_audiences')!
    expect(ex.element!.initial_options.map((o: { value: string }) => o.value)).toEqual(['A2'])
  })

  it('new ad set in a CBO campaign: no budget field, says so', () => {
    const v = buildVideoModal(meta({ placement: 'new_adset', campaignId: 'C2', cbo: true }), data)
    expect(ids(v)).not.toContain('daily_budget')
    expect(JSON.stringify(v.blocks)).toContain('campaign budget (CBO)')
  })
})

// ---------- validation ----------

function state(fields: Record<string, unknown>): ViewState {
  const s: ViewState = {}
  for (const [k, v] of Object.entries(fields)) s[k] = { v: v as never }
  return s
}
const base = {
  video_url: { value: 'https://cdn.test/clip.mp4' },
  ad_name: { value: 'VID_OKO_1' },
  primary_text: { value: 'Creatine without the bloat.' },
  headline: { value: 'Try OKO' },
  cta: { selected_option: { value: 'SHOP_NOW' } },
  landing_url: { value: 'https://oko.test/products/gummies?utm_source=x' },
  url_tags: { value: STANDARD_URL_TAGS },
  status: { selected_option: { value: 'ACTIVE' } },
}

describe('validateSubmission', () => {
  it('flags every missing field', () => {
    const v = validateSubmission(state({ placement: { selected_option: { value: 'existing_adset' } } }), meta(), data)
    expect(v.ok).toBe(false)
    if (v.ok) return
    expect(Object.keys(v.errors)).toEqual(expect.arrayContaining(['video_file', 'ad_name', 'primary_text', 'headline', 'landing_url', 'campaign']))
  })

  it('rejects both a file and a link, non-video files, and broken URL tags', () => {
    const v = validateSubmission(
      state({ ...base, video_file: { files: [{ id: 'F1', name: 'a.mp4', filetype: 'mp4' }] }, url_tags: { value: 'utm_source=google' }, campaign: { selected_option: { value: 'C1' } }, [adsetBlockId('C1')]: { selected_option: { value: 'AS1' } } }),
      meta(), data
    )
    expect(v.ok).toBe(false)
    if (v.ok) return
    expect(v.errors.video_url).toMatch(/not both/)
    expect(v.errors.url_tags).toMatch(/utm_source must be facebook/)
    const gif = validateSubmission(state({ ...base, video_url: { value: '' }, video_file: { files: [{ id: 'F1', name: 'a.gif', filetype: 'gif' }] } }), meta(), data)
    expect(!gif.ok && gif.errors.video_file).toMatch(/MP4 or MOV/)
  })

  it('existing ad set: needs the ad set, then returns a clean request', () => {
    const noAdset = validateSubmission(state({ ...base, campaign: { selected_option: { value: 'C1' } }, [adsetBlockId('C1')]: { selected_option: null } }), meta(), data)
    expect(!noAdset.ok && noAdset.errors[adsetBlockId('C1')]).toBeTruthy()
    const v = validateSubmission(state({ ...base, campaign: { selected_option: { value: 'C1' } }, [adsetBlockId('C1')]: { selected_option: { value: 'AS1' } } }), meta(), data)
    expect(v.ok).toBe(true)
    if (!v.ok) return
    expect(v.req).toMatchObject({ campaignId: 'C1', campaignName: 'Prospecting', adsetId: 'AS1', adsetName: 'Broad US', status: 'ACTIVE' })
    expect(v.req.videos).toEqual([{ media: 'video', video: { kind: 'url', url: 'https://cdn.test/clip.mp4' }, adName: 'VID_OKO_1', primaryText: 'Creatine without the bloat.', headline: 'Try OKO', description: '', landingUrl: 'https://oko.test/products/gummies' }])
  })

  it('new ad set: budget unless CBO, and audiences that match the ticks', () => {
    const newBase = { ...base, placement: { selected_option: { value: 'new_adset' } }, adset_name: { value: 'VID_Adset' } }
    const noBudget = validateSubmission(state({ ...newBase, campaign: { selected_option: { value: 'C1' } }, audience: { selected_options: [{ value: 'cold' }] }, daily_budget: { value: '' } }), meta({ placement: 'new_adset' }), data)
    expect(!noBudget.ok && noBudget.errors.daily_budget).toMatch(/at least \$1/)

    const cbo = validateSubmission(state({ ...newBase, campaign: { selected_option: { value: 'C2' } }, audience: { selected_options: [{ value: 'cold' }] } }), meta({ placement: 'new_adset' }), data)
    expect(cbo.ok && cbo.req.cbo && cbo.req.dailyBudget === null).toBe(true)

    const rtMissing = validateSubmission(
      state({ ...newBase, campaign: { selected_option: { value: 'C1' } }, daily_budget: { value: '50' }, audience: { selected_options: [{ value: 'retargeting' }, { value: 'exclude_purchasers' }] }, rt_audiences: { selected_options: [] }, exclude_audiences: { selected_options: [{ value: 'A2' }] } }),
      meta({ placement: 'new_adset' }), data
    )
    expect(!rtMissing.ok && rtMissing.errors.rt_audiences).toMatch(/Use all retargeting audiences" or pick at least one/)

    const none = validateSubmission(state({ ...newBase, campaign: { selected_option: { value: 'C1' } }, daily_budget: { value: '50' }, audience: { selected_options: [] } }), meta({ placement: 'new_adset' }), data)
    expect(!none.ok && none.errors.audience).toMatch(/Cold, Retargeting/)

    const good = validateSubmission(
      state({ ...newBase, campaign: { selected_option: { value: 'C1' } }, daily_budget: { value: '$50' }, audience: { selected_options: [{ value: 'retargeting' }, { value: 'exclude_purchasers' }] }, rt_audiences: { selected_options: [{ value: 'A1' }] }, exclude_audiences: { selected_options: [{ value: 'A2' }] } }),
      meta({ placement: 'new_adset' }), data
    )
    expect(good.ok).toBe(true)
    if (!good.ok) return
    expect(good.req).toMatchObject({ dailyBudget: 50, cold: false, retargetIds: ['A1'], excludeIds: ['A2'], adsetName: 'VID_Adset' })
  })
})

describe('video ad audiences: all, or any number by hand', () => {
  const newBase = { ...base, placement: { selected_option: { value: 'new_adset' } }, adset_name: { value: 'VID_Adset' }, campaign: { selected_option: { value: 'C1' } }, daily_budget: { value: '50' } }
  const many = (n: number, group: 'website' | 'customers', prefix: string) =>
    Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, name: `${group === 'customers' ? 'Purchasers' : 'Visitors'} ${i}`, group }))
  const big: ModalData = { ...data, audiences: [...many(130, 'website', 'W'), ...many(3, 'customers', 'P')] }

  it('offers the "all" boxes, and says how many were left out of a group over 100', () => {
    const v = buildVideoModal(meta({ placement: 'new_adset', campaignId: 'C1' }), big)
    expect(ids(v)).toEqual(expect.arrayContaining(['rt_all', 'rt_audiences', 'ex_all', 'exclude_audiences']))
    const blocks = v.blocks as Block[]
    expect(JSON.stringify(blocks.find((b) => b.block_id === 'rt_all'))).toContain('Use all retargeting audiences (133)')
    expect(JSON.stringify(blocks.find((b) => b.block_id === 'ex_all'))).toContain('Exclude all purchaser audiences (3)')
    const picker = blocks.find((b) => b.block_id === 'rt_audiences')!
    const website = picker.element!.option_groups.find((g: { label: { text: string } }) => g.label.text === 'Website visitors')
    expect(website.options).toHaveLength(100)
    const text = JSON.stringify(blocks)
    expect(text).toContain('30 audiences are left out of these lists (Website visitors: 30 of 130)')
    expect(text).toContain('Use all\\" still uses every one')
    expect(text).not.toContain('—')
    // no warning when nothing is cut
    expect(JSON.stringify(buildVideoModal(meta({ placement: 'new_adset', campaignId: 'C1' }), data).blocks)).not.toContain('left out')
  })

  it('"Use all" retargets every audience, even ones not listed, minus the excluded', () => {
    const v = validateSubmission(
      state({ ...newBase, audience: { selected_options: [{ value: 'retargeting' }, { value: 'exclude_purchasers' }] }, rt_all: { selected_options: [{ value: 'all' }] }, rt_audiences: { selected_options: [] }, ex_all: { selected_options: [{ value: 'all' }] }, exclude_audiences: { selected_options: [] } }),
      meta({ placement: 'new_adset' }), big
    )
    expect(v.ok).toBe(true)
    if (!v.ok) return
    expect(v.req.retargetIds).toHaveLength(130)
    expect(v.req.retargetIds).toContain('W129')
    expect(v.req.excludeIds).toEqual(['P0', 'P1', 'P2'])
    expect(v.req).toMatchObject({ rtAll: true, exAll: true })
    expect(audienceText(v.req)).toBe('retargeting: all retargeting audiences (130); excluding all purchaser audiences (3)')
  })

  it('hand-picked works with any number; Retargeting needs "all" or at least one', () => {
    const picked = validateSubmission(
      state({ ...newBase, audience: { selected_options: [{ value: 'retargeting' }] }, rt_audiences: { selected_options: [{ value: 'W1' }, { value: 'W2' }, { value: 'W3' }] } }),
      meta({ placement: 'new_adset' }), big
    )
    expect(picked.ok && picked.req.retargetIds).toEqual(['W1', 'W2', 'W3'])
    expect(picked.ok && picked.req.rtAll).toBe(false)

    const neither = validateSubmission(state({ ...newBase, audience: { selected_options: [{ value: 'retargeting' }] }, rt_all: { selected_options: [] }, rt_audiences: { selected_options: [] } }), meta({ placement: 'new_adset' }), big)
    expect(!neither.ok && neither.errors.rt_audiences).toMatch(/Use all retargeting audiences/)

    const allNoTick = validateSubmission(state({ ...newBase, audience: { selected_options: [{ value: 'cold' }] }, rt_all: { selected_options: [{ value: 'all' }] } }), meta({ placement: 'new_adset' }), big)
    expect(!allNoTick.ok && allNoTick.errors.rt_all).toMatch(/Tick Retargeting/)

    const lost = validateSubmission(state({ ...newBase, audience: { selected_options: [{ value: 'retargeting' }] }, rt_all: { selected_options: [{ value: 'all' }] } }), meta({ placement: 'new_adset' }), { campaigns: data.campaigns })
    expect(!lost.ok && lost.errors.rt_all).toMatch(/lost the audience list/)
  })
})

// ---------- gating ----------

describe('channel and user gating', () => {
  it('only the internal #gcg- channel resolves to the client', async () => {
    expect(await clientForChannel(TEAM_CH)).toEqual({ ok: true, clientId: CLIENT, clientName: 'oko' })
    expect(await clientForChannel(CLIENT_CH)).toEqual({ ok: false, message: CLIENT_CHANNEL })
    expect(await clientForChannel('CRANDOM')).toEqual({ ok: false, message: NOT_GCG_CHANNEL })
    expect(await clientForChannel('CRANDOM', 'client-oko')).toEqual({ ok: false, message: CLIENT_CHANNEL })
  })

  it('webhook-connected clients: the #gcg- channel is matched by name (slug, name or initials)', async () => {
    expect(await clientForChannel('CX', 'gcg-nbb')).toEqual({ ok: true, clientId: 'NBB', clientName: 'Nothing But Buckets' })
    expect(await clientForChannel('CX', 'gcg-nothing-but-buckets')).toEqual({ ok: true, clientId: 'NBB', clientName: 'Nothing But Buckets' })
    expect(await clientForChannel('CX', 'gcg-dwappeal')).toMatchObject({ ok: true, clientId: 'DW' })
    expect(await clientForChannel('CX', 'gcg-dw')).toMatchObject({ ok: true, clientId: 'DW' })
    expect(await clientForChannel('CX', 'gcg-creative')).toEqual({ ok: false, message: NOT_GCG_CHANNEL })
    expect(await clientForChannel('CX', 'gcg-ba')).toEqual({ ok: false, message: NOT_GCG_CHANNEL })
    // no name given (an @mention): Kado looks the channel up
    expect(await clientForChannel('CDW')).toMatchObject({ ok: true, clientId: 'DW' })
    expect(await clientForChannel('CBB')).toMatchObject({ ok: true, clientId: 'BB' })
    expect(await clientForChannel('CNBBCLIENT')).toEqual({ ok: false, message: CLIENT_CHANNEL })
    expect(await clientForChannel('CRANDOM')).toEqual({ ok: false, message: NOT_GCG_CHANNEL })
    expect(await onAppMention({ user: 'U1', channel: 'CNBB', text: '<@UKADO> new ad' })).toBe('button')
  })

  it('refuses guests, unknown emails and people without edit access', async () => {
    expect(await kadoUserFor('U1', CLIENT)).toEqual({ ok: true, kadoUserId: KADO_USER })
    fake.guest = true
    expect((await kadoUserFor('U1', CLIENT)).ok).toBe(false)
    fake.guest = false
    fake.role = 'viewer'
    expect(await kadoUserFor('U1', CLIENT)).toMatchObject({ ok: false, message: expect.stringMatching(/edit access/) })
    fake.role = 'account_lead'
    expect(await kadoUserFor('U1', CLIENT)).toEqual({ ok: true, kadoUserId: KADO_USER })
    fake.role = 'media_buyer'
    fake.userExists = false
    expect(await kadoUserFor('U1', CLIENT)).toMatchObject({ ok: false, message: expect.stringMatching(/No Kado login/) })
  })

  it('@Kado new ad: button for the team, refusal in the client channel, quiet otherwise', async () => {
    expect(await onAppMention({ user: 'U1', channel: TEAM_CH, text: '<@UKADO> new ad' })).toBe('button')
    const eph = calls.find((c) => c.url.endsWith('chat.postEphemeral'))!
    expect(JSON.stringify(eph.body)).toContain(VAD_OPEN)
    expect(await onAppMention({ user: 'U1', channel: CLIENT_CH, text: '<@UKADO> new ad' })).toBe('refused')
    expect(await onAppMention({ user: 'U1', channel: TEAM_CH, text: '<@UKADO> how is spend today?' })).toBe('ignored')
  })
})

// ---------- Meta call sequence ----------

const ctx: VideoContext = { token: 't', account: 'act_123', pixelId: 'PIX', pageId: 'PAGE', instagramId: 'IG', countries: ['US'], minAge: 18, metaEvent: 'PURCHASE', brand: 'OKO' }

const item = (n = 1, over: Partial<VideoAdRequest['videos'][number]> = {}): VideoAdRequest['videos'][number] => ({
  media: 'video', video: { kind: 'url', url: `https://cdn.test/clip${n === 1 ? '' : n}.mp4` }, adName: n === 1 ? 'VID_OKO_1' : `VID_OKO_${n}`, primaryText: n === 1 ? 'Body' : `Body ${n}`,
  headline: n === 1 ? 'Head' : `Head ${n}`, description: 'Desc', landingUrl: n === 1 ? 'https://oko.test/p' : `https://oko.test/p${n}`, ...over,
})

function req(r: Partial<VideoAdRequest> = {}): VideoAdRequest {
  return {
    clientId: CLIENT, channelId: TEAM_CH, videos: [item()], stage: null,
    cta: 'SHOP_NOW', urlTags: STANDARD_URL_TAGS, placement: 'new_adset', campaignId: 'C1', campaignName: 'Prospecting', adsetId: null,
    adsetName: 'VID_Adset', adsetPaused: false, cbo: false, dailyBudget: 50, cold: true, retargetIds: ['A1'], excludeIds: ['A2'], rtAll: false, exAll: false, audienceNames: { A1: 'Visitors', A2: 'Purchasers' }, status: 'PAUSED', ...r,
  }
}
const graphCalls = () => calls.filter((c) => c.url.includes('graph')).map((c) => `${c.method} ${new URL(c.url).pathname.replace(/^\/v[\d.]+\//, '')}`)
const bodyOf = (path: string) => calls.find((c) => c.method === 'POST' && c.url.includes('graph') && new URL(c.url).pathname.endsWith(path))!.body as Record<string, string>

describe('launchVideoAd', () => {
  it('new ad set from a link: upload, wait, thumbnail, creative, ad set, ad, then confirms', async () => {
    expect(await launchVideoAd(req(), 'U1')).toBe('live')
    expect(graphCalls()).toEqual(['POST act_123/advideos', 'GET VID1', 'GET VID1', 'GET VID1/thumbnails', 'POST act_123/adcreatives', 'POST act_123/adsets', 'POST act_123/ads'])
    expect(graphCalls()).not.toContain('POST act_123/campaigns')
    expect(bodyOf('/advideos').file_url).toBe('https://cdn.test/clip.mp4')
    const spec = JSON.parse(bodyOf('/adcreatives').object_story_spec)
    expect(spec).toMatchObject({ page_id: 'PAGE', instagram_user_id: 'IG', video_data: { video_id: 'VID1', image_url: 'https://x/t2.jpg', message: 'Body', title: 'Head', link_description: 'Desc', call_to_action: { type: 'SHOP_NOW', value: { link: 'https://oko.test/p' } } } })
    expect(bodyOf('/adcreatives').url_tags).toBe(STANDARD_URL_TAGS)
    const adset = bodyOf('/adsets')
    expect(adset).toMatchObject({ campaign_id: 'C1', daily_budget: '5000', optimization_goal: 'OFFSITE_CONVERSIONS', billing_event: 'IMPRESSIONS', status: 'PAUSED' })
    expect(JSON.parse(adset.promoted_object)).toEqual({ pixel_id: 'PIX', custom_event_type: 'PURCHASE' })
    expect(JSON.parse(adset.targeting)).toMatchObject({ custom_audiences: [{ id: 'A1' }], excluded_custom_audiences: [{ id: 'A2' }], targeting_automation: { advantage_audience: 1 } })
    expect(bodyOf('/ads')).toMatchObject({ name: 'VID_OKO_1', adset_id: 'AS_NEW', status: 'PAUSED' })
    expect(JSON.parse(bodyOf('/ads').creative)).toEqual({ creative_id: 'CR1' })
    const done = calls.find((c) => c.url.endsWith('chat.update'))!.body as { text: string; attachments: { blocks: { text: { text: string } }[] }[] }
    const detail = done.attachments[0].blocks[0].text.text
    expect(done.text).toContain('Video ad made in Meta')
    expect(detail).toContain('$50.00/day')
    expect(detail).toContain('Paused')
    expect(detail).toContain('selected_ad_ids=AD1')
    expect(dbQuery.mock.calls.some(([sql]) => String(sql).includes("status = 'live'"))).toBe(true)
  })

  it('existing ad set from a Slack upload: downloads with the bot token, multipart upload, no ad set made', async () => {
    expect(await launchVideoAd(req({ placement: 'existing_adset', adsetId: 'AS1', videos: [item(1, { video: { kind: 'slack', fileId: 'F1', filename: 'clip.mp4' } })], status: 'ACTIVE' }), 'U1')).toBe('live')
    const dl = calls.find((c) => c.url.startsWith('https://files.slack.com/'))
    expect(dl).toBeTruthy()
    const upload = calls.find((c) => c.url.startsWith('https://graph-video.facebook.com/'))!
    expect(upload.body).toMatchObject({ source: 'FILE', name: 'VID_OKO_1' })
    expect(graphCalls()).not.toContain('POST act_123/adsets')
    expect(bodyOf('/ads')).toMatchObject({ adset_id: 'AS1', status: 'ACTIVE' })
  })

  it('a Meta error is posted readable, with what to fix, and recorded', async () => {
    metaFailOn = '/adsets'
    expect(await launchVideoAd(req(), 'U1')).toBe('failed')
    const done = calls.find((c) => c.url.endsWith('chat.update'))!.body as { text: string; attachments: { blocks: { text: { text: string } }[] }[] }
    const detail = done.attachments[0].blocks[0].text.text
    expect(done.text).toContain("Couldn't make the video ad")
    expect(detail).toContain('The budget is too low')
    expect(detail).toContain('Change the daily budget')
    expect(detail).toContain('creative CR1')
    expect(graphCalls()).not.toContain('POST act_123/ads')
    expect(dbQuery.mock.calls.some(([sql]) => String(sql).includes("status = 'failed'"))).toBe(true)
  })

  it('refuses at launch if the person lost access', async () => {
    fake.role = 'viewer'
    expect(await launchVideoAd(req(), 'U1')).toBe('refused')
    expect(graphCalls()).toEqual([])
  })

  it('CBO ad sets carry no budget or bid strategy; retargeting only turns Advantage+ audience off', () => {
    const p = videoAdsetParams(ctx, { name: 'n', campaignId: 'C2', cbo: true, dailyBudget: null, cold: false, retargetIds: ['A1'], excludeIds: [], status: 'ACTIVE' })
    expect(p.daily_budget).toBeUndefined()
    expect(p.bid_strategy).toBeUndefined()
    expect((p.targeting as { targeting_automation: { advantage_audience: number } }).targeting_automation.advantage_audience).toBe(0)
  })
})

// ---------- routes ----------

function signed(body: string, contentType = 'application/x-www-form-urlencoded') {
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = `v0=${crypto.createHmac('sha256', 'secret').update(`v0:${ts}:${body}`).digest('hex')}`
  return { 'content-type': contentType, 'x-slack-request-timestamp': ts, 'x-slack-signature': sig }
}
const flush = () => new Promise((r) => setTimeout(r, 20))

describe('POST /slack/commands', () => {
  async function command(fields: Record<string, string>, badSig = false) {
    const app = Fastify()
    await app.register(slackCommandRoutes)
    const body = new URLSearchParams({ command: '/kado-ad', user_id: 'U1', trigger_id: 'TRIG', ...fields }).toString()
    const headers = signed(body)
    return app.inject({ method: 'POST', url: '/slack/commands', payload: body, headers: badSig ? { ...headers, 'x-slack-signature': 'v0=bad' } : headers })
  }

  it('rejects a bad signature', async () => {
    expect((await command({ channel_id: TEAM_CH }, true)).statusCode).toBe(401)
  })

  it('refuses in the client channel, only to the person', async () => {
    const res = await command({ channel_id: CLIENT_CH, channel_name: 'client-oko' })
    expect(res.json()).toEqual({ response_type: 'ephemeral', text: CLIENT_CHANNEL })
    await flush()
    expect(calls.some((c) => c.url.endsWith('views.open'))).toBe(false)
  })

  it('opens the form in the team channel (loading first, then the form)', async () => {
    const res = await command({ channel_id: TEAM_CH, channel_name: 'gcg-oko' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('')
    await flush()
    const open = calls.find((c) => c.url.endsWith('views.open'))!
    expect((open.body as { trigger_id: string }).trigger_id).toBe('TRIG')
    const update = calls.filter((c) => c.url.endsWith('views.update')).pop()!
    expect(JSON.stringify(update.body)).toContain('Prospecting')
  })

  it('a media buyer (not an admin or the owner) gets the full form', async () => {
    fake.role = 'media_buyer'
    const res = await command({ channel_id: TEAM_CH, channel_name: 'gcg-oko' })
    expect(res.statusCode).toBe(200)
    await flush()
    const update = calls.filter((c) => c.url.endsWith('views.update')).pop()!
    expect(JSON.stringify(update.body)).toContain('Prospecting')
    expect(JSON.stringify(update.body)).not.toMatch(/edit access/)
  })

  it('a creative strategist or viewer is told they need edit access', async () => {
    for (const role of ['creative_strategist', 'viewer']) {
      calls = []
      fake.role = role
      await command({ channel_id: TEAM_CH, channel_name: 'gcg-oko' })
      await flush()
      const update = calls.filter((c) => c.url.endsWith('views.update')).pop()!
      expect(JSON.stringify(update.body)).toMatch(/edit access/)
      expect(calls.some((c) => c.url.includes('/campaigns'))).toBe(false)
    }
  })

  it('a guest gets a refusal in the form instead', async () => {
    fake.guest = true
    await command({ channel_id: TEAM_CH, channel_name: 'gcg-oko' })
    await flush()
    const update = calls.filter((c) => c.url.endsWith('views.update')).pop()!
    expect(JSON.stringify(update.body)).toContain('Guests')
    expect(calls.some((c) => c.url.includes('/campaigns'))).toBe(false)
  })
})

describe('video ad form submit via /slack/interactions', () => {
  it('returns Slack field errors for a half-filled form', async () => {
    const app = Fastify()
    await app.register(slackInteractionRoutes)
    const payload = {
      type: 'view_submission',
      user: { id: 'U1' },
      view: { callback_id: VIDEO_VIEW, private_metadata: JSON.stringify(meta()), state: { values: state({ ad_name: { value: 'X' } }) } },
    }
    const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`
    const res = await app.inject({ method: 'POST', url: '/slack/interactions', payload: body, headers: signed(body) })
    expect(res.json().response_action).toBe('errors')
    expect(Object.keys(res.json().errors)).toEqual(expect.arrayContaining(['video_file', 'primary_text', 'headline']))
  })
})


// ---------- several videos and new campaigns (2026-12-16) ----------

describe('several videos in one form', () => {
  it('asks how many, and gives each video its own copy and landing page', () => {
    const v = buildVideoModal(meta({ count: 3 }), data)
    const all = ids(v)
    for (const b of ['video_file', 'video_url', 'ad_name', 'primary_text', 'headline', 'description', 'landing_url']) {
      expect(all).toEqual(expect.arrayContaining([b, `${b}_2`, `${b}_3`]))
    }
    expect(all).toContain('video_count')
    expect(all.filter((id) => id === 'cta')).toHaveLength(1)
    const blocks = v.blocks as Block[]
    expect(blocks.find((b) => b.block_id === 'ad_name_3')!.element!.initial_value).toBe('VID_OKO_2026_12_11_3')
    expect(blocks.find((b) => b.block_id === 'landing_url_2')!.element!.initial_value).toBe('https://oko.test/products/gummies')
    expect(JSON.stringify(blocks)).toContain('Video 2 of 3')
    expect((v as { submit: { text: string } }).submit.text).toBe('Make the 3 ads')
  })

  it('caps at 12, over two pages, each under Slack\'s 100 blocks with everything showing', () => {
    expect(MAX_VIDEOS).toBe(12)
    const many = Array.from({ length: 150 }, (_, i) => ({ id: `W${i}`, name: `Visitors ${i}`, group: 'website' as const }))
    const d = { ...data, audiences: [...many, { id: 'P1', name: 'Purchasers', group: 'customers' as const }] }
    const p1 = buildVideoModal(meta({ count: 99, placement: 'new_campaign' }), d)
    expect(ids(p1)).toEqual(expect.arrayContaining(['media', 'video_count', 'video_file', `video_file_${PAGE_SIZE}`]))
    expect(ids(p1)).not.toContain(`video_file_${PAGE_SIZE + 1}`)
    expect(ids(p1)).not.toContain('placement')
    expect((p1 as { submit: { text: string } }).submit.text).toBe('Next')
    expect(p1.blocks.length).toBeLessThanOrEqual(100)
    const p2 = buildVideoModal(meta({ count: 99, placement: 'new_campaign', page: 2, stash: 'S1' }), d)
    expect(ids(p2)).toEqual(expect.arrayContaining([`video_file_${PAGE_SIZE + 1}`, `video_file_${MAX_VIDEOS}`, 'placement', 'status', 'daily_budget']))
    expect(ids(p2)).not.toContain(`video_file_${MAX_VIDEOS + 1}`)
    expect(ids(p2)).not.toContain(`video_file_${PAGE_SIZE}`)
    expect(ids(p2)).not.toContain('video_count')
    expect((p2 as { submit: { text: string } }).submit.text).toBe('Make the 12 ads')
    expect(JSON.parse((p2 as { private_metadata: string }).private_metadata)).toMatchObject({ page: 2, stash: 'S1', count: 12 })
    expect(p2.blocks.length).toBeLessThanOrEqual(100)
    // Six or fewer stay on one page, as before.
    const six = buildVideoModal(meta({ count: 6, placement: 'new_campaign' }), d)
    expect(ids(six)).toEqual(expect.arrayContaining(['video_file_6', 'placement']))
    expect(six.blocks.length).toBeLessThanOrEqual(100)
  })

  it('reads each video with its own copy; flags the exact field on the video that is missing it', () => {
    const two = {
      ...base, video_count: { selected_option: { value: '2' } }, campaign: { selected_option: { value: 'C1' } }, [adsetBlockId('C1')]: { selected_option: { value: 'AS1' } },
      video_url_2: { value: 'https://cdn.test/clip2.mp4' }, ad_name_2: { value: 'VID_OKO_2' }, primary_text_2: { value: 'Second body' }, headline_2: { value: '' }, landing_url_2: { value: 'https://oko.test/collections/all' },
    }
    const missing = validateSubmission(state(two), meta(), data)
    expect(missing.ok).toBe(false)
    if (missing.ok) return
    expect(Object.keys(missing.errors)).toEqual(['headline_2'])

    const good = validateSubmission(state({ ...two, headline_2: { value: 'Second head' }, description_2: { value: 'D2' } }), meta(), data)
    expect(good.ok).toBe(true)
    if (!good.ok) return
    expect(good.req.videos.map((x) => [x.adName, x.primaryText, x.headline, x.landingUrl])).toEqual([
      ['VID_OKO_1', 'Creatine without the bloat.', 'Try OKO', 'https://oko.test/products/gummies'],
      ['VID_OKO_2', 'Second body', 'Second head', 'https://oko.test/collections/all'],
    ])
    expect(good.req.videos[1].description).toBe('D2')
  })

  it('each ad needs its own name', () => {
    const v = validateSubmission(
      state({ ...base, video_count: { selected_option: { value: '2' } }, campaign: { selected_option: { value: 'C1' } }, [adsetBlockId('C1')]: { selected_option: { value: 'AS1' } },
        video_url_2: { value: 'https://cdn.test/b.mp4' }, ad_name_2: { value: 'vid_oko_1' }, primary_text_2: { value: 'x' }, headline_2: { value: 'y' }, landing_url_2: { value: 'https://oko.test/p' } }),
      meta(), data
    )
    expect(!v.ok && v.errors.ad_name_2).toMatch(/own name/)
  })

  it('the form remembers how many videos and the funnel stage when it rebuilds', () => {
    expect(currentChoice(state({ video_count: { selected_option: { value: '4' } }, placement: { selected_option: { value: 'new_campaign' } }, funnel: { selected_option: { value: 'BOF' } } }), meta())).toEqual({
      placement: 'new_campaign', campaignId: null, count: 4, stage: 'BOF', media: 'video',
    })
    expect(currentChoice(state({}), meta({ count: 2, stage: 'MOF' }))).toMatchObject({ count: 2, stage: 'MOF' })
    expect(vid('headline', 0)).toBe('headline')
    expect(vid('headline', 2)).toBe('headline_3')
  })
})

describe('new campaign from the form', () => {
  it('TOF: funnel stage, campaign and ad set names, budget, Cold ticked; no campaign picker', () => {
    const v = buildVideoModal(meta({ placement: 'new_campaign' }), data)
    const all = ids(v)
    expect(all).toEqual(expect.arrayContaining(['funnel', 'campaign_name_TOF', 'adset_name_TOF', 'daily_budget', 'audience_TOF']))
    expect(all).not.toContain('campaign')
    const blocks = v.blocks as Block[]
    expect(blocks.find((b) => b.block_id === 'campaign_name_TOF')!.element!.initial_value).toBe('OKO_TOF_VID_2026_12_11')
    expect(blocks.find((b) => b.block_id === 'audience_TOF')!.element!.initial_options.map((o: { value: string }) => o.value)).toEqual(['cold'])
    expect(JSON.parse(v.private_metadata)).toMatchObject({ placement: 'new_campaign', stage: 'TOF' })
  })

  it('MOF and BOF start on retargeting, with new names', () => {
    const mof = buildVideoModal(meta({ placement: 'new_campaign', stage: 'MOF' }), data).blocks as Block[]
    expect(mof.find((b) => b.block_id === 'audience_MOF')!.element!.initial_options.map((o: { value: string }) => o.value)).toEqual(['retargeting', 'exclude_purchasers'])
    const bof = buildVideoModal(meta({ placement: 'new_campaign', stage: 'BOF' }), data).blocks as Block[]
    expect(bof.find((b) => b.block_id === 'campaign_name_BOF')!.element!.initial_value).toBe('OKO_BOF_VID_2026_12_11')
  })

  it('a new campaign needs a name and budget, and returns no campaign id (Kado makes it)', () => {
    const nc = { ...base, placement: { selected_option: { value: 'new_campaign' } }, funnel: { selected_option: { value: 'TOF' } }, audience_TOF: { selected_options: [{ value: 'cold' }] } }
    const bad = validateSubmission(state({ ...nc, campaign_name_TOF: { value: '' }, adset_name_TOF: { value: 'A' }, daily_budget: { value: '' } }), meta({ placement: 'new_campaign' }), data)
    expect(!bad.ok && Object.keys(bad.errors)).toEqual(expect.arrayContaining(['campaign_name_TOF', 'daily_budget']))
    const good = validateSubmission(state({ ...nc, campaign_name_TOF: { value: 'DW_TOF_VID_2026_12_17' }, adset_name_TOF: { value: 'DW_TOF_VID_2026_12_17_Adset' }, daily_budget: { value: '30' } }), meta({ placement: 'new_campaign' }), data)
    expect(good.ok).toBe(true)
    if (!good.ok) return
    expect(good.req).toMatchObject({ placement: 'new_campaign', campaignId: null, campaignName: 'DW_TOF_VID_2026_12_17', stage: 'TOF', adsetName: 'DW_TOF_VID_2026_12_17_Adset', dailyBudget: 30, cbo: false, cold: true })
  })
})

describe('launching several videos', () => {
  const nc = (r: Partial<VideoAdRequest> = {}) => req({ placement: 'new_campaign', campaignId: null, campaignName: 'OKO_TOF_VID_2026_12_17', stage: 'TOF', adsetName: 'OKO_TOF_VID_2026_12_17_Adset', retargetIds: [], excludeIds: [], videos: [item(1), item(2)], ...r })

  it('uploads every video first, then the campaign, the ad set, and one ad per video with its own copy and link', async () => {
    expect(await launchVideoAd(nc(), 'U1')).toBe('live')
    const posts = graphCalls().filter((c) => c.startsWith('POST'))
    expect(posts).toEqual(['POST act_123/advideos', 'POST act_123/adcreatives', 'POST act_123/advideos', 'POST act_123/adcreatives', 'POST act_123/campaigns', 'POST act_123/adsets', 'POST act_123/ads', 'POST act_123/ads'])
    const camp = bodyOf('/campaigns')
    expect(camp).toMatchObject({ name: 'OKO_TOF_VID_2026_12_17', objective: 'OUTCOME_SALES', buying_type: 'AUCTION' })
    expect(bodyOf('/adsets')).toMatchObject({ campaign_id: 'CAMP_NEW', name: 'OKO_TOF_VID_2026_12_17_Adset', daily_budget: '5000' })
    const creatives = calls.filter((c) => c.method === 'POST' && c.url.includes('/adcreatives')).map((c) => JSON.parse((c.body as Record<string, string>).object_story_spec).video_data)
    expect(creatives.map((v) => [v.message, v.title, v.call_to_action.value.link])).toEqual([['Body', 'Head', 'https://oko.test/p'], ['Body 2', 'Head 2', 'https://oko.test/p2']])
    const ads = calls.filter((c) => c.method === 'POST' && /\/ads$/.test(new URL(c.url).pathname)).map((c) => c.body as Record<string, string>)
    expect(ads.map((a) => [a.name, JSON.parse(a.creative).creative_id, a.adset_id])).toEqual([['VID_OKO_1', 'CR1', 'AS_NEW'], ['VID_OKO_2', 'CR2', 'AS_NEW']])
    const done = calls.find((c) => c.url.endsWith('chat.update'))!.body as { text: string; attachments: { blocks: { text: { text: string } }[] }[] }
    expect(done.text).toContain('2 video ads made in Meta')
    const detail = done.attachments[0].blocks[0].text.text
    expect(detail).toContain('new campaign OKO_TOF_VID_2026_12_17 (TOF)')
    expect(detail).toContain('https://oko.test/p2')
    expect(detail).toContain('selected_ad_ids=AD2')
    const inserts = dbQuery.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO slack_video_ads'))
    expect(inserts).toHaveLength(2)
    expect(inserts[0][1][5]).toBe('new_campaign')
    expect(inserts[0][1][14]).toBe('TOF')
  })

  it('one video fails: the others still go live, and it says which failed and why', async () => {
    expect(await launchVideoAd(nc({ videos: [item(1), item(2, { video: { kind: 'slack', fileId: 'FBIG', filename: 'big.mp4' } })] }), 'U1')).toBe('partial')
    expect(graphCalls().filter((c) => c === 'POST act_123/ads')).toHaveLength(1)
    const done = calls.find((c) => c.url.endsWith('chat.update'))!.body as { text: string; attachments: { blocks: { text: { text: string } }[] }[] }
    expect(done.text).toContain('1 of 2 video ads made')
    expect(done.attachments[0].blocks[0].text.text).toMatch(/VID_OKO_2.*over 500MB/)
    expect(dbQuery.mock.calls.some(([sql]) => String(sql).includes("status = 'failed'"))).toBe(true)
  })

  it('every video fails: no campaign or ad set is made', async () => {
    expect(await launchVideoAd(nc({ videos: [item(1, { video: { kind: 'slack', fileId: 'FBIG', filename: 'a.mp4' } }), item(2, { video: { kind: 'slack', fileId: 'FBIG', filename: 'b.mp4' } })] }), 'U1')).toBe('failed')
    expect(graphCalls()).not.toContain('POST act_123/campaigns')
    expect(graphCalls()).not.toContain('POST act_123/adsets')
    const done = calls.find((c) => c.url.endsWith('chat.update'))!.body as { text: string }
    expect(done.text).toContain("Couldn't make the 2 video ads")
  })
})


// ---------- 12 ads, images, and both (2026-12-21) ----------

describe('images and both in the form', () => {
  it('Images: the file field takes JPG and PNG, and names start IMG_', () => {
    const v = buildVideoModal(meta({ media: 'image', count: 2 }), data)
    const file = (v.blocks as Block[]).find((b) => b.block_id === 'video_file')! as unknown as { label: { text: string }; element: { filetypes: string[] } }
    expect(file.label.text).toBe('Image file (JPG or PNG)')
    expect(file.element.filetypes).toEqual(['jpg', 'jpeg', 'png'])
    expect((v.blocks as Block[]).find((b) => b.block_id === 'ad_name_2')!.element!.initial_value).toBe('IMG_OKO_2026_12_11_2')
    expect(JSON.stringify(v.blocks)).toContain('Image 2 of 2')
    expect(JSON.stringify(v)).toContain('New image ads')
  })

  it('Both: takes any of the four types, and works out each ad\'s kind from the file or link', () => {
    const v = buildVideoModal(meta({ media: 'both' }), data)
    expect(((v.blocks as Block[]).find((b) => b.block_id === 'video_file') as unknown as { element: { filetypes: string[] } }).element.filetypes).toEqual(['mp4', 'mov', 'jpg', 'jpeg', 'png'])
    const ok = validateSubmission(state({
      ...base, media: { selected_option: { value: 'both' } }, video_count: { selected_option: { value: '2' } }, campaign: { selected_option: { value: 'C1' } }, [adsetBlockId('C1')]: { selected_option: { value: 'AS1' } },
      video_url: { value: null }, video_file: { files: [{ id: 'F1', name: 'a.png', filetype: 'png' }] },
      video_url_2: { value: 'https://cdn.test/clip.mov?x=1' }, ad_name_2: { value: 'AD_2' }, primary_text_2: { value: 'b' }, headline_2: { value: 'h' }, landing_url_2: { value: 'https://oko.test/p' },
    }), meta(), data)
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.req.videos.map((x) => x.media)).toEqual(['image', 'video'])
    const unknown = validateSubmission(state({ ...base, media: { selected_option: { value: 'both' } }, video_url: { value: 'https://cdn.test/view?id=3' } }), meta(), data)
    expect(!unknown.ok && unknown.errors.video_url).toMatch(/video or an image/)
  })

  it('Images refuses a video file, and Videos refuses an image', () => {
    const img = validateSubmission(state({ ...base, media: { selected_option: { value: 'image' } }, video_url: { value: null }, video_file: { files: [{ id: 'F1', name: 'a.mp4', filetype: 'mp4' }] } }), meta(), data)
    expect(!img.ok && img.errors.video_file).toMatch(/JPG or PNG/)
    const vidOnly = validateSubmission(state({ ...base, video_url: { value: null }, video_file: { files: [{ id: 'F1', name: 'a.jpg', filetype: 'jpg' }] } }), meta(), data)
    expect(!vidOnly.ok && vidOnly.errors.video_file).toMatch(/MP4 or MOV/)
  })
})

describe('12 ads over two pages', () => {
  const ad = (i: number) => ({
    [vid('video_url', i)]: { value: `https://cdn.test/c${i}.mp4` }, [vid('ad_name', i)]: { value: `VID_OKO_${i + 1}` },
    [vid('primary_text', i)]: { value: `Body ${i + 1}` }, [vid('headline', i)]: { value: `Head ${i + 1}` }, [vid('landing_url', i)]: { value: `https://oko.test/p${i + 1}` },
  })
  const range = (a: number, b: number) => Object.assign({}, ...Array.from({ length: b - a }, (_, k) => ad(a + k)))

  it('page 1 checks only ads 1 to 6, and points at the field that is wrong', () => {
    const bad = validateFirstPage(state({ video_count: { selected_option: { value: '12' } }, ...range(0, 6), headline_4: { value: '' } }), meta())
    expect(!bad.ok && Object.keys(bad.errors)).toEqual(['headline_4'])
    const good = validateFirstPage(state({ video_count: { selected_option: { value: '12' } }, ...range(0, 6) }), meta())
    expect(good.ok && good.items.length).toBe(6)
  })

  it('Next opens page 2; the last page returns all 12 ads in order, and closes both pages', async () => {
    // Load the account so page 2 can be built at once.
    const { openVideoAdForm } = await import('../videoAds/flow')
    await openVideoAdForm({ triggerId: 'T', channelId: TEAM_CH, channelName: 'gcg-oko', slackUserId: 'U1' })
    const m1 = meta({ count: 12 })
    const next = submitVideoAd({ private_metadata: JSON.stringify(m1), state: { values: state({ video_count: { selected_option: { value: '12' } }, ...range(0, 6) }) } }, 'U1')
    expect('push' in next).toBe(true)
    if (!('push' in next)) return
    const m2 = JSON.parse(String(next.push.private_metadata))
    expect(m2).toMatchObject({ page: 2, count: 12 })
    expect(ids(next.push as { blocks: unknown[] })).toContain('video_file_7')

    const dup = submitVideoAd({ private_metadata: JSON.stringify(m2), state: { values: state({ ...base, ...range(6, 12), ad_name_8: { value: 'vid_oko_2' }, campaign: { selected_option: { value: 'C1' } }, [adsetBlockId('C1')]: { selected_option: { value: 'AS1' } } }) } }, 'U1')
    expect('errors' in dup && dup.errors.ad_name_8).toMatch(/own name/)

    const launch = vi.spyOn(globalThis, 'setImmediate').mockImplementation((() => 0) as never)
    const last = submitVideoAd({ private_metadata: JSON.stringify(m2), state: { values: state({ ...base, ...range(6, 12), campaign: { selected_option: { value: 'C1' } }, [adsetBlockId('C1')]: { selected_option: { value: 'AS1' } } }) } }, 'U1')
    launch.mockRestore()
    expect(last).toEqual({ done: true })

    // Kado restarted between pages: say so on page 2.
    const lost = submitVideoAd({ private_metadata: JSON.stringify({ ...m2, stash: 'gone' }), state: { values: state(range(6, 12)) } }, 'U1')
    expect('errors' in lost && lost.errors.ad_name_7).toMatch(/back arrow/)
  })
})

describe('launching image ads', () => {
  it('uploads the image, makes a link ad with the copy and button, and says image ad', async () => {
    const pic = item(1, { media: 'image', video: { kind: 'url', url: 'https://cdn.test/pic.jpg' }, adName: 'IMG_OKO_1' })
    expect(await launchVideoAd(req({ videos: [pic] }), 'U1')).toBe('live')
    const posts = graphCalls().filter((c) => c.startsWith('POST'))
    expect(posts.slice(0, 2)).toEqual(['POST act_123/adimages', 'POST act_123/adcreatives'])
    expect(posts[posts.length - 1]).toBe('POST act_123/ads')
    const spec = JSON.parse((calls.find((c) => c.method === 'POST' && c.url.includes('/adcreatives'))!.body as Record<string, string>).object_story_spec)
    expect(spec.link_data).toMatchObject({ image_hash: 'HASH1', message: 'Body', name: 'Head', description: 'Desc', link: 'https://oko.test/p', call_to_action: { type: 'SHOP_NOW', value: { link: 'https://oko.test/p' } } })
    expect(spec.video_data).toBeUndefined()
    const done = calls.find((c) => c.url.endsWith('chat.update'))!.body as { text: string }
    expect(done.text).toContain('Image ad made in Meta')
    expect(graphCalls().some((c) => c.includes('advideos'))).toBe(false)
  })

  it('a video and an image in one form: both made, called ads', async () => {
    const pic = item(2, { media: 'image', video: { kind: 'url', url: 'https://cdn.test/pic.png' } })
    expect(await launchVideoAd(req({ videos: [item(1), pic] }), 'U1')).toBe('live')
    const done = calls.find((c) => c.url.endsWith('chat.update'))!.body as { text: string }
    expect(done.text).toContain('2 ads made in Meta')
    expect(graphCalls().filter((c) => c === 'POST act_123/ads')).toHaveLength(2)
  })
})


// ---------- removing metadata from Slack files and links (2026-12-21) ----------

describe('/kado-ad removes metadata when the client setting is on', () => {
  beforeEach(async () => {
    strip = true
    exifJpg = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#f00' } }).jpeg().withExif({ IFD0: { Model: 'iPhone 15 Pro', Artist: 'Jane Doe' } }).toBuffer()
  })

  it('an image from a link is uploaded to Meta without its EXIF', async () => {
    const pic = item(1, { media: 'image', video: { kind: 'url', url: 'https://cdn.test/exif.jpg' } })
    expect(await launchVideoAd(req({ videos: [pic] }), 'U1')).toBe('live')
    const sent = Buffer.from(String((calls.find((c) => c.url.includes('/adimages'))!.body as Record<string, string>).bytes), 'base64')
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.includes(Buffer.from('iPhone 15 Pro'))).toBe(false)
    expect(sent.includes(Buffer.from('Jane Doe'))).toBe(false)
  })

  it('videos (a Slack upload and a link) go through ffmpeg and Kado sends the clean file, not the link', async () => {
    const runs: string[][] = []
    const real = ffmpeg.run
    ffmpeg.run = async (args) => {
      runs.push(args)
      const { writeFile } = await import('node:fs/promises')
      await writeFile(args[args.length - 1], Buffer.from('CLEANVIDEO'))
    }
    try {
      const slackVid = item(2, { video: { kind: 'slack', fileId: 'F1', filename: 'clip.mov' } })
      expect(await launchVideoAd(req({ videos: [item(1), slackVid] }), 'U1')).toBe('live')
      expect(runs).toHaveLength(2)
      expect(runs[1]).toEqual(expect.arrayContaining(['-map_metadata', '-1', '-c', 'copy', 'mp4']))
      const uploads = calls.filter((c) => c.url.includes('/advideos'))
      expect(uploads).toHaveLength(2)
      for (const u of uploads) {
        expect(u.url).toContain('graph-video.facebook.com')
        expect((u.body as Record<string, string>).file_url).toBeUndefined()
        expect((u.body as Record<string, string>).source).toBe('FILE')
      }
    } finally {
      ffmpeg.run = real
    }
  })

  it('if a video cannot be cleaned, that ad fails with a clear reason instead of going up with its metadata', async () => {
    const real = ffmpeg.run
    ffmpeg.run = async () => {
      throw new Error('bad file')
    }
    try {
      expect(await launchVideoAd(req(), 'U1')).toBe('failed')
      expect(calls.some((c) => c.url.includes('/advideos'))).toBe(false)
      const done = calls.find((c) => c.url.endsWith('chat.update'))!.body as { attachments: { blocks: { text: { text: string } }[] }[] }
      expect(done.attachments[0].blocks[0].text.text).toMatch(/couldn't remove the metadata/)
    } finally {
      ffmpeg.run = real
    }
  })

  it('with the setting off, links still go straight to Meta as before', async () => {
    strip = false
    expect(await launchVideoAd(req(), 'U1')).toBe('live')
    expect((calls.find((c) => c.url.includes('/advideos'))!.body as Record<string, string>).file_url).toBe('https://cdn.test/clip.mp4')
  })
})
