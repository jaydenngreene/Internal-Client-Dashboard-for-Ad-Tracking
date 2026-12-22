import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn() } }))

import { db } from '../../db'
import { requireOwnership } from '../../lib/ownership'
import { neededFor } from '../../lib/access'
import { STANDARD_URL_TAGS } from '../../lib/creativeTesting/metaBuilder'
import { buildBatch, clearVideoAdCache, recordBatch } from '../../lib/videoAds/flow'
import { clearProgress, forPage } from '../../lib/videoAds/dashboard'
import { videoTiming } from '../../lib/videoAds/meta'
import { VideoAdRequest } from '../../lib/videoAds/modal'
import { clearUploads, getUpload, uploadDir } from '../../lib/videoAds/uploads'
import { ffmpeg } from '../../lib/videoAds/stripMetadata'
import { readFileSync, writeFileSync } from 'node:fs'
import sharp from 'sharp'
import { adUploadRoutes } from '../adUploads'

// Upload ads tab (2026-12-21). Meta, Slack and the database are all fakes:
// fetch is stubbed, and slack_video_ads lives in an array here.

const CLIENT = '11111111-2222-4333-8444-555555555555'
const OTHER = '22222222-2222-4333-8444-555555555555'
const USER = '99999999-2222-4333-8444-555555555555'

const dbQuery = db.query as unknown as ReturnType<typeof vi.fn>
let role: string | null
let rows: Record<string, any>[]
let alerts: Record<string, string> | null
let calls: { url: string; method: string; body: unknown }[]
let metaFailOn: string | null
// The client's "Remove metadata" setting. Off for the older tests, whose files are placeholders.
let strip: boolean | null = false

