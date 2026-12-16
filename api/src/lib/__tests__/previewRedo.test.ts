import { beforeEach, describe, expect, it, vi } from 'vitest'

const CLIENT = '7013f0f9-bb13-4cad-ae34-8ebfa0dce83f'
const REBUILD = '576afce7-a30a-4685-9339-8150338c4b3b'
const rebuild = { image_url: 'https://kado.example/uploads/old', angle: 'Same layout', primary_text: 'Old text.', ad_headline: 'Old', ad_description: 'Black-owned', landing_url: 'https://dwappeal.com/products/ali' }
const competitor = { brand: 'Black History Shirt', ad_library_url: 'https://www.facebook.com/ads/library/?id=1084968896994126' }
const state = { row: null as any, updated: true, writes: [] as { sql: string; params: unknown[] }[], posts: [] as any[] }

vi.mock('../../db', () => ({
  db: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const rows = (r: unknown[]) => ({ rows: r, rowCount: r.length })
      if (/^\s*UPDATE/.test(sql)) {
        state.writes.push({ sql, params })
        return rows(state.updated ? [{ id: REBUILD, round: state.row?.round ?? 0 }] : [])
      }
      if (sql.includes('JOIN clients')) return rows(state.row ? [{ ...state.row, client_name: 'DW Appeal' }] : [])
      if (sql.includes('FROM competitor_rebuilds')) return rows(state.row ? [state.row] : [])
      return rows([])
    }),
  },
}))
vi.mock('../slackUpdates', () => ({ getSlackConfig: async () => ({ teamUrl: 'https://hooks.slack.com/x' }) }))
vi.mock('../slackPost', async (orig) => ({
  ...(await orig<typeof import('../slackPost')>()),
  slackSend: vi.fn(async (_u: string, body: unknown) => { state.posts.push(body); return new Response('ok') }),
}))
vi.mock('../recommendations/targets', () => ({ getClientTarget: async () => ({ targetCpa: 30 }) }))
vi.mock('../creativeTesting/variations', async (orig) => ({
  ...(await orig<typeof import('../creativeTesting/variations')>()),
  testCpa: async () => 30,
  startAgent: async () => 'in about 30 minutes',
}))
vi.mock('../creativeTesting/competitorIdeas', async (orig) => ({
  ...(await orig<typeof import('../creativeTesting/competitorIdeas')>()),
  kadoBase: () => 'https://kado.example',
  keepImage: async (u: string) => `https://kado.example/uploads/kept-${u.length}`,
}))

import { claimPreviewRedo, failPreviewRedo, listPreviewRedos, MAX_ROUNDS, requestPreviewRedo, savePreviewRedo } from '../creativeTesting/previewRedo'

const row = (o: Record<string, unknown> = {}) => ({
  id: REBUILD, client_id: CLIENT, competitor, rebuild, status: 'redo', feedback: 'Use the green colorway', round: 0, history: [], claim_run: null, claim_at: null, decided_by: 'U1', ...o,
})
const newPreview = { run: 'run-1', image_url: 'https://cdn.higgsfield.ai/new.jpg', angle: 'Same layout', primary_text: 'New text.', ad_headline: 'Know Their Names', ad_description: 'Black-owned', landing_url: 'https://dwappeal.com/products/ali' }

beforeEach(() => {
  state.row = row()
  state.updated = true
  state.writes = []
  state.posts = []
})

describe('asking for a new preview', () => {
  it('saves the note on an open rebuild and wakes the agent', async () => {
    const r = await requestPreviewRedo(CLIENT, REBUILD, 'U1', '  Use the green colorway  ')
    expect(r.ok && r.summary).toContain('Redo asked by <@U1>: Use the green colorway')
    expect(r.ok && r.summary).toContain('posted here in about 30 minutes. Nothing is tested until someone presses Test this.')
    const w = state.writes[0]
    expect(w.sql).toContain("status = 'redo'")
    expect(w.sql).toContain("status = 'open' AND round < $5")
    expect(w.params).toEqual([REBUILD, CLIENT, 'Use the green colorway', 'U1', MAX_ROUNDS])
  })
  it('needs a note', async () => {
    expect(await requestPreviewRedo(CLIENT, REBUILD, 'U1', ' ')).toEqual({ ok: false, message: 'Say what should change.' })
  })
  it(`stops after ${MAX_ROUNDS} rounds`, async () => {
    state.updated = false
    state.row = row({ status: 'open', round: MAX_ROUNDS })
    const r = await requestPreviewRedo(CLIENT, REBUILD, 'U1', 'again')
    expect(r).toEqual({ ok: false, message: `This idea was already remade ${MAX_ROUNDS} times. Test it or dismiss it.` })
  })
  it('says when a redo is already under way', async () => {
    state.updated = false
    const r = await requestPreviewRedo(CLIENT, REBUILD, 'U1', 'again')
    expect(r).toEqual({ ok: false, message: 'A new preview is already being made.' })
  })
})

