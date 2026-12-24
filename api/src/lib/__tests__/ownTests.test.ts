import { describe, expect, it } from 'vitest'
import { aggregateOwnAds, decodeOwnAction, judgeOwnAds, ownActedMessage, ownResultBlocks, type OwnRow } from '../creativeTesting/ownTests'
import { RULE_DEFAULTS } from '../rulebook/defaults'
import type { DailyAdRow } from '../metrics/adStats'

const row = (p: Partial<DailyAdRow>): DailyAdRow => ({
  date: '2026-12-18', platform: 'facebook_ads', campaignId: 'C1', campaignName: 'BlackB4U_TOF_TESTING', adsetId: 'S1', adsetName: 'set',
  adId: 'A1', adName: 'ad_one', spend: 0, impressions: 0, linkClicks: 0, addToCarts: 0, frequency: null, frequency7d: null, linkCtr: null,
  linkCtr7d: null, metaPurchases: 0, metaRevenue: 0, metaWindowKnown: true, kadoPurchases: 0, kadoRevenue: 0,
  ...p,
} as DailyAdRow)

const TODAY = '2026-12-23'
const bar = { targetCpa: 20, targetRoas: null, source: 'kado' as const, settings: RULE_DEFAULTS, today: TODAY }

describe('aggregateOwnAds', () => {
  it('keeps only the picked campaigns, on the decision source, with the last 3 days', () => {
    const rows = [
      row({ date: '2026-12-18', spend: 30, impressions: 3000, linkClicks: 60, kadoPurchases: 2, kadoRevenue: 100, metaPurchases: 1, metaRevenue: 50 }),
      row({ date: '2026-12-21', spend: 20, impressions: 2000, linkClicks: 40, kadoPurchases: 1, kadoRevenue: 50 }),
      row({ date: '2026-12-21', campaignId: 'OTHER', adId: 'A9', spend: 99 }),
      row({ date: '2026-12-21', adId: null, kadoPurchases: 5 }),
    ]
    const [a, ...rest] = aggregateOwnAds(rows, new Set(['C1']), 'kado', TODAY)
    expect(rest).toHaveLength(0)
    expect(a).toMatchObject({ adId: 'A1', spend: 50, purchases: 3, revenue: 150, otherPurchases: 1, firstSpend: '2026-12-18', lastSpend: '2026-12-21' })
    expect(a.recent).toEqual({ spend: 20, purchases: 1, revenue: 50 })
    const meta = aggregateOwnAds(rows, new Set(['C1']), 'meta', TODAY)[0]
    expect(meta.purchases).toBe(1)
    expect(meta.otherPurchases).toBe(3)
  })
})

describe('judgeOwnAds', () => {
  const ad = (p: Partial<ReturnType<typeof aggregateOwnAds>[number]>) => ({
    adId: 'A1', campaignId: 'C1', adName: 'ad_one', adsetName: 'set', firstSpend: '2026-12-18', lastSpend: '2026-12-22',
    spend: 0, impressions: 10000, linkClicks: 150, addToCarts: 5, purchases: 0, revenue: 0, otherPurchases: 0, otherRevenue: 0,
    recent: { spend: 0, purchases: 0, revenue: 0 }, ...p,
  })

  it('calls a winner at 2x target CPA with 3+ purchases on target', () => {
    const [j] = judgeOwnAds([ad({ spend: 60, purchases: 4, revenue: 240, recent: { spend: 10, purchases: 1, revenue: 60 } })], new Map(), bar)
    expect(j.decision.verdict).toBe('winner')
  })

  it('kills 2x target CPA with no sales after 72 hours', () => {
    const [j] = judgeOwnAds([ad({ spend: 45, purchases: 0, addToCarts: 2 })], new Map(), bar)
    expect(j.decision.verdict).toBe('kill')
  })

  it('waits under 1x target CPA, and calls it unread after 7 days', () => {
    expect(judgeOwnAds([ad({ spend: 5, firstSpend: '2026-12-21' })], new Map(), bar)[0].decision.verdict).toBe('pending')
    expect(judgeOwnAds([ad({ spend: 5, firstSpend: '2026-12-10' })], new Map(), bar)[0].decision.verdict).toBe('unread')
  })

  it('skips ads with no spend in the last 2 days (turned off by hand)', () => {
    expect(judgeOwnAds([ad({ spend: 45, lastSpend: '2026-12-19' })], new Map(), bar)).toHaveLength(0)
  })
})

