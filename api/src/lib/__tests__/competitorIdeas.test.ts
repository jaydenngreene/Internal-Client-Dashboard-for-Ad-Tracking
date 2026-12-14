import { beforeEach, describe, expect, it, vi } from 'vitest'

const CLIENT = '7013f0f9-bb13-4cad-ae34-8ebfa0dce83f'
const REBUILD = '576afce7-a30a-4685-9339-8150338c4b3b'
const state = { rebuild: null as Record<string, unknown> | null, open: [] as unknown[], writes: [] as { sql: string; params: unknown[] }[], posted: [] as { ad_id: string; posted_at: string; status?: string }[] }
vi.mock('../../db', () => ({
  db: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const rows = (r: unknown[]) => ({ rows: r, rowCount: r.length })
      if (/^\s*(INSERT|UPDATE)/.test(sql)) {
        state.writes.push({ sql, params })
        return rows([{ id: 'req-1' }])
      }
      if (sql.includes('FROM competitor_posted')) return rows(state.posted.filter((p) => !params[1] || (params[1] as string[]).includes(p.ad_id)))
      if (sql.includes('FROM clients')) return rows([{ name: 'DW Appeal' }])
      if (sql.includes('FROM competitor_rebuilds')) return rows(state.rebuild ? [state.rebuild] : [])
      if (sql.includes("status IN ('queued', 'made')")) return rows(state.open)
      return rows([])
    }),
  },
}))
vi.mock('../slackUpdates', () => ({ getSlackConfig: async () => ({ teamUrl: 'https://hooks.slack.com/x' }) }))
vi.mock('../recommendations/targets', () => ({ getClientTarget: async () => ({ targetCpa: 30, targetRoas: 3 }) }))
vi.mock('../creativeTesting/variations', async (orig) => ({
  ...(await orig<typeof import('../creativeTesting/variations')>()),
  testCpa: async () => 30,
  startAgent: async () => 'tonight after 10 PM ET',
}))

import sharp from 'sharp'
import { adIdOf, checkPost, daysBetween, recordDropped, decodeCompetitor, decodeCompetitorAction, dismissRebuild, fitImage, postedAds, postCompetitorIdeas, ideaBlocks, requestCompetitorTest, safeImageUrl, testedMessage, videoBlocks } from '../creativeTesting/competitorIdeas'

const competitor = (o: Record<string, unknown> = {}) => ({
  brand: 'Legendary Rootz', ad_library_url: 'https://www.facebook.com/ads/library/?id=1439427834370552', image_url: 'https://scontent.xx.fbcdn.net/v/t39/a.jpg',
  days_running: 120, copies: 3, primary_text: 'Wear the story.', headline: 'Heritage tees', why: 'Running 4 months with 3 copies.',
  format: {
    type: 'Legend portrait static', hook: 'A famous face and one bold quote', layout: 'Full-bleed photo, quote top left, product bottom right',
    visual_style: 'Black and white photo, gold serif type', cta: 'Shop Now button, no CTA on the image', why_it_works: 'Pride and recognition before the product shows',
  },
  ...o,
})
const rebuild = (o: Record<string, unknown> = {}) => ({
  image_url: 'https://cdn.higgsfield.ai/out/b.png', angle: 'Same legend-first layout', primary_text: 'He shook up the world.', ad_headline: 'The Ali Tee',
  ad_description: 'Black-owned', landing_url: 'https://dwappeal.com/products/ali',
  format_match: 'Same legend portrait and quote layout, with our Ali tee in the corner', ...o,
})
const post = (o: Record<string, unknown> = {}) => ({ week_of: '2026-12-14', ideas: [{ competitor: competitor(), rebuilds: [rebuild()] }], videos: [], ...o }) as any

beforeEach(() => {
  state.rebuild = { competitor: competitor(), rebuild: rebuild() }
  state.open = []
  state.writes = []
  state.posted = []
})

