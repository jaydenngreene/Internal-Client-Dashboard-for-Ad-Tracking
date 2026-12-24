import { describe, expect, it, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn().mockResolvedValue({ rows: [] }) } }))

import {
  accountDays,
  baselineBand,
  bandFor,
  DayTotals,
  driverSplit,
  evaluateSpikeFlags,
  flagText,
  formatSpikePost,
  hasVolume,
  judge,
  mad,
  median,
  patternHits,
  postLines,
  salesDrop,
  sendSpikeFlags,
  SendDeps,
  SPIKE,
  SpikeFlag,
  spikeKind,
  spikePeriod,
  Sum,
  trackingCheck,
} from '../spikeFlags'
import type { DailyAdRow } from '../metrics/adStats'
import { addDays } from '../metrics/etDate'

const Y = '2026-12-22' // yesterday
const TODAY = '2026-12-23'

/** A normal day: $1,000 spend, 50k impressions ($20 CPM), 1% CTR, 4% CVR = 20 purchases ($50 CPA), $2,000 revenue (2.0x). */
const day = (date: string, over: Partial<DayTotals> = {}): DayTotals => ({
  date,
  spend: 1000,
  impressions: 50000,
  linkClicks: 500,
  purchases: 20,
  revenue: 2000,
  kadoPurchases: 20,
  metaPurchases: 25,
  ...over,
})

/** 21 days ending yesterday, with a little day-to-day wobble. */
function history(over: Record<string, Partial<DayTotals>> = {}): DayTotals[] {
  const out: DayTotals[] = []
  for (let i = 20; i >= 0; i--) {
    const d = addDays(Y, -i)
    const wobble = i % 2 === 0 ? 1.04 : 0.96
    out.push(day(d, { spend: 1000 * wobble, ...over[d] }))
  }
  return out
}

const opts = { targetCpa: 50, purchaseBased: true }
const sum = (over: Partial<Sum> = {}): Sum => {
  const { date: _d, ...s } = day(Y, over)
  return s
}

describe('band math', () => {
  it('median and MAD', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([4, 1, 2, 3])).toBe(2.5)
    expect(mad([1, 2, 3, 4, 100])).toBe(1) // one wild day barely moves it
  })

  it('needs 7 baseline days', () => {
    expect(baselineBand([1, 2, 3, 4, 5, 6])).toBeNull()
    expect(baselineBand([1, 2, 3, 4, 5, 6, 7])).not.toBeNull()
  })

  it('spread is MAD x 1.4826, floored at 5% of the median', () => {
    const b = baselineBand([8, 9, 10, 10, 10, 11, 12])!
    expect(b.median).toBe(10)
    expect(b.spread).toBeCloseTo(1 * SPIKE.madToSd, 6)
    const flat = baselineBand([10, 10, 10, 10, 10, 10, 10])!
    expect(flat.spread).toBeCloseTo(0.5, 6)
  })

  it('CPA band works on purchases per $1,000, so a no-purchase day counts as 0', () => {
    const base = history().slice(0, 14)
    base[0] = { ...base[0], purchases: 0 }
    const b = bandFor('cpa', base)!
    expect(b.days).toBe(14)
    expect(b.median).toBeGreaterThan(15)
  })
})

describe('judge', () => {
  const base = history().slice(0, 14)
  it('flags a big move outside the band', () => {
    const j = judge('cpa', sum({ purchases: 12 }), bandFor('cpa', base), 50)!
    expect(j.current).toBeCloseTo(1000 / 12, 6)
    expect(j.changePct).toBeGreaterThan(0.4)
    expect(j.flagged).toBe(true)
  })

  it('a move under the percent bar does not flag, even outside the band', () => {
    const j = judge('cpa', sum({ purchases: 16 }), bandFor('cpa', base), 50)! // CPA +25%
    expect(j.bandBreak).toBe(true)
    expect(j.pctBreak).toBe(false)
    expect(j.flagged).toBe(false)
  })

  it('a noisy account needs more than the percent bar', () => {
    const noisy = base.map((d, i) => ({ ...d, purchases: i % 2 ? 8 : 32 }))
    const j = judge('cpa', sum({ purchases: 11 }), bandFor('cpa', noisy), 50)!
    expect(j.pctBreak).toBe(true)
    expect(j.bandBreak).toBe(false)
    expect(j.flagged).toBe(false)
  })

  it('ROAS down and CPM up', () => {
    expect(judge('roas', sum({ revenue: 1300 }), bandFor('roas', base), 50)!.flagged).toBe(true)
    expect(judge('roas', sum({ revenue: 1500 }), bandFor('roas', base), 50)!.flagged).toBe(false) // -25%
    expect(judge('cpm', sum({ impressions: 35000 }), bandFor('cpm', base), 50)!.flagged).toBe(true) // ~$28.6 vs ~$20
    expect(judge('cpm', sum({ impressions: 40000 }), bandFor('cpm', base), 50)!.flagged).toBe(false) // +25%
  })

  it('no band, no judgement', () => {
    expect(judge('cpa', sum({ purchases: 5 }), null, 50)).toBeNull()
  })
})

