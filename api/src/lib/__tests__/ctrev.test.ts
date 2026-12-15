import { beforeEach, describe, expect, it, vi } from 'vitest'

const q = vi.hoisted(() => vi.fn())
const graph = vi.hoisted(() => vi.fn())
vi.mock('../../db', () => ({ db: { query: q } }))
vi.mock('../creativeTesting/metaBuilder', () => ({ buildContext: vi.fn().mockResolvedValue({ token: 't' }), metaGraph: graph }))

import { decodeTurnBackOn, handleCtrev, lateSaleBlocks, turnBackOn, turnBackOnActionId } from '../ctrev'

const ID = '11111111-2222-4333-8444-555555555555'
beforeEach(() => { q.mockReset(); graph.mockReset() })

describe('Turn back on (no automatic turn-back-on)', () => {
  it('round-trips the action id', () => {
    expect(decodeTurnBackOn(turnBackOnActionId(ID))).toBe(ID)
    expect(decodeTurnBackOn('ctrev:on:nope')).toBeNull()
  })
  it('the FYI has one button per ad, with a confirm', () => {
    const s = JSON.stringify(lateSaleBlocks([{ uuid: ID, conceptId: 'T_1', verdict: 'watch', reason: 'Watch.' }], 'purchases'))
    expect(s).toContain(`ctrev:on:${ID}`)
    expect(s).toContain("Kado didn't turn it back on")
    expect(s).toContain('Turn it back on?')
  })
  it('turns the ad and its ended ad set back on, then Watch', async () => {
    q.mockResolvedValueOnce({ rows: [{ client_id: 'c', concept_id: 'T_1', result: 'killed', meta_ad_id: 'ad1', adset_uuid: 's', meta_adset_id: 'set1', adset_status: 'ended' }] })
    q.mockResolvedValue({ rows: [] })
    const r = await turnBackOn(ID, 'U1')
    expect(r.ok).toBe(true)
    expect(graph.mock.calls.map((c) => c[1])).toEqual(['ad1', 'set1'])
    expect(q.mock.calls.at(-1)![0]).toContain("result = 'watch'")
  })
  it('changes nothing unless it is still killed', async () => {
    q.mockResolvedValueOnce({ rows: [{ client_id: 'c', concept_id: 'T_1', result: 'watch', meta_ad_id: 'ad1' }] })
    expect(await turnBackOn(ID, 'U1')).toMatchObject({ ok: false })
    expect(graph).not.toHaveBeenCalled()
  })
  it('only approvers', async () => {
    const respond = vi.fn().mockResolvedValue(true)
    expect(await handleCtrev({ actions: [{ action_id: turnBackOnActionId(ID) }] }, 'U2', respond, async () => false)).toBe(true)
    expect(JSON.stringify(respond.mock.calls[0][1])).toContain('Only admins and media buyers')
    expect(await handleCtrev({ actions: [{ action_id: 'rec:x' }] }, 'U2', respond, async () => true)).toBe(false)
  })
})