describe('safeImageUrl', () => {
  it('takes https image links on real hosts', () => {
    expect(safeImageUrl('https://scontent.xx.fbcdn.net/v/a.jpg?x=1')).toBe(true)
  })
  it('refuses http, bare IPs, localhost, ports and logins', () => {
    for (const u of ['http://a.com/x.png', 'https://10.0.0.1/x.png', 'https://localhost/x.png', 'https://a.com:8443/x.png', 'https://u:p@a.com/x.png', 'https://[::1]/x.png', 'https://kado.internal/x', 'not a url'])
      expect(safeImageUrl(u), u).toBe(false)
  })
})

describe('checkPost', () => {
  it('passes a good post', () => {
    expect(checkPost(post())).toEqual([])
  })
  it('needs something to post and a run date', () => {
    expect(checkPost(post({ week_of: 'monday', ideas: [] }))).toEqual(["week_of required: the run's date in ET, as YYYY-MM-DD.", 'Nothing to post: send at least one idea or video.'])
  })
  it('caps ideas, rebuilds and videos', () => {
    const many = Array.from({ length: 6 }, () => ({ competitor: competitor(), rebuilds: [rebuild()] }))
    expect(checkPost(post({ ideas: many }))).toContain('At most 5 image ideas a post.')
    expect(checkPost(post({ ideas: [{ competitor: competitor(), rebuilds: [rebuild(), rebuild(), rebuild()] }] }))).toContain('Idea 1: 1 to 2 rebuilds.')
  })
  it('needs a real Ad Library link, proof and copy', () => {
    const e = checkPost(post({ ideas: [{ competitor: competitor({ ad_library_url: 'https://facebook.com/somepage', why: '', copies: 0 }), rebuilds: [rebuild({ ad_headline: '', landing_url: 'http://x.com' })] }] }))
    expect(e).toContain('Idea 1 competitor: ad_library_url must look like https://www.facebook.com/ads/library/?id=<ad id>.')
    expect(e).toContain('Idea 1 competitor: why required (what proves it wins).')
    expect(e).toContain('Idea 1 competitor: copies must be 1 or more.')
    expect(e).toContain('Idea 1 rebuild 1: ad_headline required.')
    expect(e).toContain("Idea 1 rebuild 1: landing_url must be the client's https product or collection page.")
  })
  it("needs the competitor's format broken down, and each rebuild to say how it follows it (Step 4c)", () => {
    const e = checkPost(post({ ideas: [{ competitor: competitor({ format: { type: 'Meme', hook: '', layout: 'x'.repeat(501) } }), rebuilds: [rebuild({ format_match: '' })] }] }))
    expect(e).toContain('Idea 1 competitor: format.hook required.')
    expect(e).toContain('Idea 1 competitor: format.layout is over 500 characters.')
    expect(e).toContain('Idea 1 competitor: format.visual_style required.')
    expect(e).toContain("Idea 1 rebuild 1: format_match required (how it follows the competitor's format).")
    expect(checkPost(post({ ideas: [{ competitor: competitor({ format: undefined }), rebuilds: [rebuild()] }] }))).toContain(
      'Idea 1 competitor: format required (type, hook, layout, visual_style, cta, why_it_works).'
    )
  })
  it("checks a video's format only when one is sent", () => {
    const video = { brand: 'HGC', ad_library_url: 'https://www.facebook.com/ads/library/?id=12345', start_date: '2026-09-01', copies: 1, primary_text: 'x', headline: '' }
    expect(checkPost(post({ ideas: [], videos: [video] }), '2026-12-13')).toEqual([])
    expect(checkPost(post({ ideas: [], videos: [{ ...video, format: { type: 'UGC' } }] }), '2026-12-13')).toContain('Video 1: format.hook required.')
  })
  it('counts days running from start_date in ET, overriding the agent', () => {
    const p = post({ ideas: [{ competitor: competitor({ start_date: '2026-06-22', days_running: 194 }), rebuilds: [rebuild()] }] })
    expect(checkPost(p, '2026-12-13')).toEqual([])
    expect(p.ideas[0].competitor.days_running).toBe(174)
    expect(daysBetween('2026-11-30', '2026-12-14')).toBe(14)
  })
  it('refuses ads under 30 days, bad or future start dates', () => {
    const e = checkPost(
      post({
        ideas: [
          { competitor: competitor({ start_date: '2026-11-30' }), rebuilds: [rebuild()] },
          { competitor: competitor({ ad_library_url: 'https://www.facebook.com/ads/library/?id=22222', start_date: '12/01/2026' }), rebuilds: [rebuild()] },
          { competitor: competitor({ ad_library_url: 'https://www.facebook.com/ads/library/?id=33333', start_date: '2026-12-20' }), rebuilds: [rebuild()] },
        ],
      }),
      '2026-12-14'
    )
    expect(e).toEqual([
      'Idea 1 competitor: has run 14 days. Only ads running 30+ days count as proven.',
      "Idea 2 competitor: start_date must be Apify's startDateFormatted date, as YYYY-MM-DD.",
      'Idea 3 competitor: start_date 2026-12-20 is after today (2026-12-14 ET).',
    ])
  })
  it('takes videos without images', () => {
    const v = { brand: 'HGC Apparel', ad_library_url: 'https://www.facebook.com/ads/library/?id=2092097355002507', days_running: 72, copies: 1, primary_text: 'New drop', headline: '' }
    expect(checkPost(post({ ideas: [], videos: [v] }))).toEqual([])
  })
})