describe('minimum volume', () => {
  it('CPA and ROAS need 3 purchases and 2x the target CPA in spend', () => {
    expect(hasVolume('cpa', sum({ purchases: 2 }), 50)).toBe(false)
    expect(hasVolume('roas', sum({ purchases: 3, spend: 99 }), 50)).toBe(false)
    expect(hasVolume('roas', sum({ purchases: 3, spend: 100 }), 50)).toBe(true)
    expect(hasVolume('cpa', sum({ purchases: 3, spend: 10 }), null)).toBe(true) // no target: purchases only
  })

  it('CPM needs impressions and spend', () => {
    expect(hasVolume('cpm', sum({ impressions: 1999 }), 50)).toBe(false)
    expect(hasVolume('cpm', sum({ spend: 49 }), 50)).toBe(false)
    expect(hasVolume('cpm', sum(), 50)).toBe(true)
  })

  it('a low-volume window is skipped, however bad', () => {
    const days = history({ [Y]: { purchases: 2 } })
    expect(evaluateSpikeFlags(days, Y, opts).filter((f) => f.metric === 'cpa' && f.windowLabel === 'yesterday')).toEqual([])
  })
})

describe('evaluateSpikeFlags', () => {
  it('a normal account flags nothing', () => {
    expect(evaluateSpikeFlags(history(), Y, opts)).toEqual([])
  })

  it('yesterday spike, with the cause and the 3-day number when both flag', () => {
    const bad = { purchases: 10, kadoPurchases: 10, metaPurchases: 12, linkClicks: 500 }
    const days = history({ [Y]: bad, [addDays(Y, -1)]: bad, [addDays(Y, -2)]: bad })
    const f = evaluateSpikeFlags(days, Y, opts).find((x) => x.metric === 'cpa' && x.kind === 'spike')!
    expect(f.windowLabel).toBe('yesterday')
    expect(f.alsoSustained?.flagged).toBe(true)
    expect(f.driver?.driver).toBe('cvr')
    expect(f.tracking).toBeNull()
  })

  it('a sustained move flags on the last 3 days when yesterday alone does not', () => {
    const bad = { purchases: 12, kadoPurchases: 12, metaPurchases: 15 }
    const days = history({ [Y]: { purchases: 15, kadoPurchases: 15 }, [addDays(Y, -1)]: bad, [addDays(Y, -2)]: { ...bad, purchases: 10, kadoPurchases: 10 } })
    const f = evaluateSpikeFlags(days, Y, opts).find((x) => x.metric === 'cpa' && x.kind === 'spike')!
    expect(f.windowLabel).toBe('last 3 days')
  })

  it('lead clients get CPM only', () => {
    const days = history({ [Y]: { purchases: 5, impressions: 30000 } })
    const flags = evaluateSpikeFlags(days, Y, { targetCpa: 50, purchaseBased: false })
    expect(flags.map((f) => f.metric)).toEqual(['cpm'])
  })
})

