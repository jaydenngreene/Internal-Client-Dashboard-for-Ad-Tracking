import { existsSync, promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The script lives in api/scripts (outside tsc's rootDir, so it isn't built into
// dist). Import it by a computed path so `tsc` doesn't pull it into the build;
// vitest transforms it like any other TS file.
vi.mock('../../db', () => ({ db: { query: vi.fn() } }))

const CORE_PATH = path.resolve(__dirname, '../../../scripts/archiveCreatives/core')
let core: any

const CLIENT = { id: '11111111-2222-4333-8444-555555555555', name: 'OKO', gcg_start_date: '2026-01-01' }
const TOKEN = 'SECRET-TOKEN-abc123'

const ads = {
  image: {
    id: 'A1', name: 'Summer: Sale/1', effective_status: 'ACTIVE', created_time: '2026-10-03T23:30:00-0400',
    campaign: { name: 'Prospecting' }, adset: { name: 'Broad' },
    creative: {
      id: 'C1',
      object_story_spec: { link_data: { image_hash: 'h1', message: 'Primary, with "quotes"', name: 'Headline 1', description: 'Desc 1', link: 'https://oko.example/buy', call_to_action: { type: 'SHOP_NOW', value: { link: 'https://oko.example/buy?x=1' } } } },
    },
  },
  video: {
    id: 'A2', name: 'Video ad', effective_status: 'PAUSED', created_time: '2026-11-15T10:00:00-0500',
    campaign: { name: 'Prospecting' }, adset: { name: 'Broad' },
    creative: { id: 'C2', object_story_spec: { video_data: { video_id: 'v1', image_url: 'https://cdn.example/thumb1.jpg', message: 'Watch this', title: 'Video headline', call_to_action: { type: 'LEARN_MORE', value: { link: 'https://oko.example' } } } } },
  },
  carousel: {
    id: 'A3', name: 'Carousel', effective_status: 'ACTIVE', created_time: '2026-11-20T12:00:00-0500',
    creative: { id: 'C3', object_story_spec: { link_data: { message: 'Swipe', child_attachments: [{ image_hash: 'h2', name: 'Card 1', link: 'https://oko.example/1' }, { picture: 'https://cdn.example/card2.png', name: 'Card 2' }] } } },
  },
  archivedVideo: {
    id: 'A4', name: 'Old video', effective_status: 'ARCHIVED', created_time: '2026-09-01T12:00:00-0400',
    creative: { id: 'C4', video_id: 'v2', thumbnail_url: 'https://cdn.example/thumb2.jpg', body: 'Old body', title: 'Old title' },
  },
}

let cdnFetches: string[]
let graphCalls: string[]

function fakeFetch() {
  return vi.fn(async (input: string | URL) => {
    const url = new URL(String(input))
    if (url.hostname === 'graph.facebook.com') {
      graphCalls.push(url.pathname + '?' + url.searchParams.toString())
      const p = url.pathname.replace(/^\/v[\d.]+\//, '')
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (p === 'act_123/ads') {
        const statuses = JSON.parse(url.searchParams.get('effective_status') ?? '[]') as string[]
        if (statuses.includes('DELETED')) return json({ error: { message: 'Deleted filter not allowed', code: 100 } }, 400)
        if (statuses.includes('ARCHIVED')) return json({ data: [ads.archivedVideo] })
        if (url.searchParams.get('after') === 'c1') return json({ data: [ads.carousel] })
        return json({ data: [ads.image, ads.video], paging: { cursors: { after: 'c1' }, next: 'https://graph.facebook.com/next' } })
      }
      if (p === 'act_123/adimages') {
        return json({ data: [{ hash: 'h1', url: 'https://cdn.example/orig1.png' }, { hash: 'h2', url: 'https://cdn.example/orig2.jpg' }] })
      }
      if (p === 'v1') return json({ source: 'https://video.example/v1.mp4?sig=1', picture: 'https://cdn.example/pic1.jpg' })
      if (p === 'v2') return json({ picture: 'https://cdn.example/pic2.jpg' })
      return json({ error: { message: 'unknown' } }, 404)
    }
    cdnFetches.push(url.toString())
    if (url.pathname.includes('broken')) return new Response('nope', { status: 403 })
    return new Response(Buffer.from(`bytes of ${url.pathname}`), { status: 200 })
  })
}

function fakeQuery(opts: { connected?: boolean } = {}) {
  const connected = opts.connected ?? true
  return vi.fn(async (sql: string) => {
    if (sql.includes("platform = 'facebook_ads'") && sql.includes('SELECT config')) {
      return { rows: connected ? [{ config: { access_token: TOKEN, ad_account_id: '123' } }] : [] }
    }
    if (sql.includes('FROM ad_costs')) return { rows: [{ ad_id: 'A1', spend: '12.5' }, { ad_id: 'A2', spend: 3 }] }
    if (sql.includes('FROM creative_concepts')) {
      return {
        rows: [
          { concept_id: 'OKO-T01-busy-mom', image_url: 'https://storage.example/t01.png', image_url_916: 'https://storage.example/t01-916.png', meta_ad_id: null, launch_date: null, created_at: '2026-12-01T12:00:00Z' },
          { concept_id: 'OKO-T02-on-meta', image_url: 'https://storage.example/t02.png', image_url_916: null, meta_ad_id: 'A1', launch_date: null, created_at: '2026-12-01T12:00:00Z' },
        ],
      }
    }
    return { rows: [] }
  })
}

let out: string
let logs: string[]
const log = (l: string) => logs.push(l)

beforeAll(async () => {
  core = await import(CORE_PATH)
})

beforeEach(async () => {
  out = await fs.mkdtemp(path.join(os.tmpdir(), 'kado-archive-'))
  cdnFetches = []
  graphCalls = []
  logs = []
  core.archiveTiming.waitMs = 0
  vi.stubGlobal('fetch', fakeFetch())
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await fs.rm(out, { recursive: true, force: true })
})

describe('naming', () => {
  it('maps Kado client names to the E:\\Clients folders, slug otherwise', () => {
    expect(core.clientFolder('OKO')).toBe('oko')
    expect(core.clientFolder('O.K.O.')).toBe('oko')
    expect(core.clientFolder('Nothing But Buckets')).toBe('nothing-but-buckets')
    expect(core.clientFolder('DW Appeal')).toBe('dw-appeal')
    expect(core.clientFolder('IKO Sportswear')).toBe('iko-sportswear')
    expect(core.clientFolder('BlackB4U')).toBe('blackb4u')
    expect(core.clientFolder('Some New Brand, LLC')).toBe('some-new-brand-llc')
  })

  it('makes Windows-safe file names', () => {
    expect(core.safeName('Summer: Sale/1')).toBe('Summer_ Sale_1')
    expect(core.safeName('a?b*c<d>e|f"g\\h')).toBe('a_b_c_d_e_f_g_h')
    expect(core.safeName('trailing dots...')).toBe('trailing dots')
    expect(core.safeName('CON')).toBe('_CON')
    expect(core.safeName('x'.repeat(200)).length).toBe(80)
  })

  it('buckets by month in US Eastern time, not UTC', () => {
    // 23:30 ET on Oct 31 is Nov 1 in UTC.
    expect(core.etMonth('2026-10-31T23:30:00-0400')).toBe('2026-10')
    expect(core.etDate('2026-11-01T03:30:00+0000')).toBe('2026-10-31')
    expect(core.etMonth(undefined)).toBe('unknown-date')
  })

  it('picks extensions from the URL path', () => {
    expect(core.extFromUrl('https://x/a/b.PNG?x=1', 'image')).toBe('png')
    expect(core.extFromUrl('https://x/a/b', 'image')).toBe('jpg')
    expect(core.extFromUrl('https://x/a/b.mp4?sig', 'video')).toBe('mp4')
  })

  it('parses args', () => {
    expect(core.parseArgs(['Nothing', 'But', 'Buckets', '--since', '2026-01-01'])).toMatchObject({ target: 'Nothing But Buckets', since: '2026-01-01', all: false, out: 'E:\\Clients' })
    expect(core.parseArgs(['--all', '--out=D:\\tmp'])).toMatchObject({ all: true, out: 'D:\\tmp' })
    expect(() => core.parseArgs([])).toThrow()
    expect(() => core.parseArgs(['oko', '--since', '2026-1-1'])).toThrow()
  })
})

describe('archiveClient', () => {
  it('downloads images and carousel cards into ads/static, videos into ads/video, and writes the index', async () => {
    const s = await core.archiveClient(CLIENT, { out, since: null, floor: null, query: fakeQuery(), log })
    const meta = path.join(out, 'oko', 'creatives', 'ads')

    expect(s.ads).toBe(4)
    // A1 image (original via hash), A2 video, A3 two cards, A4 thumbnail only.
    expect(existsSync(path.join(meta, 'static', 'Summer_ Sale_1__A1.png'))).toBe(true)
    expect(existsSync(path.join(meta, 'video', 'Video ad__A2.mp4'))).toBe(true)
    expect(existsSync(path.join(meta, 'static', 'Carousel__A3__1.jpg'))).toBe(true)
    expect(existsSync(path.join(meta, 'static', 'Carousel__A3__2.png'))).toBe(true)
    expect(existsSync(path.join(meta, 'video', 'Old video__A4__video-thumb.jpg'))).toBe(true)
    expect(existsSync(path.join(meta, 'video', 'Old video__A4.mp4'))).toBe(false)
    expect(s.downloaded).toBe(5)
    expect(s.videosWithoutSource).toBe(1)
    expect(s.failed).toBe(0)
    // The deleted-ads pass is best effort.
    expect(s.notes.join(' ')).toMatch(/Could not list deleted ads/)

    const rows = await core.readIndex(path.join(meta, '_meta_ads_index.csv'))
    expect([...rows.keys()].sort()).toEqual(['A1', 'A2', 'A3', 'A4'])
    expect(rows.get('A1')).toMatchObject({
      ad_name: 'Summer: Sale/1', campaign: 'Prospecting', ad_set: 'Broad', status: 'ACTIVE', created_date: '2026-10-03',
      primary_text: 'Primary, with "quotes"', headline: 'Headline 1', description: 'Desc 1', cta: 'SHOP_NOW',
      link: 'https://oko.example/buy?x=1', files: 'static/Summer_ Sale_1__A1.png', spend_to_date: '12.50', notes: '',
    })
    expect(rows.get('A2')).toMatchObject({ primary_text: 'Watch this', headline: 'Video headline', cta: 'LEARN_MORE', spend_to_date: '3.00', files: 'video/Video ad__A2.mp4' })
    expect(rows.get('A3')!.files).toBe('static/Carousel__A3__1.jpg | static/Carousel__A3__2.png')
    expect(rows.get('A3')!.spend_to_date).toBe('')
    expect(rows.get('A4')!.notes).toMatch(/video v2: source not available/)
    expect(rows.get('A4')).toMatchObject({ status: 'ARCHIVED', primary_text: 'Old body', headline: 'Old title' })

    // Kado test images not on Meta go to kado-tests; the one that ran as A1 doesn't.
    const kado = path.join(out, 'oko', 'creatives', 'ads', 'static')
    expect((await fs.readdir(kado)).filter((f) => f.startsWith('KadoTest_')).sort()).toEqual(['KadoTest_OKO-T01-busy-mom__4x5.png', 'KadoTest_OKO-T01-busy-mom__9x16.png'])
    expect(s.kadoDownloaded).toBe(2)

    // Tokens never reach the logs, the CSV or the summary.
    const csvText = await fs.readFile(path.join(meta, '_meta_ads_index.csv'), 'utf8')
    expect(csvText.startsWith('\uFEFFad_id,')).toBe(true)
    expect(csvText + logs.join('\n') + core.formatSummary(s, out)).not.toContain(TOKEN)
  })

  it('is idempotent: a rerun downloads nothing and keeps one row per ad', async () => {
    await core.archiveClient(CLIENT, { out, since: null, floor: null, query: fakeQuery(), log })
    const fetchedFirst = cdnFetches.length
    const s2 = await core.archiveClient(CLIENT, { out, since: null, floor: null, query: fakeQuery(), log })
    expect(cdnFetches.length).toBe(fetchedFirst)
    expect(s2.downloaded).toBe(0)
    expect(s2.kadoDownloaded).toBe(0)
    expect(s2.skipped).toBe(5)
    expect(s2.kadoSkipped).toBe(2)
    // A2's video is already on disk, so its source isn't even asked for again.
    expect(graphCalls.filter((c) => c.split('?')[0].endsWith('/v1')).length).toBe(1)
    const rows = await core.readIndex(path.join(out, 'oko', 'creatives', 'ads', '_meta_ads_index.csv'))
    expect(rows.size).toBe(4)
    expect(rows.get('A2')!.files).toBe('video/Video ad__A2.mp4')
  })

  it('keeps rows for older ads when a later run uses --since', async () => {
    await core.archiveClient(CLIENT, { out, since: null, floor: null, query: fakeQuery(), log })
    const s = await core.archiveClient(CLIENT, { out, since: '2026-11-01', floor: null, query: fakeQuery(), log })
    expect(s.ads).toBe(2)
    const rows = await core.readIndex(path.join(out, 'oko', 'creatives', 'ads', '_meta_ads_index.csv'))
    expect(rows.size).toBe(4)
  })

  it('records a failed download and leaves no partial file', async () => {
    const broken = { ...ads.carousel, id: 'A9', name: 'Broken', creative: { id: 'C9', object_story_spec: { link_data: { picture: 'https://cdn.example/broken.jpg' } } } }
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input))
      if (url.hostname === 'graph.facebook.com') {
        const statuses = JSON.parse(url.searchParams.get('effective_status') ?? '[]') as string[]
        return new Response(JSON.stringify({ data: statuses.includes('ACTIVE') ? [broken] : [] }), { status: 200 })
      }
      return new Response('nope', { status: 403 })
    }))
    const s = await core.archiveClient(CLIENT, { out, since: null, floor: null, query: fakeQuery(), log })
    expect(s.failed).toBe(1)
    const dir = path.join(out, 'oko', 'creatives', 'ads', 'static')
    expect(existsSync(dir) ? await fs.readdir(dir) : []).toEqual([])
    const rows = await core.readIndex(path.join(out, 'oko', 'creatives', 'ads', '_meta_ads_index.csv'))
    expect(rows.get('A9')!.notes).toMatch(/HTTP 403/)
  })

  it('without a Meta connection still saves the Kado test images', async () => {
    const s = await core.archiveClient(CLIENT, { out, since: null, floor: null, query: fakeQuery({ connected: false }), log })
    expect(s.notes[0]).toMatch(/No Meta ad account/)
    expect(s.kadoDownloaded).toBe(3) // nothing is known to be on Meta, so all of them
    expect(existsSync(path.join(out, 'oko', 'creatives', 'ads', '_meta_ads_index.csv'))).toBe(false)
  })
})

