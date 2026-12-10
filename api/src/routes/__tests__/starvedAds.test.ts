import { describe, expect, it, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn().mockResolvedValue({ rows: [{ config: { access_token: 't', ad_account_id: '1' } }] }) } }))
vi.mock('../../jobs/adCosts/facebook', () => ({
  fetchFacebookActiveAds: vi.fn().mockResolvedValue([
    { adId: 'a1', name: 'Winner', adsetId: 's1', adsetName: 'Set 1', createdTime: '2026-11-01T00:00:00Z' },
    { adId: 'a2', name: 'Starved', adsetId: 's1', adsetName: 'Set 1', createdTime: '2026-11-20T00:00:00Z' },
    { adId: 'a3', name: 'Too_New', adsetId: 's1', adsetName: 'Set 1', createdTime: '2026-12-08T00:00:00Z' },
    { adId: 'a4', name: 'Alone', adsetId: 's2', adsetName: 'Set 2', createdTime: '2026-11-01T00:00:00Z' },
    { adId: 'b1', name: 'Even_A', adsetId: 's3', adsetName: 'Set 3', createdTime: '2026-11-01T00:00:00Z' },
    { adId: 'b2', name: 'Even_B', adsetId: 's3', adsetName: 'Set 3', createdTime: '2026-11-01T00:00:00Z' },
  ]),
}))

import { starvedAds } from '../agents'

const perf = (spend: Record<string, number>) =>
  ({ ads: new Map(Object.entries(spend).map(([adId, s]) => [adId, { adId, adName: adId, spend: s }])) }) as never

describe('starved ads', () => {
  it('flags a live ad with almost no spend next to one taking it all', async () => {
    const out = await starvedAds('c1', perf({ a1: 180, a2: 1.5, b1: 40, b2: 35 }), '2026-12-09')
    expect(out.map((a) => a.name)).toEqual(['Starved'])
    expect(out[0]).toMatchObject({ adset: 'Set 1', spend7d: 1.5, adsetSpend7d: 181.5, takingSpend: { name: 'Winner', spend: 180 }, liveSince: '2026-11-20' })
  })
})