describe('the post', () => {
  it("shows the competitor's format and how our version follows it (Step 4c)", () => {
    const blocks = ideaBlocks(CLIENT, 1, competitor(), [{ ...rebuild(), id: REBUILD }], 18) as any[]
    const format = blocks.find((b) => b.type === 'section' && b.text.text.includes('*Format:*')).text.text
    expect(format).toContain(':triangular_ruler: *Format:* Legend portrait static')
    for (const part of ['*Hook:* A famous face', '*Layout:* Full-bleed photo', '*Style:* Black and white', '*CTA:* Shop Now', '*Why it works:* Pride']) expect(format).toContain(part)
    expect(JSON.stringify(blocks)).toContain('*Follows the format:* Same legend portrait and quote layout')
    // Older rebuilds saved before Step 4c still post, just without the format lines.
    const old = ideaBlocks(CLIENT, 1, competitor({ format: undefined }), [{ ...rebuild({ format_match: undefined }), id: REBUILD }], 18) as any[]
    expect(JSON.stringify(old)).not.toContain('Format:')
  })
  it("shows a video's format when the agent sent one", () => {
    const v = { brand: 'HGC', ad_library_url: 'https://www.facebook.com/ads/library/?id=1', days_running: 40, copies: 1, primary_text: 'x', headline: '' }
    expect(JSON.stringify(videoBlocks([{ ...v, format: competitor().format }]))).toContain('*Format:* Legend portrait static')
    expect(JSON.stringify(videoBlocks([v]))).not.toContain('Format:')
  })
  it('shows the competitor ad, our version and a Test this button with the cost', () => {
    const blocks = ideaBlocks(CLIENT, 1, competitor(), [{ ...rebuild(), id: REBUILD }], 18) as any[]
    expect(blocks[0].text.text).toContain('*1. Legendary Rootz* · running 4 months · 3 copies')
    expect(blocks.filter((b) => b.type === 'image')).toHaveLength(2)
    const button = blocks.find((b) => b.type === 'actions').elements[0]
    expect(button.action_id).toBe(`cmp:test:${CLIENT}:${REBUILD}`)
    expect(button.text.text).toBe('Test this ($18/day)')
    expect(button.confirm.text.text).toContain('on top of the planned weekly tests')
  })
  it('adds Redo preview and Dismiss under every rebuild', () => {
    const blocks = ideaBlocks(CLIENT, 1, competitor(), [{ ...rebuild(), id: REBUILD }], 18) as any[]
    const [, redo, dismiss] = blocks.find((b) => b.type === 'actions').elements
    expect(redo).toMatchObject({ action_id: `cmp:redo:${CLIENT}:${REBUILD}`, text: { text: 'Redo preview' } })
    expect(dismiss).toMatchObject({ action_id: `cmp:dismiss:${CLIENT}:${REBUILD}`, style: 'danger', text: { text: 'Dismiss' } })
  })
  it('has no Test this without a target cost per purchase', () => {
    const blocks = ideaBlocks(CLIENT, 1, competitor(), [{ ...rebuild(), id: REBUILD }], null) as any[]
    const actions = blocks.filter((b) => b.type === 'actions')
    expect(actions).toHaveLength(1)
    expect(actions[0].elements.map((e: any) => e.text.text)).toEqual(['Redo preview', 'Dismiss'])
  })
  it('lists videos as links', () => {
    const blocks = videoBlocks([{ brand: 'HGC', ad_library_url: 'https://www.facebook.com/ads/library/?id=1', days_running: 40, copies: 1, primary_text: 'x', headline: '' }]) as any[]
    expect(blocks[1].text.text).toContain('<https://www.facebook.com/ads/library/?id=1|Watch in Ad Library>')
    expect(blocks[0].text.text).toContain('links and data only')
    expect(blocks[1].text.text).toContain('*CTA:* _not available_')
    expect(blocks[1].accessory).toBeUndefined()
  })
  it('shows every Apify field it has, with the thumbnail beside it', () => {
    const v = {
      brand: 'HGC', ad_library_url: 'https://www.facebook.com/ads/library/?id=1', start_date: '2026-09-01', days_running: 104, copies: 2, primary_text: 'x', headline: 'Heritage',
      description: 'Shop the drop', cta: 'Shop now', landing_url: 'https://hgcapparel.com/x', platforms: ['FACEBOOK', 'INSTAGRAM'], thumbnail_url: 'https://kado.example/uploads/abc',
    }
    const b = (videoBlocks([v]) as any[])[1]
    for (const line of ['*Started:* 2026-09-01', '*Description:* Shop the drop', '*CTA:* Shop now', '*Landing page:* https://hgcapparel.com/x', '*Platforms:* Facebook, Instagram'])
      expect(b.text.text).toContain(line)
    expect(b.accessory).toMatchObject({ type: 'image', image_url: 'https://kado.example/uploads/abc' })
  })
  it('checks the video extras', () => {
    const v = { brand: 'HGC', ad_library_url: 'https://www.facebook.com/ads/library/?id=2092097355002507', days_running: 72, copies: 1, primary_text: 'x', headline: '', thumbnail_url: 'http://x.com/a.jpg', platforms: 'FACEBOOK' }
    expect(checkPost(post({ ideas: [], videos: [v] }))).toEqual(['Video 1: thumbnail_url must be an https link to the thumbnail image.', 'Video 1: platforms must be a list of names.'])
  })
})