describe('ours only and no duplicates', () => {
  it('only takes ads from the GCG start date on, and the later of start date and --since', async () => {
    expect(core.effectiveSince('2026-10-15', null, null)).toBe('2026-10-15')
    expect(core.effectiveSince('2026-10-15', '2026-11-01', null)).toBe('2026-11-01')
    expect(core.effectiveSince('2026-10-15', '2026-09-01', null)).toBe('2026-10-15')
    expect(core.effectiveSince(null, null, null)).toBe(null)
    // Going forward only: a current client's older ads are never archived.
    expect(core.effectiveSince('2025-12-01', null)).toBe(core.ARCHIVE_FROM)
    expect(core.effectiveSince('2027-02-01', null)).toBe('2027-02-01')
    const s = await core.archiveClient({ ...CLIENT, gcg_start_date: '2026-11-01' }, { out, since: null, floor: null, query: fakeQuery(), log })
    expect(s.ads).toBe(2)
  })
  it('skips a file already saved by hand under another name', async () => {
    const dir = path.join(out, 'oko', 'creatives', 'ads', 'static')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'my upload.png'), Buffer.from('bytes of /orig1.png'))
    await core.archiveClient(CLIENT, { out, since: null, floor: null, query: fakeQuery(), log })
    const files = await fs.readdir(dir)
    expect(files.filter((f) => f.includes('__A1'))).toEqual([])
  })
  it('skips a client with no start date unless --since is given', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('WHERE LOWER(name)')) return { rows: [{ ...CLIENT, gcg_start_date: null }] }
      return fakeQuery()(sql)
    })
    const r = await core.runArchive({ target: 'OKO', all: false, since: null, floor: null, out }, query, log)
    expect(r).toEqual([])
    expect(logs.join('\n')).toMatch(/no GCG start date/)
  })
})

describe('runArchive', () => {
  it('--all skips clients whose folder does not exist yet', async () => {
    await fs.mkdir(path.join(out, 'oko'))
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM clients c')) return { rows: [CLIENT, { id: '22222222-2222-4333-8444-555555555555', name: 'Old Client' }] }
      return fakeQuery()(sql)
    })
    const results = await core.runArchive({ target: null, all: true, since: null, floor: null, out }, query, log)
    expect(results.map((r: { client: string }) => r.client)).toEqual(['OKO'])
    expect(existsSync(path.join(out, 'old-client'))).toBe(false)
    expect(logs.join('\n')).toMatch(/Old Client: skipped/)
  })

  it('finds a client by folder-style name', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('LOWER(name) = LOWER($1)')) return { rows: [] }
      if (sql.includes('FROM clients ORDER BY name')) return { rows: [{ id: 'x', name: 'Nothing But Buckets' }, { id: 'y', name: 'OKO' }] }
      return { rows: [] }
    })
    expect(await core.findClients(query, { target: 'nothing-but-buckets', all: false, since: null, floor: null, out })).toEqual([{ id: 'x', name: 'Nothing But Buckets' }])
  })
})