describe('pattern rule', () => {
  const cpmUp = { impressions: 33000 }
  it('3 of the last 7 days outside the band is "keeps spiking"', () => {
    const days = history({ [addDays(Y, -6)]: cpmUp, [addDays(Y, -4)]: cpmUp, [addDays(Y, -2)]: cpmUp })
    expect(patternHits('cpm', days, Y, opts).hits.map((d) => d.date)).toEqual([addDays(Y, -6), addDays(Y, -4), addDays(Y, -2)])
    const f = evaluateSpikeFlags(days, Y, opts).find((x) => x.kind === 'pattern')!
    expect(f.metric).toBe('cpm')
    expect(f.hits).toBe(3)
    expect(f.windowLabel).toBe('3 of the last 7 days')
  })

  it('2 days is not a pattern', () => {
    const days = history({ [addDays(Y, -6)]: cpmUp, [addDays(Y, -4)]: cpmUp })
    expect(evaluateSpikeFlags(days, Y, opts).filter((x) => x.kind === 'pattern')).toEqual([])
  })

  it('the baseline is the 14 days before the 7, so the bad run is not its own normal', () => {
    const p = patternHits('cpm', history(), Y, opts)
    expect(p.baseline[0].date).toBe(addDays(Y, -20))
    expect(p.baseline.at(-1)!.date).toBe(addDays(Y, -7))
  })
})

describe('driver split', () => {
  const base = sum()
  it('CPA: picks the part that moved most', () => {
    expect(driverSplit('cpa', sum({ impressions: 30000, linkClicks: 300 }), base)!.driver).toBe('cpm') // CPM up, CTR same
    expect(driverSplit('cpa', sum({ linkClicks: 250 }), base)!.driver).toBe('ctr')
    expect(driverSplit('cpa', sum({ purchases: 10 }), base)!.driver).toBe('cvr')
  })

  it('ROAS: order value counts too', () => {
    const d = driverSplit('roas', sum({ revenue: 1200 }), base)!
    expect(d.driver).toBe('aov')
    expect(d.now).toBe(60)
    expect(d.was).toBe(100)
  })

  it('no clicks: CTR and CVR are left out', () => {
    expect(driverSplit('cpa', sum({ linkClicks: 0, impressions: 30000 }), sum({ linkClicks: 0 }))!.driver).toBe('cpm')
  })
})

describe('tracking check', () => {
  const base = sum({ kadoPurchases: 80, metaPurchases: 100 }) // Kado usually sees 80%
  it('Kado and Meta split apart vs normal', () => {
    expect(trackingCheck(sum({ kadoPurchases: 2, metaPurchases: 10 }), base)).toEqual({ kado: 2, meta: 10, usualShare: 0.8 })
    expect(trackingCheck(sum({ kadoPurchases: 0, metaPurchases: 6 }), base)).not.toBeNull()
  })

  it('normal agreement is fine', () => {
    expect(trackingCheck(sum({ kadoPurchases: 7, metaPurchases: 10 }), base)).toBeNull()
  })

  it('too few purchases or no baseline to compare', () => {
    expect(trackingCheck(sum({ kadoPurchases: 0, metaPurchases: 2 }), base)).toBeNull()
    expect(trackingCheck(sum({ kadoPurchases: 1, metaPurchases: 9 }), sum({ kadoPurchases: 0, metaPurchases: 50 }))).toBeNull()
  })
})

describe('accountDays', () => {
  const r = (over: Partial<DailyAdRow>): DailyAdRow => ({
    date: Y,
    platform: 'facebook_ads',
    campaignId: 'c1',
    campaignName: 'Prospecting',
    adsetId: 's1',
    adsetName: null,
    adId: 'a1',
    adName: null,
    spend: 100,
    impressions: 1000,
    linkClicks: 10,
    addToCarts: 0,
    frequency: null,
    frequency7d: null,
    linkCtr: null,
    linkCtr7d: null,
    metaPurchases: 3,
    metaRevenue: 300,
    metaWindowKnown: true,
    kadoPurchases: 2,
    kadoRevenue: 200,
    ...over,
  })

  it('leaves out TEST_ campaigns (Kado-only rows by id), own tests and other platforms; uses the decision source', () => {
    const rows = [
      r({}),
      r({ campaignId: 't1', campaignName: 'TEST_COLD_1' }),
      r({ campaignId: 't1', campaignName: null, adId: null, spend: 0, kadoPurchases: 5 }),
      r({ campaignId: 'own1', campaignName: 'Hand built test' }),
      r({ platform: 'google_ads', campaignId: 'g1' }),
    ]
    const [kado] = accountDays(rows, 'kado', new Set(['own1']))
    expect(kado).toMatchObject({ spend: 100, purchases: 2, revenue: 200, kadoPurchases: 2, metaPurchases: 3 })
    const [meta] = accountDays(rows, 'meta', new Set(['own1']))
    expect(meta).toMatchObject({ purchases: 3, revenue: 300 })
  })
})