describe('pressing Test this', () => {
  it('decodes only its own buttons', () => {
    expect(decodeCompetitor(`cmp:test:${CLIENT}:${REBUILD}`, '18')).toEqual({ clientId: CLIENT, rebuildId: REBUILD, daily: 18 })
    expect(decodeCompetitor(`cmp:test:${CLIENT}:nope`, '18')).toBeNull()
    expect(decodeCompetitor(`var:make:${CLIENT}:${REBUILD}`, '18')).toBeNull()
    expect(decodeCompetitor(`cmp:test:${CLIENT}:${REBUILD}`, '5000')).toBeNull()
  })
  it('decodes Redo preview and Dismiss', () => {
    expect(decodeCompetitorAction(`cmp:redo:${CLIENT}:${REBUILD}`, '0')).toEqual({ verb: 'redo', clientId: CLIENT, rebuildId: REBUILD, daily: 0 })
    expect(decodeCompetitorAction(`cmp:dismiss:${CLIENT}:${REBUILD}`, '0')).toEqual({ verb: 'dismiss', clientId: CLIENT, rebuildId: REBUILD, daily: 0 })
    expect(decodeCompetitorAction(`cmp:change:${CLIENT}:${REBUILD}`, '18')).toBeNull()
    expect(decodeCompetitorAction(`cmp:test:${CLIENT}:${REBUILD}`, '0')).toBeNull()
    expect(decodeCompetitorAction(`cmp:nuke:${CLIENT}:${REBUILD}`, '18')).toBeNull()
    expect(decodeCompetitor(`cmp:dismiss:${CLIENT}:${REBUILD}`, '0')).toBeNull()
  })
  it('saves a competitor request for 1 ad on a cold audience', async () => {
    const r = await requestCompetitorTest({ clientId: CLIENT, rebuildId: REBUILD, daily: 18 }, 'U1')
    expect(r.ok).toBe(true)
    const insert = state.writes.find((w) => w.sql.includes('INSERT INTO ad_variation_requests'))!
    expect(insert.params[1]).toBe(`cmp_${REBUILD}`)
    expect(insert.params[2]).toBe('Competitor Legendary Rootz')
    const source = JSON.parse(insert.params[5] as string)
    expect(source).toMatchObject({ kind: 'competitor', audience: 'COLD', primary_text: 'He shook up the world.', image_url: 'https://cdn.higgsfield.ai/out/b.png' })
    expect(source.competitor.ad_library_url).toContain('ads/library')
    // Step 4c: the agent builds the real ad on the competitor's format.
    expect(source.competitor.format.type).toBe('Legend portrait static')
    expect(source.competitor.format_match).toContain('legend portrait')
  })
  it('marks the rebuild as testing, keeping any note', async () => {
    await requestCompetitorTest({ clientId: CLIENT, rebuildId: REBUILD, daily: 18 }, 'U1')
    const mark = state.writes.find((w) => w.sql.includes("SET status = 'testing'"))!
    expect(mark.sql).not.toContain('feedback')
    expect(mark.params).toEqual([REBUILD, CLIENT, 'U1'])
  })
  it('never tests a version whose new preview is being made', async () => {
    state.rebuild = { ...state.rebuild!, status: 'redo' }
    const r = await requestCompetitorTest({ clientId: CLIENT, rebuildId: REBUILD, daily: 18 }, 'U1')
    expect(r.ok).toBe(false)
  })
  it('never tests a dismissed version', async () => {
    state.rebuild = { ...state.rebuild!, status: 'dismissed' }
    const r = await requestCompetitorTest({ clientId: CLIENT, rebuildId: REBUILD, daily: 18 }, 'U1')
    expect(r).toEqual({ ok: false, message: 'This version was dismissed, so it was not sent to testing.' })
    expect(state.writes.some((w) => w.sql.includes('INSERT INTO ad_variation_requests'))).toBe(false)
  })
  it('dismisses an open version with the reason', async () => {
    const r = await dismissRebuild(CLIENT, REBUILD, 'U1', ' Too close to their design ')
    expect(r.ok && r.summary).toBe(':no_entry_sign: Dismissed by <@U1>. Why: Too close to their design')
    const w = state.writes.find((x) => x.sql.includes("SET status = 'dismissed'"))!
    expect(w.sql).toContain("status IN ('open', 'redo')")
    expect(w.params).toEqual([REBUILD, CLIENT, 'Too close to their design', 'U1'])
  })
  it('never starts the same version twice', async () => {
    state.open = [{ '?column?': 1 }]
    const r = await requestCompetitorTest({ clientId: CLIENT, rebuildId: REBUILD, daily: 18 }, 'U1')
    expect(r).toEqual({ ok: false, message: 'This version was already sent to testing. Nothing was started twice.' })
  })
  it('turns the button into what happened', () => {
    const msg = { text: 't', blocks: [{ block_id: `cmp:${REBUILD}` }, { block_id: `cmpact:${REBUILD}` }] }
    const out = testedMessage(msg, REBUILD, 'Sent') as any
    expect(out.blocks[1]).toEqual({ type: 'context', block_id: `cmpdone:${REBUILD}`, elements: [{ type: 'mrkdwn', text: 'Sent' }] })
    expect(testedMessage(msg, 'other', 'x')).toBeNull()
  })
})

