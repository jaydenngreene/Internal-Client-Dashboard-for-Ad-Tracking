import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

vi.mock('../../db', () => ({ db: { query: vi.fn(async () => ({ rows: [] })) } }))
vi.mock('../sop/meta', () => ({ metaFor: vi.fn(), setStatus: vi.fn() }))
vi.mock('../changeLog', () => ({ postChange: vi.fn(async () => true) }))
vi.mock('../creativeTesting/metaBuilder', async (orig) => ({ ...(await orig<typeof import('../creativeTesting/metaBuilder')>()), metaGraph: vi.fn() }))

import { metaFor, setStatus } from '../sop/meta'
import { postChange } from '../changeLog'
import { metaGraph } from '../creativeTesting/metaBuilder'
import { listMetaObjects, switchMetaObject } from '../metaSwitches'
import { metaSwitchRoutes } from '../../routes/metaSwitches'
import { neededFor, permits } from '../access'
import { RESOLVERS } from '../ownership'

const CLIENT = '11111111-2222-4333-8444-555555555555'
const graph = metaGraph as unknown as ReturnType<typeof vi.fn>
const by = { label: 'Jayden Greene', via: 'dashboard' as const }

beforeEach(() => {
  vi.clearAllMocks()
  ;(metaFor as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ config: {}, token: 'tok', account: 'act_123' })
})

describe('listMetaObjects', () => {
  it('builds campaign > ad set > ad, leaves out archived and deleted, on first', async () => {
    graph.mockImplementation(async (_m: string, path: string, _t: string, params: { after?: string }) => {
      if (path === 'act_123/campaigns') return { data: [
        { id: '1', name: 'B Prospecting', status: 'PAUSED', effective_status: 'PAUSED' },
        { id: '2', name: 'A Scale', status: 'ACTIVE', effective_status: 'ACTIVE' },
        { id: '3', name: 'Old', status: 'ARCHIVED', effective_status: 'ARCHIVED' },
      ] }
      if (path === 'act_123/adsets') return { data: [{ id: '20', name: 'Broad', status: 'ACTIVE', effective_status: 'ACTIVE', campaign_id: '2' }] }
      if (path === 'act_123/ads') {
        // two pages
        if (!params.after) return { data: [{ id: '200', name: 'Video 1', status: 'PAUSED', effective_status: 'PAUSED', adset_id: '20' }], paging: { cursors: { after: 'X' }, next: 'https://next' } }
        return { data: [
          { id: '201', name: 'Video 2', status: 'ACTIVE', effective_status: 'ACTIVE', adset_id: '20' },
          { id: '202', name: 'Gone', status: 'DELETED', effective_status: 'DELETED', adset_id: '20' },
        ] }
      }
      return { data: [] }
    })
    const r = await listMetaObjects(CLIENT)
    expect(r.connected).toBe(true)
    expect(r.campaigns.map((c) => c.name)).toEqual(['A Scale', 'B Prospecting'])
    expect(r.campaigns[0].adsets[0].ads.map((a) => [a.name, a.status])).toEqual([['Video 2', 'ACTIVE'], ['Video 1', 'PAUSED']])
    expect(r.campaigns[1].adsets).toEqual([])
    // read-only: only GETs
    expect(graph.mock.calls.every(([m]) => m === 'GET')).toBe(true)
  })

  it('says when Meta is not connected', async () => {
    ;(metaFor as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(null)
    expect(await listMetaObjects(CLIENT)).toEqual({ connected: false, campaigns: [] })
    expect(graph).not.toHaveBeenCalled()
  })
})

describe('switchMetaObject', () => {
  it('turns an ad set off in Meta and posts the change-log line', async () => {
    graph.mockResolvedValue({ id: '20', name: 'Broad', status: 'ACTIVE', account_id: '123' })
    expect(await switchMetaObject(CLIENT, '200000', 'adset', 'PAUSED', by)).toEqual({ id: '200000', name: 'Broad', status: 'PAUSED', changed: true })
    expect(setStatus).toHaveBeenCalledWith(expect.objectContaining({ account: 'act_123' }), '200000', 'PAUSED')
    expect(postChange).toHaveBeenCalledWith(expect.objectContaining({ clientId: CLIENT, action: 'pause', level: 'adset', objectId: '200000', objectName: 'Broad', by }))
  })

  it('turning on posts turn_on; already in that state changes nothing', async () => {
    graph.mockResolvedValue({ id: '1', name: 'Camp', status: 'PAUSED', account_id: '123' })
    await switchMetaObject(CLIENT, '100000', 'campaign', 'ACTIVE', by)
    expect(postChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'turn_on', level: 'campaign' }))
    vi.clearAllMocks()
    ;(metaFor as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ config: {}, token: 'tok', account: 'act_123' })
    graph.mockResolvedValue({ id: '1', name: 'Camp', status: 'ACTIVE', account_id: '123' })
    expect((await switchMetaObject(CLIENT, '100000', 'campaign', 'ACTIVE', by)).changed).toBe(false)
    expect(setStatus).not.toHaveBeenCalled()
    expect(postChange).not.toHaveBeenCalled()
  })

  it("refuses objects from another ad account, archived ones and non-ids", async () => {
    graph.mockResolvedValue({ id: '9', name: 'Other', status: 'ACTIVE', account_id: '999' })
    await expect(switchMetaObject(CLIENT, '900000', 'ad', 'PAUSED', by)).rejects.toMatchObject({ code: 404 })
    graph.mockResolvedValue({ id: '9', name: 'Old', status: 'ARCHIVED', account_id: '123' })
    await expect(switchMetaObject(CLIENT, '900000', 'ad', 'ACTIVE', by)).rejects.toMatchObject({ code: 409 })
    await expect(switchMetaObject(CLIENT, 'act_123/ads', 'ad', 'PAUSED', by)).rejects.toMatchObject({ code: 400 })
    expect(setStatus).not.toHaveBeenCalled()
  })
})

describe('routes', () => {
  it('switching needs media buyer or higher; both routes are owned by the client', () => {
    const need = neededFor('POST', '/clients/:id/meta-status')
    expect(need).toBe('media_buyer')
    expect(permits('media_buyer', need)).toBe(true)
    expect(permits('creative_strategist', need)).toBe(false)
    expect(permits('viewer', need)).toBe(false)
    expect(RESOLVERS['/clients/:id/meta-status']).toBe('client')
    expect(RESOLVERS['/clients/:id/meta-objects']).toBe('client')
  })

  it('validates the body and returns errors readably', async () => {
    const app = Fastify()
    await app.register(metaSwitchRoutes)
    const bad = await app.inject({ method: 'POST', url: `/clients/${CLIENT}/meta-status`, payload: { objectId: '123456', level: 'account', status: 'PAUSED' } })
    expect(bad.statusCode).toBe(400)
    graph.mockResolvedValue({ id: '9', name: 'Other', status: 'ACTIVE', account_id: '999' })
    const other = await app.inject({ method: 'POST', url: `/clients/${CLIENT}/meta-status`, payload: { objectId: '123456', level: 'ad', status: 'PAUSED' } })
    expect(other.statusCode).toBe(404)
    expect(other.json().error).toMatch(/ad account/)
  })
})