// ---------- text ----------

const DASHES = /[\u2012\u2013\u2014\u2015\u2212]/

const cpaFlag: SpikeFlag = {
  metric: 'cpa',
  kind: 'spike',
  windowLabel: 'yesterday',
  current: 62,
  normal: 40,
  changePct: 0.55,
  swingPct: 0.12,
  driver: { driver: 'cvr', now: 0.021, was: 0.034 },
  tracking: null,
}
const cpmPattern: SpikeFlag = {
  metric: 'cpm',
  kind: 'pattern',
  windowLabel: '4 of the last 7 days',
  current: 27.4,
  normal: 19.1,
  changePct: 0.43,
  swingPct: 0.08,
  driver: { driver: 'cpm', now: 27.4, was: 19.1 },
  tracking: null,
  hits: 4,
}
const roasTracking: SpikeFlag = {
  metric: 'roas',
  kind: 'spike',
  windowLabel: 'yesterday',
  current: 1.1,
  normal: 2.3,
  changePct: -0.52,
  swingPct: 0.1,
  driver: { driver: 'cvr', now: 0.01, was: 0.03 },
  tracking: { kado: 2, meta: 11, usualShare: 0.82 },
}

describe('Slack text', () => {
  it('says what moved, by how much vs normal, the likely cause and what to check', () => {
    const t = flagText(cpaFlag, 'kado')
    expect(t.headline).toBe('CPA up 55%')
    expect(t.detail).toBe(
      '$62.00 yesterday vs $40.00 normal (usual daily swing about 12%). Likely cause: conversion rate (purchases per click) fell to 2.1% from 3.4%. Check next: the landing page, checkout, offer and stock. On Kado numbers.'
    )
  })

  it('pattern line', () => {
    const t = flagText(cpmPattern, 'kado')
    expect(t.headline).toBe('CPM keeps spiking')
    expect(t.detail).toContain('outside its normal range on 4 of the last 7 days')
    expect(t.detail).toContain('Check next: audience size, frequency')
  })

  it('tracking: says it may be tracking, not performance', () => {
    const t = flagText(roasTracking, 'meta')
    expect(t.headline).toBe('ROAS down 52%')
    expect(t.detail).toContain('Kado counted 2 purchases and Meta 11')
    expect(t.detail).toContain('may be tracking, not performance')
    expect(t.detail).not.toContain('Likely cause')
  })

  it('a spike and a pattern on one metric become one line', () => {
    const lines = postLines([cpaFlag, { ...cpaFlag, kind: 'pattern', windowLabel: '3 of the last 7 days', hits: 3 }], 'kado')
    expect(lines).toHaveLength(1)
    expect(lines[0].detail).toContain('It has been outside its normal range on 3 of the last 7 days.')
  })

  it('one post, team only, no em or en dashes anywhere', () => {
    const m = formatSpikePost('OKO', Y, postLines([cpaFlag, roasTracking, cpmPattern], 'kado'))
    expect(m.title).toBe('*OKO: performance flags for Tue, Dec 22*  _(team only)_')
    expect(m.body.split('\n\n')).toHaveLength(4)
    expect(m.title + m.body).not.toMatch(DASHES)
    for (const f of [cpaFlag, roasTracking, cpmPattern]) {
      const t = flagText(f, 'meta')
      expect(t.headline + t.detail).not.toMatch(DASHES)
    }
  })

  it('the source file has no em or en dashes', async () => {
    const { readFileSync } = await import('fs')
    const { join } = await import('path')
    expect(readFileSync(join(__dirname, '..', 'spikeFlags.ts'), 'utf8')).not.toMatch(DASHES)
  })
})

// ---------- delivery ----------

function fakeDeps(over: Partial<SendDeps> = {}) {
  const claimed = new Set<string>()
  const posts: { title: string; body: string }[] = []
  const deps: SendDeps = {
    claim: async (_c, kind, period) => {
      const k = `${kind}@${period}`
      if (claimed.has(k)) return false
      claimed.add(k)
      return true
    },
    release: async (_c, kind, period) => {
      claimed.delete(`${kind}@${period}`)
    },
    cpmJumpPosted: async () => false,
    post: async (title, body) => {
      posts.push({ title, body })
    },
    ...over,
  }
  return { deps, claimed, posts }
}

