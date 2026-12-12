import { beforeEach, describe, expect, it, vi } from 'vitest'

const query = vi.fn()
const active = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../../jobs/adCosts/facebook', () => ({ fetchFacebookActiveAds: (...a: unknown[]) => active(...a) }))

import { closeOffRecommendations, getLiveMeta, isOff } from '../liveAds'

const config = { access_token: 't', ad_account_id: '1' }
beforeEach(() => { query.mockReset(); active.mockReset() })

describe('only ads running in Meta get recommendations', () => {
  it('reads live ads, ad sets and campaigns', async () => {
    query.mockResolvedValue({ rows: [{ config }] })
    active.mockResolvedValue([{ adId: 'a1', adsetId: 's1', campaignId: 'c1' }])
    const live = await getLiveMeta('client')
    expect(isOff(live, 'ads', 'facebook_ads', 'a1')).toBe(false)
    expect(isOff(live, 'ads', 'facebook_ads', 'deleted')).toBe(true)
    expect(isOff(live, 'adsets', 'facebook_ads', 's1')).toBe(false)
    expect(isOff(live, 'campaigns', 'facebook_ads', 'c9')).toBe(true)
    expect(isOff(live, 'ads', 'google_ads', 'g1')).toBe(false)
  })

  it('Meta unreachable or not connected means unknown: nothing is called off, nothing closes', async () => {
    query.mockResolvedValue({ rows: [{ config }] })
    active.mockRejectedValue(new Error('rate limit'))
    const live = await getLiveMeta('client')
    expect(live).toBeNull()
    expect(isOff(live, 'ads', 'facebook_ads', 'a1')).toBe(false)
    query.mockReset()
    expect(await closeOffRecommendations('client', live)).toBe(0)
    expect(query).not.toHaveBeenCalled()
    query.mockResolvedValue({ rows: [{ config: {} }] })
    expect(await getLiveMeta('client')).toBeNull()
  })

  it('closes pause, fatigue and budget items for this client, keeping the live ids', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 2 })
    const live = { ads: new Set(['a1']), adsets: new Set(['s1']), campaigns: new Set(['c1']) }
    expect(await closeOffRecommendations('client', live)).toBe(6)
    expect(query.mock.calls.map((c) => c[1])).toEqual([['client', ['a1']], ['client', ['a1']], ['client', ['s1', 'c1']]])
    for (const c of query.mock.calls) expect(c[0]).toContain("status = 'expired'")
  })
})