function fakeDb() {
  let n = 0
  dbQuery.mockImplementation(async (sql: string, params: any[] = []) => {
    if (sql.includes('SELECT strip_ad_metadata')) return { rows: strip === null ? [] : [{ strip_ad_metadata: strip }] }
    if (sql.includes('UPDATE clients SET strip_ad_metadata')) {
      strip = params[1]
      return { rows: [] }
    }
    if (sql.includes('owner_user_id = $2 AS is_owner')) return { rows: params[0] === CLIENT || params[0] === OTHER ? [{ is_owner: false, collab_role: role, team_role: null }] : [] }
    if (sql.includes("platform = 'alerts'")) return { rows: alerts ? [{ config: alerts }] : [] }
    if (sql.includes("config->>'ad_account_id'")) return { rows: [{ account: '123' }] }
    if (sql.includes("platform = 'facebook_ads'")) return { rows: [{ config: { access_token: 'SECRET_TOKEN', ad_account_id: '123' } }] }
    if (sql.includes('SELECT * FROM creative_settings')) return { rows: [{ pixel_id: 'PIX', page_id: 'PAGE', instagram_actor_id: 'IG', countries: ['US'], min_age: 18, brand_code: 'OKO' }] }
    if (sql.includes('SELECT niche, name FROM clients')) return { rows: [{ niche: 'ecommerce', name: 'oko' }] }
    if (sql.includes('FROM users u WHERE u.id')) return { rows: [{ name: 'Jordan Buyer' }] }
    if (sql.includes('INSERT INTO slack_video_ads')) {
      const row = {
        id: `00000000-0000-4000-8000-00000000000${++n}`, batch_id: params[13] ?? 'bbbbbbbb-0000-4000-8000-000000000001', client_id: params[0], slack_user_id: params[1], kado_user_id: params[2],
        slack_channel_id: params[3], ad_name: params[4], placement: params[5], landing_url: params[6], requested_status: params[8], daily_budget: params[9], request: JSON.parse(params[12]),
        funnel_stage: params[14], source: params[15], status: 'building', error: null, meta_ad_id: null, meta_video_id: null, meta_creative_id: null, meta_campaign_id: params[10], meta_adset_id: params[11],
        created_at: new Date(Date.UTC(2026, 11, 21, 15, 0, n)),
      }
      rows.push(row)
      return { rows: [{ id: row.id, batch_id: row.batch_id }] }
    }
    if (sql.includes('UPDATE slack_video_ads SET meta_ad_id')) {
      Object.assign(rows.find((r) => r.id === params[0])!, { meta_ad_id: params[1], status: 'live' })
      return { rows: [] }
    }
    if (sql.includes("UPDATE slack_video_ads SET status = 'failed'")) {
      Object.assign(rows.find((r) => r.id === params[0])!, { status: 'failed', error: params[1] })
      return { rows: [] }
    }
    const upd = /UPDATE slack_video_ads SET (\w+) = \$2 WHERE id = ANY/.exec(sql)
    if (upd) {
      for (const r of rows) if ((params[0] as string[]).includes(r.id)) r[upd[1]] = params[1]
      return { rows: [] }
    }
    if (sql.includes('FROM slack_video_ads WHERE client_id = $1 AND batch_id = $2')) return { rows: rows.filter((r) => r.client_id === params[0] && r.batch_id === params[1]) }
    return { rows: [] }
  })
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
    else if (body instanceof FormData) body = Object.fromEntries([...body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : `FILE:${(v as Blob).size}`]))
    calls.push({ url, method, body })
    const json = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } })
    if (url.startsWith('https://slack.com/api/')) return json({ ok: true, ts: '1.2' })
    if (url.startsWith('https://hooks.slack.test/')) return new Response('ok', { status: 200 })
    if (url.startsWith('https://cdn.test/') && url.endsWith('.png')) return new Response(new Uint8Array(PNG), { status: 200, headers: { 'content-type': 'image/png' } })
    if (url.includes('graph')) {
      if (metaFailOn && url.includes(metaFailOn)) return json({ error: { message: 'Invalid parameter', error_user_msg: 'The budget is too low', code: 100 } }, 400)
      if (url.includes('/advideos')) return json({ id: 'VID1' })
      if (url.includes('/adimages')) return json({ images: { 'pic.png': { hash: 'HASH1' } } })
      if (url.includes('/VID1/thumbnails')) return json({ data: [{ uri: 'https://x/t1.jpg', is_preferred: true }] })
      if (url.includes('/VID1?')) return json({ status: { video_status: polls++ ? 'ready' : 'processing' } })
      if (url.includes('/adcreatives')) return json({ id: `CR${++creatives}` })
      if (method === 'POST' && url.includes('/campaigns')) return json({ id: 'CAMP_NEW' })
      if (method === 'POST' && url.includes('/adsets')) return json({ id: 'AS_NEW' })
      if (url.includes('/C1/adsets')) return json({ data: [{ id: 'AS1', name: 'Broad US', effective_status: 'ACTIVE' }] })
      if (url.includes('/ads')) return json({ id: `AD${++ads}` })
      if (url.includes('/campaigns')) return json({ data: [{ id: 'C1', name: 'Prospecting', effective_status: 'ACTIVE' }, { id: 'C2', name: 'CBO Scale', effective_status: 'ACTIVE', daily_budget: '10000' }] })
      if (url.includes('/customaudiences')) return json({ data: [{ id: 'A1', name: 'Website visitors 30d', subtype: 'WEBSITE' }, { id: 'A2', name: 'Purchasers 180d', subtype: 'WEBSITE' }] })
    }
    return json({})
  })
}

async function app() {
  const a = Fastify()
  await a.register(multipart, { limits: { fileSize: 25 * 1024 * 1024 } })
  a.decorateRequest('userId', undefined)
  a.addHook('preHandler', async (req) => {
    ;(req as unknown as { userId: string }).userId = USER
  })
  a.addHook('preHandler', requireOwnership)
  await a.register(adUploadRoutes)
  return a
}

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(200, 1)])
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 2)])

async function multipartBody(filename: string, bytes: Buffer) {
  const fd = new FormData()
  fd.set('file', new Blob([new Uint8Array(bytes)]), filename)
  const res = new Response(fd)
  return { payload: Buffer.from(await res.arrayBuffer()), headers: { 'content-type': res.headers.get('content-type')! } }
}

async function upload(a: Awaited<ReturnType<typeof app>>, filename: string, bytes: Buffer, client = CLIENT) {
  const body = await multipartBody(filename, bytes)
  return a.inject({ method: 'POST', url: `/clients/${client}/ad-uploads/files`, ...body })
}

const ad = (over: Record<string, unknown> = {}) => ({ adName: 'VID_OKO_1', primaryText: 'Body', headline: 'Head', description: '', landingUrl: 'https://oko.test/p', ...over })