describe('no repeats', () => {
  it('reads the ad id from the Ad Library link', () => {
    expect(adIdOf('https://www.facebook.com/ads/library/?id=1439427834370552')).toBe('1439427834370552')
  })
  it('passes a dry run when the ad is new', async () => {
    expect(await postCompetitorIdeas(CLIENT, post(), true)).toEqual({
      ok: true,
      posted: 0,
      rebuildIds: [],
      checked: [{ at: 'Idea 1', ad_id: '1439427834370552', brand: 'Legendary Rootz', start_date: null, days_running: 120, copies: 3 }],
    })
  })
  it('refuses an ad already posted for the client, even on a dry run', async () => {
    state.posted = [{ ad_id: '1439427834370552', posted_at: '2026-12-14T11:00:00Z' }]
    const r = (await postCompetitorIdeas(CLIENT, post(), true)) as any
    expect(r.ok).toBe(false)
    expect(r.errors[0]).toContain('already posted for this client (2026-12-14)')
  })
  it('refuses a video that was posted before too', async () => {
    state.posted = [{ ad_id: '555556666', posted_at: '2026-12-14T11:00:00Z' }]
    const video = { brand: 'HGC', ad_library_url: 'https://www.facebook.com/ads/library/?id=555556666', days_running: 40, copies: 1, primary_text: 'x', headline: '' }
    const r = (await postCompetitorIdeas(CLIENT, post({ videos: [video] }), true)) as any
    expect(r.errors).toEqual([expect.stringContaining('Video 1: ad 555556666 was already posted')])
  })
  it('refuses the same ad twice in one post', async () => {
    const r = (await postCompetitorIdeas(CLIENT, post({ ideas: [{ competitor: competitor(), rebuilds: [rebuild()] }, { competitor: competitor(), rebuilds: [rebuild()] }] }), true)) as any
    expect(r.errors[0]).toContain('Idea 2: ad 1439427834370552 is in this post twice')
  })
})