describe('Slack post and buttons', () => {
  const rows: OwnRow[] = [
    { id: '11111111-1111-4111-8111-111111111111', meta_ad_id: 'A1', ad_name: 'win_ad', adset_name: 'set', result: 'winner', result_reason: 'CPA $15.' },
    { id: '22222222-2222-4222-8222-222222222222', meta_ad_id: 'A2', ad_name: 'lose_ad', adset_name: 'set', result: 'killed', result_reason: 'No sales.' },
    { id: '33333333-3333-4333-8333-333333333333', meta_ad_id: 'A3', ad_name: 'watch_ad', adset_name: null, result: 'watch', result_reason: 'Close.' },
  ]

  it('has Graduate for winners, Turn off for losers, and a watch list', () => {
    const blocks = ownResultBlocks('BlackB4U', rows, null) as { type: string; block_id?: string; elements?: { action_id?: string }[]; text?: { text: string } }[]
    const actions = blocks.filter((b) => b.type === 'actions').map((b) => b.elements![0].action_id)
    expect(actions).toEqual([`otc:grad:${rows[0].id}`, `otc:off:${rows[1].id}`])
    const text = JSON.stringify(blocks)
    expect(text).toContain('makes the SCALE campaign with the first winner')
    expect(text).toContain('watch_ad')
    expect(text).not.toMatch(/[–—]/)
  })

  it('decodes only its own action ids', () => {
    expect(decodeOwnAction(`otc:grad:${rows[0].id}`)).toEqual({ kind: 'grad', id: rows[0].id })
    expect(decodeOwnAction(`otc:off:${rows[1].id}`)).toEqual({ kind: 'off', id: rows[1].id })
    expect(decodeOwnAction('otc:delete:x')).toBeNull()
    expect(decodeOwnAction(`ctg:graduate:${rows[0].id}`)).toBeNull()
  })

  it('replaces only the clicked ad button with a line', () => {
    const blocks = ownResultBlocks('BlackB4U', rows, null) as { block_id?: string }[]
    const out = ownActedMessage({ text: 't', blocks }, rows[1].id, 'turned off') as { blocks: { type: string; block_id?: string }[] }
    expect(out.blocks.find((b) => b.block_id === `otc_${rows[1].id}`)?.type).toBe('context')
    expect(out.blocks.find((b) => b.block_id === `otc_${rows[0].id}`)?.type).toBe('actions')
  })
})

describe('rulebook leaves own test campaigns out', () => {
  it('buildEntities skips picked campaign ids like TEST_ ones', async () => {
    const { buildEntities } = await import('../rulebook/evaluate')
    const rows = [
      row({ date: '2026-12-20', campaignId: 'C1', campaignName: 'BlackB4U_TOF_TESTING', adId: 'A1', spend: 10 }),
      row({ date: '2026-12-20', campaignId: 'C2', campaignName: 'Main Campaign (TOF)', adsetId: 'S2', adId: 'A2', spend: 10 }),
    ]
    const input = { today: TODAY, settings: { settledLagDays: 1 }, rows, meta: { liveAds: null, liveAdsets: null, learning: new Map(), campaignBudgets: new Map() }, budgetChanges: new Map() }
    const all = buildEntities(input as never)
    expect(all.ads.map((a) => a.id).sort()).toEqual(['A1', 'A2'])
    const skipped = buildEntities({ ...input, ownTestCampaignIds: new Set(['C1']) } as never)
    expect(skipped.ads.map((a) => a.id)).toEqual(['A2'])
  })

  it('withoutTestCampaigns takes own test campaigns out of the account totals', async () => {
    const { withoutTestCampaigns } = await import('../rulebook/target')
    const all = { spend: 100, kadoPurchases: 10, kadoRevenue: 500, metaPurchases: 8, metaRevenue: 400 }
    const camps = [{ id: 'C1', name: 'BlackB4U_TOF_TESTING', campaignName: 'BlackB4U_TOF_TESTING', spend: 30, kadoPurchases: 2, kadoRevenue: 100, metaPurchases: 1, metaRevenue: 50 }]
    expect(withoutTestCampaigns(all as never, camps).spend).toBe(100)
    expect(withoutTestCampaigns(all as never, camps, new Set(['C1'])).spend).toBe(70)
  })
})