const dir = mkdtempSync(path.join(tmpdir(), 'kado-ad-test-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

beforeEach(() => {
  vi.clearAllMocks()
  strip = false
  clearVideoAdCache()
  clearUploads()
  clearProgress()
  uploadDir.path = dir
  role = 'media_buyer'
  rows = []
  alerts = { slack_team_channel_id: 'CTEAM', slack_client_channel_id: 'CCLIENT' }
  calls = []
  metaFailOn = null
  videoTiming.pollMs = 0
  process.env.KADO_SLACK_BOT_TOKEN = 'xoxb-test'
  fakeDb()
  vi.stubGlobal('fetch', fakeFetch())
})
afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.KADO_SLACK_BOT_TOKEN
})

const graphPosts = () => calls.filter((c) => c.url.includes('graph') && c.method === 'POST').map((c) => new URL(c.url).pathname.replace(/^\/v[\d.]+\//, ''))

async function waitDone(a: Awaited<ReturnType<typeof app>>, batchId: string) {
  let body: any
  await vi.waitFor(async () => {
    const res = await a.inject({ method: 'GET', url: `/clients/${CLIENT}/ad-uploads/batches/${batchId}` })
    body = res.json()
    expect(body.done).toBe(true)
  })
  return body
}

describe('who can use the Upload ads tab', () => {
  it('the same people as /kado-ad: media buyers and up; viewers and strategists get 403', async () => {
    const a = await app()
    for (const r of ['viewer', 'creative_strategist']) {
      role = r
      expect((await a.inject({ method: 'GET', url: `/clients/${CLIENT}/ad-uploads/form` })).statusCode).toBe(403)
      expect((await upload(a, 'clip.mp4', MP4)).statusCode).toBe(403)
      expect((await a.inject({ method: 'POST', url: `/clients/${CLIENT}/ad-uploads/launch`, payload: {} })).statusCode).toBe(403)
    }
    role = null
    expect((await a.inject({ method: 'GET', url: `/clients/${CLIENT}/ad-uploads/form` })).statusCode).toBe(404)
    expect(neededFor('POST', '/clients/:id/ad-uploads/launch')).toBe('media_buyer')
    expect(neededFor('POST', '/clients/:id/ad-uploads/files')).toBe('media_buyer')
  })

  it('form data: campaigns, audiences, defaults and limits, never the Meta token', async () => {
    const res = await (await app()).inject({ method: 'GET', url: `/clients/${CLIENT}/ad-uploads/form` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(res.body).not.toContain('SECRET_TOKEN')
    expect(body.campaigns.map((c: { id: string }) => c.id).sort()).toEqual(['C1', 'C2'])
    expect(body.campaigns.find((c: { id: string }) => c.id === 'C2').cbo).toBe(true)
    expect(body.audiences.find((x: { id: string }) => x.id === 'A2').purchaser).toBe(true)
    expect(body.defaults.video).toMatch(/^VID_OKO_\d{4}_\d{2}_\d{2}$/)
    expect(body.defaults.image).toMatch(/^IMG_OKO_/)
    expect(body.defaults.stages.TOF.campaignName).toMatch(/^OKO_TOF_VID_/)
    expect(body.defaults.urlTags).toBe(STANDARD_URL_TAGS)
    expect(body.limits).toEqual({ maxAds: 12, videoBytes: 500 * 1024 * 1024, imageBytes: 30 * 1024 * 1024 })
    expect(body.teamChannel).toBe(true)
    const adsets = await (await app()).inject({ method: 'GET', url: `/clients/${CLIENT}/ad-uploads/adsets?campaignId=C1` })
    expect(adsets.json().adsets).toEqual([{ id: 'AS1', name: 'Broad US', status: 'ACTIVE' }])
  })
})

describe('uploading files', () => {
  it('takes MP4/MOV and JPG/PNG, saved to disk, and refuses anything else', async () => {
    const a = await app()
    const v = await upload(a, 'clip.mp4', MP4)
    expect(v.statusCode).toBe(201)
    expect(v.json()).toMatchObject({ media: 'video', filename: 'clip.mp4', size: MP4.length })
    const u = getUpload(v.json().uploadId, CLIENT)!
    expect(u.path.startsWith(dir)).toBe(true)
    expect(getUpload(v.json().uploadId, OTHER)).toBeNull()
    expect((await upload(a, 'pic.png', PNG)).json()).toMatchObject({ media: 'image' })
    const txt = await upload(a, 'notes.txt', Buffer.from('hello'))
    expect(txt.statusCode).toBe(400)
    expect(txt.json().error).toContain('MP4 or MOV')
    const fake = await upload(a, 'clip.mp4', Buffer.from('this is not a video at all'))
    expect(fake.statusCode).toBe(400)
    expect(fake.json().error).toContain('not a real MP4')
  })

  it('images over 30MB are refused (videos may go to 500MB, past the 25MB default)', async () => {
    const a = await app()
    const big = Buffer.concat([PNG, Buffer.alloc(31 * 1024 * 1024)])
    const res = await upload(a, 'big.png', big)
    expect(res.statusCode).toBe(413)
    expect(res.json().error).toContain('over 30MB')
    const video = await upload(a, 'long.mov', Buffer.concat([MP4, Buffer.alloc(26 * 1024 * 1024)]))
    expect(video.statusCode).toBe(201)
  })
})

describe('launching from the dashboard', () => {
  it('checks every ad with the Slack form rules and says which field on which card', async () => {
    const a = await app()
    const res = await a.inject({
      method: 'POST', url: `/clients/${CLIENT}/ad-uploads/launch`,
      payload: {
        ads: [ad({ url: 'https://cdn.test/a.mp4' }), ad({ adName: 'VID_OKO_1', url: 'https://cdn.test/b.mp4' }), ad({ adName: 'X', headline: '', uploadId: 'gone', landingUrl: 'nope' })],
        placement: 'new_adset', campaignId: 'C1', adsetName: '', dailyBudget: '', cold: false, retargeting: false, urlTags: 'utm_source=x',
      },
    })
    expect(res.statusCode).toBe(400)
    const e = res.json().errors
    expect(e.ads[1]).toEqual({ adName: 'Each ad needs its own name.' })
    expect(e.ads[0]).toBeUndefined()
    expect(e.ads[2].headline).toBe('Add a headline.')
    expect(e.ads[2].file).toContain('upload it again')
    expect(e.ads[2].landingUrl).toContain('https://')
    expect(e.settings).toMatchObject({ adsetName: 'Name the new ad set.', dailyBudget: 'Enter a daily budget of at least $1.', audience: 'Tick Cold, Retargeting, or both.' })
    expect(e.settings.urlTags).toContain("Kado can't track this ad")
    expect(rows).toEqual([])
    expect(graphPosts()).toEqual([])
  })

  it('no ads, or more than 12, is refused before anything else', async () => {
    const a = await app()
    const none = await a.inject({ method: 'POST', url: `/clients/${CLIENT}/ad-uploads/launch`, payload: { ads: [] } })
    expect(none.json().errors.settings.form).toContain('at least one')
    const many = await a.inject({ method: 'POST', url: `/clients/${CLIENT}/ad-uploads/launch`, payload: { ads: Array.from({ length: 13 }, (_, i) => ad({ adName: `A${i}` })) } })
    expect(many.json().errors.settings.form).toContain('Up to 12')
  })

  it('an existing ad set must be one of that campaign\'s', async () => {
    const a = await app()
    const res = await a.inject({ method: 'POST', url: `/clients/${CLIENT}/ad-uploads/launch`, payload: { ads: [ad({ url: 'https://cdn.test/a.mp4' })], placement: 'existing_adset', campaignId: 'C1', adsetId: 'AS_OTHER' } })
    expect(res.json().errors.settings.adsetId).toContain('not in this campaign')
  })

  it('a video and an image upload: new TOF campaign, streamed from disk, rows marked dashboard, result in the #gcg- channel only', async () => {
    const a = await app()
    const v = (await upload(a, 'clip.mp4', MP4)).json()
    const p = (await upload(a, 'pic.png', PNG)).json()
    const res = await a.inject({
      method: 'POST', url: `/clients/${CLIENT}/ad-uploads/launch`,
      payload: {
        ads: [ad({ uploadId: v.uploadId }), ad({ uploadId: p.uploadId, adName: 'IMG_OKO_2', primaryText: 'Body 2', headline: 'Head 2', landingUrl: 'https://oko.test/p2?utm_source=old' })],
        cta: 'LEARN_MORE', urlTags: STANDARD_URL_TAGS, placement: 'new_campaign', stage: 'TOF', campaignName: 'OKO_TOF_VID_2026_12_21', adsetName: 'OKO_TOF_VID_2026_12_21_Adset',
        dailyBudget: 40, cold: true, status: 'PAUSED',
      },
    })
    expect(res.statusCode).toBe(202)
    const { batchId } = res.json()
    const done = await waitDone(a, batchId)

    expect(graphPosts()).toEqual(['act_123/advideos', 'act_123/adcreatives', 'act_123/adimages', 'act_123/adcreatives', 'act_123/campaigns', 'act_123/adsets', 'act_123/ads', 'act_123/ads'])
    const videoUpload = calls.find((c) => c.url.startsWith('https://graph-video.facebook.com/'))!
    expect(videoUpload.body).toMatchObject({ name: 'VID_OKO_1', source: `FILE:${MP4.length}` })
    const img = calls.find((c) => c.url.includes('/adimages'))!.body as { bytes: string }
    expect(Buffer.from(img.bytes, 'base64').equals(PNG)).toBe(true)
    const creatives = calls.filter((c) => c.url.includes('/adcreatives')).map((c) => JSON.parse((c.body as Record<string, string>).object_story_spec))
    expect(creatives[0].video_data).toMatchObject({ message: 'Body', title: 'Head', call_to_action: { type: 'LEARN_MORE', value: { link: 'https://oko.test/p' } } })
    expect(creatives[1].link_data).toMatchObject({ image_hash: 'HASH1', message: 'Body 2', name: 'Head 2', link: 'https://oko.test/p2' })

    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.source === 'dashboard' && r.slack_user_id === null && r.slack_channel_id === null && r.kado_user_id === USER)).toBe(true)
    expect(rows[0].funnel_stage).toBe('TOF')
    expect(rows[1].request.video).toEqual({ kind: 'upload', filename: 'pic.png' })

    expect(done.ads.map((x: { step: string; adsManagerUrl: string }) => [x.step, x.adsManagerUrl])).toEqual([
      ['live', 'https://adsmanager.facebook.com/adsmanager/manage/ads?act=123&selected_ad_ids=AD1'],
      ['live', 'https://adsmanager.facebook.com/adsmanager/manage/ads?act=123&selected_ad_ids=AD2'],
    ])
    expect(done.campaignId).toBe('CAMP_NEW')
    expect(done.postedToTeamChannel).toBe(true)

    const slack = calls.filter((c) => c.url.startsWith('https://slack.com/api/'))
    expect(slack).toHaveLength(1)
    expect((slack[0].body as { channel: string }).channel).toBe('CTEAM')
    expect(JSON.stringify(slack[0].body)).toContain('Jordan Buyer, from the Kado dashboard')
    expect(JSON.stringify(calls)).not.toContain('CCLIENT')
    // Files of ads that went live are removed.
    expect(getUpload(v.uploadId, CLIENT)).toBeNull()
  })

  it('every ad keeps its own copy: each creative and ad gets its own name, text, headline, description and link', async () => {
    const a = await app()
    const copy = [1, 2, 3].map((n) => ({
      url: `https://cdn.test/clip${n}.${n === 2 ? 'png' : 'mp4'}`, adName: `AD_${n}`, primaryText: `Primary ${n}`, headline: `Headline ${n}`, description: `Description ${n}`, landingUrl: `https://oko.test/page${n}`,
    }))
    const res = await a.inject({
      method: 'POST', url: `/clients/${CLIENT}/ad-uploads/launch`,
      payload: { ads: copy, placement: 'existing_adset', campaignId: 'C1', adsetId: 'AS1' },
    })
    expect(res.statusCode).toBe(202)
    const done = await waitDone(a, res.json().batchId)
    expect(done.ads.map((x: { adName: string; landingUrl: string; step: string }) => [x.adName, x.landingUrl, x.step])).toEqual([
      ['AD_1', 'https://oko.test/page1', 'live'], ['AD_2', 'https://oko.test/page2', 'live'], ['AD_3', 'https://oko.test/page3', 'live'],
    ])
    const creatives = calls.filter((c) => c.url.includes('/adcreatives')).map((c) => c.body as Record<string, string>)
    const text = creatives.map((c) => {
      const spec = JSON.parse(c.object_story_spec)
      const d = spec.video_data ?? spec.link_data
      return [c.name, d.message, d.title ?? d.name, d.link_description ?? d.description, d.call_to_action.value.link]
    })
    expect(text).toEqual([1, 2, 3].map((n) => [`AD_${n}`, `Primary ${n}`, `Headline ${n}`, `Description ${n}`, `https://oko.test/page${n}`]))
    const ads = calls.filter((c) => c.method === 'POST' && /\/ads$/.test(new URL(c.url).pathname)).map((c) => c.body as Record<string, string>)
    expect(ads.map((x) => [x.name, JSON.parse(x.creative).creative_id])).toEqual([['AD_1', 'CR1'], ['AD_2', 'CR2'], ['AD_3', 'CR3']])
    expect(rows.map((r) => [r.ad_name, r.landing_url, r.request.primaryText, r.request.headline])).toEqual([1, 2, 3].map((n) => [`AD_${n}`, `https://oko.test/page${n}`, `Primary ${n}`, `Headline ${n}`]))
  })

  it('no #gcg- channel: nothing is posted anywhere, the page still gets the result', async () => {
    alerts = null
    const a = await app()
    const res = await a.inject({ method: 'POST', url: `/clients/${CLIENT}/ad-uploads/launch`, payload: { ads: [ad({ url: 'https://cdn.test/a.mp4' })], placement: 'existing_adset', campaignId: 'C1', adsetId: 'AS1', status: 'ACTIVE' } })
    const done = await waitDone(a, res.json().batchId)
    expect(done.ads[0].step).toBe('live')
    expect(done.postedToTeamChannel).toBeNull()
    expect(calls.some((c) => c.url.includes('slack'))).toBe(false)
  })

  it('a Meta error: the ad is failed with what to fix (no /kado-ad wording), and its file is kept to try again', async () => {
    metaFailOn = '/adsets'
    const a = await app()
    const v = (await upload(a, 'clip.mp4', MP4)).json()
    const res = await a.inject({
      method: 'POST', url: `/clients/${CLIENT}/ad-uploads/launch`,
      payload: { ads: [ad({ uploadId: v.uploadId })], placement: 'new_adset', campaignId: 'C1', adsetName: 'New', dailyBudget: 1, cold: true },
    })
    const done = await waitDone(a, res.json().batchId)
    expect(done.ads[0]).toMatchObject({ step: 'failed', status: 'failed', error: 'The budget is too low', hint: 'Change the daily budget and try again.' })
    expect(getUpload(v.uploadId, CLIENT)).not.toBeNull()
    expect(rows[0].status).toBe('failed')
  })

  it("batch status: only this client's batches", async () => {
    const a = await app()
    const res = await a.inject({ method: 'POST', url: `/clients/${CLIENT}/ad-uploads/launch`, payload: { ads: [ad({ url: 'https://cdn.test/a.mp4' })], placement: 'existing_adset', campaignId: 'C1', adsetId: 'AS1' } })
    const { batchId } = res.json()
    await waitDone(a, batchId)
    expect((await a.inject({ method: 'GET', url: `/clients/${OTHER}/ad-uploads/batches/${batchId}` })).statusCode).toBe(404)
    expect((await a.inject({ method: 'GET', url: `/clients/${CLIENT}/ad-uploads/batches/not-a-uuid` })).statusCode).toBe(404)
  })
})

describe('the launch core without Slack', () => {
  it('buildBatch reports through its hooks only and steps each ad', async () => {
    const r: VideoAdRequest = {
      clientId: CLIENT, channelId: '', stage: null, cta: 'SHOP_NOW', urlTags: STANDARD_URL_TAGS, placement: 'existing_adset', campaignId: 'C1', campaignName: 'Prospecting', adsetId: 'AS1', adsetName: 'Broad US',
      adsetPaused: false, cbo: false, dailyBudget: null, cold: false, retargetIds: [], excludeIds: [], rtAll: false, exAll: false, audienceNames: {}, status: 'PAUSED',
      videos: [{ media: 'video', video: { kind: 'url', url: 'https://cdn.test/a.mp4' }, adName: 'VID_1', primaryText: 'B', headline: 'H', description: '', landingUrl: 'https://oko.test/p' }],
    }
    const batch = await recordBatch(r, { kadoUserId: USER, slackUserId: null, channelId: null, source: 'dashboard' })
    const steps: string[] = []
    const finish = vi.fn(async () => {})
    const out = await buildBatch(r, batch, { by: 'Jordan', finish, step: (_i, s) => steps.push(s) })
    expect(out.result).toBe('live')
    expect(steps).toEqual(['uploading', 'processing', 'creative', 'ready', 'ad', 'live'])
    expect(finish).toHaveBeenCalledOnce()
    expect((finish.mock.calls[0] as unknown as [string])[0]).toContain('(by Jordan)')
    expect(calls.some((c) => c.url.includes('slack'))).toBe(false)
  })

  it('page wording drops the Slack command', () => {
    expect(forPage('Fix what Meta named above, then run /kado-ad again.')).toBe('Fix what Meta named above, then try again.')
    expect(forPage('Upload the video, or paste a link to it below.')).toBe('Upload the video, or paste a link to it.')
  })
})


// ---------- removing metadata (2026-12-21) ----------

describe('remove metadata from uploads', () => {
  const exifJpeg = () => sharp({ create: { width: 40, height: 30, channels: 3, background: '#c33' } })
    .jpeg().withExif({ IFD0: { Make: 'Apple', Model: 'iPhone 15 Pro', Artist: 'Jane Doe' } }).toBuffer()

  it('is on unless turned off; media buyers can change it, viewers cannot', async () => {
    strip = null // a client from before the setting: on
    const a = await app()
    expect((await a.inject({ method: 'GET', url: `/clients/${CLIENT}/ad-uploads/settings` })).json()).toEqual({ stripMetadata: true })
    const off = await a.inject({ method: 'PUT', url: `/clients/${CLIENT}/ad-uploads/settings`, payload: { stripMetadata: false } })
    expect(off.json()).toEqual({ stripMetadata: false })
    expect(strip).toBe(false)
    expect((await a.inject({ method: 'PUT', url: `/clients/${CLIENT}/ad-uploads/settings`, payload: { stripMetadata: 'yes' } })).statusCode).toBe(400)
    role = 'viewer'
    expect((await a.inject({ method: 'PUT', url: `/clients/${CLIENT}/ad-uploads/settings`, payload: { stripMetadata: true } })).statusCode).toBe(403)
  })

  it('an uploaded JPG is saved without its camera and author details', async () => {
    strip = true
    const jpg = await exifJpeg()
    expect(jpg.includes(Buffer.from('iPhone 15 Pro'))).toBe(true)
    const res = await upload(await app(), 'photo.jpg', jpg)
    expect(res.statusCode).toBe(201)
    expect(res.json().metadataRemoved).toBe(true)
    const saved = readFileSync(getUpload(res.json().uploadId, CLIENT)!.path)
    expect(saved.includes(Buffer.from('iPhone 15 Pro'))).toBe(false)
    expect(saved.includes(Buffer.from('Jane Doe'))).toBe(false)
    expect((await sharp(saved).metadata()).exif).toBeUndefined()
    expect(res.json().size).toBe(saved.length)
  })

  it('a video goes through ffmpeg (copied, no metadata); if that fails, the upload is refused, not kept', async () => {
    strip = true
    const seen: string[][] = []
    const real = ffmpeg.run
    ffmpeg.run = async (args) => {
      seen.push(args)
      writeFileSync(args[args.length - 1], MP4)
    }
    try {
      const ok = await upload(await app(), 'clip.mov', MP4)
      expect(ok.statusCode).toBe(201)
      expect(seen[0]).toEqual(expect.arrayContaining(['-map_metadata', '-1', '-c', 'copy', 'mov']))
      ffmpeg.run = async () => {
        throw new Error('bad file')
      }
      const bad = await upload(await app(), 'clip.mp4', MP4)
      expect(bad.statusCode).toBe(422)
      expect(bad.json().error).toMatch(/couldn't remove the metadata/)
    } finally {
      ffmpeg.run = real
    }
  })
})