describe('sendSpikeFlags', () => {
  it('keys: spikes per metric per day judged, patterns per metric per week', () => {
    expect(spikeKind(cpaFlag)).toBe('spike:cpa')
    expect(spikePeriod(cpaFlag, Y, TODAY)).toBe(Y)
    expect(spikeKind(cpmPattern)).toBe('spike_pattern:cpm')
    expect(spikePeriod(cpmPattern, Y, TODAY)).toBe('2026-12-21')
  })

  it('posts once, and a rerun the same day posts nothing', async () => {
    const { deps, posts } = fakeDeps()
    expect(await sendSpikeFlags('c', 'OKO', [cpaFlag, cpmPattern], 'kado', Y, TODAY, deps)).toBe(1)
    expect(await sendSpikeFlags('c', 'OKO', [cpaFlag, cpmPattern], 'kado', Y, TODAY, deps)).toBe(0)
    expect(posts).toHaveLength(1)
  })

  it('one post per client per day even when a new metric flags later', async () => {
    const { deps, posts, claimed } = fakeDeps()
    await sendSpikeFlags('c', 'OKO', [cpaFlag], 'kado', Y, TODAY, deps)
    expect(await sendSpikeFlags('c', 'OKO', [roasTracking], 'kado', Y, TODAY, deps)).toBe(0)
    expect(posts).toHaveLength(1)
    expect(claimed.has(`spike:roas@${Y}`)).toBe(false) // released, not marked as shown
  })

  it('CPM stays off Slack when the weekly cpm_jump already posted', async () => {
    const { deps, posts } = fakeDeps({ cpmJumpPosted: async () => true })
    expect(await sendSpikeFlags('c', 'OKO', [cpmPattern], 'kado', Y, TODAY, deps)).toBe(0)
    expect(await sendSpikeFlags('c', 'OKO', [cpaFlag, cpmPattern], 'kado', Y, TODAY, deps)).toBe(1)
    expect(posts[0].body).not.toContain('CPM')
  })

  it('a failed post releases every claim so tomorrow can try again', async () => {
    const { deps, claimed } = fakeDeps({
      post: async () => {
        throw new Error('slack down')
      },
    })
    await expect(sendSpikeFlags('c', 'OKO', [cpaFlag], 'kado', Y, TODAY, deps)).rejects.toThrow('slack down')
    expect(claimed.size).toBe(0)
  })
})

// ---------- sales dropped ----------


