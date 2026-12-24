import { describe, expect, it } from 'vitest'
import { decodeScaleAction, liveLimit, planChecks, scaleActedMessage, scaleCheckBlocks, weakestOlder, type SetStats } from '../creativeTesting/scaleCheck'
import { newWinnerMinSpend, winnerAdsetLabel } from '../creativeTesting/results'

const set = (p: Partial<SetStats>): SetStats => ({
  id: '11111111-1111-4111-8111-111111111111', metaAdsetId: 'S1', name: 'WIN_COLD_261201_Old', builtOn: '2026-12-01', ageDays: 22,
  minSpend: null, minSpendOn: false, spend: 0, purchases: 0, spend7: 0, purchases7: 0, ...p,
})
const opts = (p: Partial<Parameters<typeof planChecks>[1]> = {}) => ({
  targetCpa: 30, campaignDaily: 100, campaignSpend7: 700, campaignPurchases7: 25, done: () => false, weekKey: '2026W52', ...p,
})

describe('winner ad sets', () => {
  it('one ad set per winner, named by date and ad', () => {
    expect(winnerAdsetLabel('COLD', '2026-12-23', 'delta_sigma_theta_history_erased_test')).toBe('WIN_COLD_261223_Delta_Sigma_Theta_History_Erased_Test')
  })
  it('minimum spend: 20% of the campaign budget, all minimums under 60%', () => {
    expect(newWinnerMinSpend(100, 0)).toBe(20)
    expect(newWinnerMinSpend(100, 50)).toBe(10)
    expect(newWinnerMinSpend(100, 60)).toBeNull()
    expect(newWinnerMinSpend(null, 0)).toBeNull()
  })
})

describe('SCALE check', () => {
  it('the budget carries budget / target CPA ad sets, between 2 and 10', () => {
    expect(liveLimit(100, 30)).toBe(3)
    expect(liveLimit(20, 30)).toBe(2)
    expect(liveLimit(400, 30)).toBe(10)
    expect(liveLimit(300, 30)).toBe(10)
    expect(liveLimit(150, 30)).toBe(5)
  })

  it('weakest older: highest 7-day CPA, no sales with spend is worst, new ones left out', () => {
    const a = set({ id: 'a', spend7: 100, purchases7: 4 })
    const b = set({ id: 'b', spend7: 50, purchases7: 0 })
    const c = set({ id: 'c', ageDays: 3, spend7: 90, purchases7: 0 })
    expect(weakestOlder([a, b, c])?.id).toBe('b')
  })

  it('day 4: starved while the campaign is on target means leave it', () => {
    const fresh = set({ id: '22222222-2222-4222-8222-222222222222', name: 'WIN_New', ageDays: 4, spend: 30, purchases: 1, minSpend: 20, minSpendOn: true })
    const old = set({ spend7: 600, purchases7: 24 })
    const { items } = planChecks([old, fresh], opts())
    expect(items).toHaveLength(1)
    expect(items[0].kind).toBe('day4')
    expect(items[0].offer).toBeNull()
    expect(items[0].text).toContain('Leave it')
  })

  it('day 4: starved and an older one below target offers to turn the older one off', () => {
    const fresh = set({ id: '22222222-2222-4222-8222-222222222222', name: 'WIN_New', ageDays: 5, spend: 20 })
    const old = set({ spend7: 600, purchases7: 10 })
    const { items } = planChecks([old, fresh], opts({ campaignPurchases7: 10 }))
    expect(items[0].offer?.id).toBe(old.id)
  })

  it('day 7: on target keeps it; no sales after 2x target CPA offers Turn off', () => {
    const good = set({ id: 'g', name: 'WIN_Good', ageDays: 7, spend: 90, purchases: 4 })
    const bad = set({ id: 'b', name: 'WIN_Bad', ageDays: 8, spend: 70, purchases: 0 })
    const { items } = planChecks([good, bad], opts())
    const g = items.find((i) => i.kind === 'day7' && i.set.id === 'g')!
    const b = items.find((i) => i.kind === 'day7' && i.set.id === 'b')!
    expect(g.offer).toBeNull()
    expect(g.text).toContain('Keep it')
    expect(b.offer?.id).toBe('b')
  })

  it('over the limit offers the weakest older one, once per week and count', () => {
    const sets = [1, 2, 3, 4].map((n) => set({ id: `s${n}`, name: `WIN_${n}`, spend7: 100, purchases7: n }))
    const { items, limit } = planChecks(sets, opts())
    expect(limit).toBe(3)
    const over = items.find((i) => i.kind === 'over')!
    expect(over.offer?.id).toBe('s1')
    expect(planChecks(sets, opts({ done: (k) => k.startsWith('scale_over') })).items.find((i) => i.kind === 'over')).toBeUndefined()
  })

  it('buttons: one per ad set, only its own ids, replaced after a click', () => {
    const fresh = set({ id: '22222222-2222-4222-8222-222222222222', name: 'WIN_Bad', ageDays: 8, spend: 70 })
    const { items } = planChecks([fresh], opts())
    const blocks = scaleCheckBlocks('NBB', items, 3, 1, []) as { type: string; block_id?: string; elements?: { action_id?: string }[] }[]
    const actions = blocks.filter((b) => b.type === 'actions')
    expect(actions).toHaveLength(1)
    expect(decodeScaleAction(actions[0].elements![0].action_id!)).toBe(fresh.id)
    expect(decodeScaleAction('scl:delete:x')).toBeNull()
    const after = scaleActedMessage({ blocks }, fresh.id, 'off') as { blocks: { type: string; block_id?: string }[] }
    expect(after.blocks.find((b) => b.block_id === `scl_${fresh.id}`)?.type).toBe('context')
    expect(JSON.stringify(blocks)).not.toMatch(/[–—]/)
  })
})