describe('the agent', () => {
  it('lists every preview to remake with the note and earlier versions', async () => {
    state.row = row({ round: 1, history: [{ rebuild: { ...rebuild, image_url: 'https://kado.example/uploads/first' }, note: 'Bigger text', asked_by: 'U1', asked_at: 'x' }] })
    const [r] = await listPreviewRedos()
    expect(r).toMatchObject({ rebuild_id: REBUILD, client_name: 'DW Appeal', round: 2, note: 'Use the green colorway', in_progress: false })
    expect(r.earlier).toEqual([{ image_url: 'https://kado.example/uploads/first', note: 'Bigger text' }])
  })
  it('claims one, and another run is refused', async () => {
    expect(await claimPreviewRedo(CLIENT, REBUILD, 'run-1')).toEqual({ ok: true })
    state.updated = false
    expect(await claimPreviewRedo(CLIENT, REBUILD, 'run-2')).toEqual({ ok: false, status: 409, errors: ['Another run is remaking this preview. Leave it alone.'] })
  })
  it('posts the new preview with the note and the same three buttons, keeping the old one in history', async () => {
    const r = await savePreviewRedo(CLIENT, REBUILD, newPreview)
    expect(r).toEqual({ ok: true })
    const w = state.writes.find((x) => x.sql.includes('history = history ||'))!
    expect(JSON.parse(w.params[2] as string).primary_text).toBe('New text.')
    expect(JSON.parse(w.params[3] as string)[0]).toMatchObject({ rebuild, note: 'Use the green colorway', asked_by: 'U1' })
    const blocks = state.posts[0].blocks
    expect(blocks[0].text.text).toContain('*New preview*')
    expect(blocks[0].text.text).toContain('>Use the green colorway')
    expect(blocks[1].text.text).toContain('Our version, preview 2')
    const buttons = blocks.find((b: any) => b.type === 'actions').elements.map((e: any) => e.text.text)
    expect(buttons).toEqual(['Test this ($30/day)', 'Redo preview', 'Dismiss'].map((t, i) => (i === 0 ? expect.stringContaining('Test this') : t)))
  })
  it("keeps following the competitor's format: the new line if sent, else the old one (Step 4c)", async () => {
    state.row = row({ rebuild: { ...rebuild, format_match: 'Same quote card layout' } })
    await savePreviewRedo(CLIENT, REBUILD, newPreview)
    expect(JSON.parse(state.writes.find((x) => x.sql.includes('history = history ||'))!.params[2] as string).format_match).toBe('Same quote card layout')
    state.writes = []
    state.row = row({ rebuild: { ...rebuild, format_match: 'Same quote card layout' } })
    await savePreviewRedo(CLIENT, REBUILD, { ...newPreview, format_match: 'Quote card, green colorway' })
    expect(JSON.parse(state.writes.find((x) => x.sql.includes('history = history ||'))!.params[2] as string).format_match).toBe('Quote card, green colorway')
  })
  it('refuses a bad preview or one nobody asked for', async () => {
    const bad = await savePreviewRedo(CLIENT, REBUILD, { ...newPreview, ad_headline: 'x'.repeat(61) })
    expect(bad.ok === false && bad.errors).toEqual(['Preview: ad_headline is over 60 characters.'])
    state.row = row({ status: 'open' })
    expect(await savePreviewRedo(CLIENT, REBUILD, newPreview)).toEqual({ ok: false, status: 409, errors: ['This rebuild is open, not waiting for a redo.'] })
    expect(state.posts).toHaveLength(0)
  })
  it('refuses a preview from a run that does not hold the claim', async () => {
    state.row = row({ claim_run: 'run-9', claim_at: new Date().toISOString() })
    expect(await savePreviewRedo(CLIENT, REBUILD, newPreview)).toEqual({ ok: false, status: 409, errors: ['Another run is remaking this preview.'] })
  })
  it('on failure says why and reposts the current version with its buttons', async () => {
    expect(await failPreviewRedo(CLIENT, REBUILD, { run: 'run-1', reason: 'No green colorway on the site' })).toEqual({ ok: true })
    const blocks = state.posts[0].blocks
    expect(blocks[0].text.text).toContain("Couldn't remake")
    expect(blocks[0].text.text).toContain('No green colorway on the site')
    expect(blocks[1].text.text).toContain('Our version, preview 1')
    expect(blocks.some((b: any) => b.type === 'actions')).toBe(true)
  })
})