describe('sales dropped', () => {
  const base = history().slice(0, 14) // $50 baseline CPA, about 20 purchases on $1,000

  it('fires when real spend brings under 35% of the expected purchases', () => {
    expect(salesDrop(sum({ purchases: 1 }), base, 50)).toMatchObject({ purchases: 1, spend: 1000 })
    expect(salesDrop(sum({ purchases: 0 }), base, 50)!.expected).toBeCloseTo(20, 0)
    expect(salesDrop(sum({ purchases: 6 }), base, 50)).not.toBeNull() // 30%
    expect(salesDrop(sum({ purchases: 8 }), base, 50)).toBeNull() // 40%
  })

  it('needs spend of 1x the target CPA, and 3+ expected purchases', () => {
    expect(salesDrop(sum({ spend: 40, purchases: 0 }), base, 50)).toBeNull() // under the target CPA
    expect(salesDrop(sum({ spend: 120, purchases: 0 }), base, 10)).toBeNull() // only 2.4 expected
    expect(salesDrop(sum({ spend: 160, purchases: 0 }), base, 10)).not.toBeNull() // 3.2 expected
    expect(salesDrop(sum({ spend: 40, purchases: 0 }), base, null)).toBeNull() // no target: baseline CPA ($50)
  })

  it('needs a baseline', () => {
    expect(salesDrop(sum({ purchases: 0 }), base.slice(0, 6), 50)).toBeNull()
  })

  it('yesterday: the flag, its cause, and no CPA line for the same day', () => {
    const days = history({ [Y]: { purchases: 6, kadoPurchases: 6, metaPurchases: 8 } })
    const flags = evaluateSpikeFlags(days, Y, opts)
    const s = flags.find((f) => f.metric === 'sales')!
    expect(s.windowLabel).toBe('yesterday')
    expect(s.driver?.driver).toBe('cvr')
    expect(s.tracking).toBeNull()
    expect(flags.filter((f) => f.metric === 'cpa' && f.kind === 'spike')).toEqual([])
  })

  it('a day with 0 purchases names conversion rate as the cause', () => {
    const days = history({ [Y]: { purchases: 0, kadoPurchases: 0, metaPurchases: 0 } })
    const s = evaluateSpikeFlags(days, Y, opts).find((f) => f.metric === 'sales')!
    expect(s.driver).toMatchObject({ driver: 'cvr', now: 0 })
    expect(flagText(s, 'kado').detail).toContain('Likely cause: conversion rate (purchases per click) fell to 0.0% from 4.0%.')
  })

  it('last 3 days: fires there, and the 3-day CPA line is dropped (yesterday CPA stays)', () => {
    const none = { purchases: 0, kadoPurchases: 0, metaPurchases: 0 }
    const days = history({ [Y]: { purchases: 8, kadoPurchases: 8, metaPurchases: 10 }, [addDays(Y, -1)]: none, [addDays(Y, -2)]: none })
    const flags = evaluateSpikeFlags(days, Y, opts)
    expect(flags.find((f) => f.metric === 'sales')!.windowLabel).toBe('last 3 days')
    const cpa = flags.filter((f) => f.metric === 'cpa' && f.kind === 'spike')
    expect(cpa.map((f) => f.windowLabel)).toEqual(['yesterday'])
    expect(cpa[0].alsoSustained).toBeNull()
  })

  it('tracking: 0 Kado purchases with normal Meta purchases says it may be tracking', () => {
    const days = history({ [Y]: { purchases: 0, kadoPurchases: 0, metaPurchases: 24 } })
    const s = evaluateSpikeFlags(days, Y, opts).find((f) => f.metric === 'sales')!
    expect(s.tracking).toEqual({ kado: 0, meta: 24, usualShare: 0.8 })
    const t = flagText(s, 'kado')
    expect(t.detail).toContain('Kado counted 0 purchases and Meta 24')
    expect(t.detail).toContain('may be tracking, not performance')
    expect(t.detail).not.toContain('Likely cause')
  })

  it('lead clients never get it', () => {
    const days = history({ [Y]: { purchases: 0 } })
    expect(evaluateSpikeFlags(days, Y, { targetCpa: 50, purchaseBased: false }).filter((f) => f.metric === 'sales')).toEqual([])
  })

  const salesFlag: SpikeFlag = {
    metric: 'sales',
    kind: 'spike',
    windowLabel: 'yesterday',
    current: 1,
    normal: 5.2,
    changePct: 1 / 5.2 - 1,
    swingPct: 0,
    driver: { driver: 'ctr', now: 0.004, was: 0.011 },
    tracking: null,
    spend: 180,
  }

  it('line text', () => {
    const t = flagText(salesFlag, 'kado')
    expect(t.headline).toBe('Sales dropped')
    expect(t.detail).toBe(
      '1 purchase on $180 yesterday, when about 5 were normal for that spend. Likely cause: click rate fell to 0.4% from 1.1%. Check next: creative fatigue and frequency, and rotate in fresh ads. On Kado numbers.'
    )
    const t3 = flagText({ ...salesFlag, windowLabel: 'last 3 days', current: 0, spend: 1500, normal: 15 }, 'meta')
    expect(t3.detail.startsWith('0 purchases on $1,500 over the last 3 days, when about 15 were normal for that spend.')).toBe(true)
    expect(t.headline + t.detail + t3.detail).not.toMatch(DASHES)
  })

  it('posts first, in the same single post, de-duped per day', async () => {
    const { deps, posts, claimed } = fakeDeps()
    expect(await sendSpikeFlags('c', 'OKO', [cpmPattern, salesFlag], 'kado', Y, TODAY, deps)).toBe(1)
    expect(posts).toHaveLength(1)
    expect(posts[0].body.startsWith('*Sales dropped*: 1 purchase on $180 yesterday')).toBe(true)
    expect(claimed.has(`spike:sales@${Y}`)).toBe(true)
    expect(await sendSpikeFlags('c', 'OKO', [salesFlag], 'kado', Y, TODAY, deps)).toBe(0)
    expect(posts).toHaveLength(1)
  })
})