describe('ads made but not posted', () => {
  it('refuses an ad that was made and dropped before', async () => {
    state.posted = [{ ad_id: '1439427834370552', posted_at: '2026-12-14T11:00:00Z', status: 'dropped' }]
    const r = (await postCompetitorIdeas(CLIENT, post(), true)) as any
    expect(r.errors[0]).toContain('already made for this client and dropped (2026-12-14)')
  })
  it('records dropped ads with a reason', async () => {
    const r = await recordDropped(CLIENT, [{ ad_library_url: 'https://www.facebook.com/ads/library/?id=1439427834370552', kind: 'image', brand: 'HGC', reason: 'head agent: marketplace seller' }])
    expect(r).toEqual({ ok: true, recorded: 1 })
    const w = state.writes.find((x) => x.sql.includes("'dropped'"))!
    expect(w.params).toEqual([CLIENT, '1439427834370552', 'image', 'HGC', 'head agent: marketplace seller'])
  })
  it('lists every problem with a bad drop', async () => {
    const r = (await recordDropped(CLIENT, [{ ad_library_url: 'https://example.com', kind: 'gif' as any, brand: '', reason: '' }])) as any
    expect(r.ok).toBe(false)
    expect(r.errors).toHaveLength(4)
    expect(state.writes).toHaveLength(0)
  })
})

describe('keeping images under 10 MB', () => {
  it('passes small images untouched', async () => {
    const small = Buffer.from('abc')
    expect(await fitImage(small, 'image/png')).toEqual({ data: small, type: 'image/png' })
  })
  it('shrinks a big generated image to a JPEG under 10 MB', async () => {
    const w = 2400, h = 3000
    const noise = Buffer.alloc(w * h * 3)
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24
    const png = await sharp(noise, { raw: { width: w, height: h, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer()
    expect(png.length).toBeGreaterThan(10 * 1024 * 1024)
    const out = await fitImage(png, 'image/png')
    expect(out.type).toBe('image/jpeg')
    expect(out.data.length).toBeLessThanOrEqual(10 * 1024 * 1024)
    const meta = await sharp(out.data).metadata()
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(2048)
  }, 30_000)
})

describe('team notes for the next run', () => {
  it('returns each posted ad with the team verdicts on its rebuilds', async () => {
    state.posted = [{ ad_id: '1', posted_at: '2026-12-15' }]
    await postedAds(CLIENT)
    const { db } = await import('../../db')
    const sql = (db.query as any).mock.calls.map((c: any[]) => c[0]).find((q: string) => q.includes('FROM competitor_posted p'))
    expect(sql).toContain("r.status <> 'open'")
    expect(sql).toContain('AS team')
  })
})
