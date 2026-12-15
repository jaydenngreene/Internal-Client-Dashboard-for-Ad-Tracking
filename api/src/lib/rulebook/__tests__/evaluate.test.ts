import { beforeEach, describe, expect, it, vi } from 'vitest'

const q = vi.hoisted(() => vi.fn())
vi.mock('../../../db', () => ({ db: { query: q, connect: vi.fn() } }))

import { buildEntities, evaluateDay, judgeEntities, windowSpans, type EvalMeta } from '../evaluate'
import type { DailyAdRow } from '../../metrics/adStats'
import { requireTodaysVerdicts } from '../store'
import { chooseSource } from '../source'
import { judgeRaise } from '../rules/winner'
import { RULE_DEFAULTS } from '../defaults'
import { addDays } from '../../metrics/etDate'
import { ctx, entity, NOW, stats, target, TODAY } from '../__fixtures__'
import { rulebookLines } from '../../dailyBrief'
import { etMinutes, runRulebookEvaluate, trackingWarningText } from '../../../jobs/rulebookEvaluate/run'

const row = (date: string, o: Partial<DailyAdRow> = {}): DailyAdRow => ({
  date, platform: 'facebook_ads', campaignId: 'c1', campaignName: 'Prospecting', adsetId: 's1', adsetName: 'Broad', adId: 'a1', adName: 'UGC_1',
  spend: 10, impressions: 1000, linkClicks: 10, addToCarts: 1, frequency: 1.5, frequency7d: null, linkCtr: 1, linkCtr7d: null, metaPurchases: 0, metaRevenue: 0, metaWindowKnown: true,
  kadoPurchases: 0, kadoRevenue: 0, ...o,
})
const days = (n: number, o: Partial<DailyAdRow> = {}) => Array.from({ length: n }, (_, i) => row(addDays(TODAY, -1 - i), o))
const meta = (o: Partial<EvalMeta> = {}): EvalMeta => ({ liveAds: new Set(['a1', 'a2']), liveAdsets: new Set(['s1', 's2']), learning: new Map(), campaignBudgets: new Map([['c1', null]]), ...o })

describe('windows', () => {
  it('settled windows end 2 days ago, fresh ones yesterday', () => {
    const w = windowSpans(TODAY, 2)
    expect(w.settled7).toEqual({ from: '2026-12-06', to: '2026-12-12' })
    expect(w.settled14.from).toBe('2026-11-29')
    expect(w.fresh7).toEqual({ from: '2026-12-07', to: '2026-12-13' })
    expect(w.fresh3.from).toBe('2026-12-11')
    expect(w.prior7).toEqual({ from: '2026-11-30', to: '2026-12-06' })
  })
})

describe('buildEntities', () => {
  it('adds up each window per ad, ad set and campaign, and skips TEST_', () => {
    const rows = [...days(20), ...days(20, { campaignId: 't1', campaignName: 'TEST_COLD', adsetId: 'ts', adId: 'ta' })]
    const e = buildEntities({ today: TODAY, settings: { settledLagDays: 2 }, rows, meta: meta(), budgetChanges: new Map() })
    expect(e.ads.map((a) => a.id)).toEqual(['a1'])
    expect(e.ads[0].windows.settled7.spend).toBe(70)
    expect(e.ads[0].windows.settled14.spend).toBe(140)
    expect(e.ads[0].windows.fresh3.spend).toBe(30)
    expect(e.ads[0].firstSpendDate).toBe(addDays(TODAY, -20))
    expect(e.adsets[0]).toMatchObject({ id: 's1', name: 'Broad', campaignId: 'c1', live: true })
    expect(e.budgetLevel.get('c1')).toBe('adset')
  })
  it('without Meta, live means spent yesterday', () => {
    const rows = [...days(10), ...days(10, { adId: 'a2', adName: 'Old' }).slice(3)]
    const e = buildEntities({ today: TODAY, settings: { settledLagDays: 2 }, rows, meta: meta({ liveAds: null, liveAdsets: null }), budgetChanges: new Map() })
    expect(e.ads.find((a) => a.id === 'a1')!.live).toBe(true)
    expect(e.ads.find((a) => a.id === 'a2')!.live).toBe(false)
  })
})

describe('judgeEntities', () => {
  const run = (rows: DailyAdRow[], t = target()) =>
    evaluateDay({ today: TODAY, now: NOW, settings: RULE_DEFAULTS, fullSettings: RULE_DEFAULTS, rows, meta: meta(), budgetChanges: new Map(), target: t, source: 'kado', ecommerce: true })
  it('turns off an ad with no sales after 7 settled days and 2x target CPA', () => {
    const { verdicts } = run(days(20))
    expect(verdicts.find((v) => v.level === 'ad')).toMatchObject({ ruleId: 'ad_no_sales', action: 'turn_off', entityId: 'a1', campaignId: 'c1', adsetId: 's1' })
    expect(verdicts.find((v) => v.level === 'adset')?.action).toBe('cut')
  })
  it('a winner gets a winner verdict, and its ad set a raise (the hold does not block raises by default)', () => {
    const { verdicts } = run(days(20, { kadoPurchases: 1, kadoRevenue: 60, metaPurchases: 1, metaRevenue: 60 }))
    expect(verdicts.find((v) => v.level === 'ad')?.action).toBe('winner')
    expect(verdicts.find((v) => v.level === 'adset')?.action).toBe('raise')
    expect(verdicts.some((v) => v.action === 'hold')).toBe(false)
  })
  it('no target: one account verdict, nothing else', () => {
    const { verdicts } = run(days(20), { ...target(), cpa: null, roas: null })
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]).toMatchObject({ ruleId: 'no_target', entityId: '_account' })
  })
  it('judges the campaign, not its ad sets, when the campaign holds the budget', () => {
    const e = buildEntities({ today: TODAY, settings: { settledLagDays: 2 }, rows: days(20), meta: meta({ campaignBudgets: new Map([['c1', 100]]) }), budgetChanges: new Map() })
    const v = judgeEntities(e, ctx())
    expect(v.filter((x) => x.action === 'cut').map((x) => x.level)).toEqual(['campaign'])
  })
})

describe('decision B: holdBlocksRaises', () => {
  const held = entity({ windows: { settled7: stats({ spend: 300, purchases: 10, revenue: 900 }), fresh14: stats({ spend: 600, purchases: 20, revenue: 2400 }), fresh7: stats({ spend: 300, purchases: 10, revenue: 1200 }), fresh3: stats({ spend: 120, purchases: 4, revenue: 480 }) } })
  it('off (default): the hold only stops cuts, so the winner is raised', () => {
    expect(RULE_DEFAULTS.holdBlocksRaises).toBe(0)
    expect(judgeRaise(held, ctx({ ecommerce: true }))?.action).toBe('raise')
  })
  it('on: no raise, and a winner at or above target is never labeled held', () => {
    // Settled 7-day ROAS 3.0 = target: protected, so no raise, but not "held".
    expect(judgeRaise(held, ctx({ ecommerce: true, settings: { holdBlocksRaises: 1 } }))).toBeNull()
    // Not ecommerce: no hold rule, so the raise stands.
    expect(judgeRaise(held, ctx({ settings: { holdBlocksRaises: 1 } }))?.action).toBe('raise')
  })
})

describe('decision C: trackingCheckMinMetaPurchases', () => {
  it('3 (default): only switches to Meta when Meta has 3+ purchases in the 7 days', () => {
    expect(RULE_DEFAULTS.trackingCheckMinMetaPurchases).toBe(3)
    expect(chooseSource({ kadoPurchases: 0, metaPurchases: 2 }, RULE_DEFAULTS).source).toBe('kado')
    expect(chooseSource({ kadoPurchases: 0, metaPurchases: 2 }, RULE_DEFAULTS).reason).toContain('under the 3')
    expect(chooseSource({ kadoPurchases: 0, metaPurchases: 3 }, RULE_DEFAULTS).source).toBe('meta')
    expect(chooseSource({ kadoPurchases: 1, metaPurchases: 3 }, RULE_DEFAULTS).source).toBe('meta')
    expect(chooseSource({ kadoPurchases: 2, metaPurchases: 3 }, RULE_DEFAULTS).source).toBe('kado')
  })
  it('0: always checks, so one Meta purchase against none in Kado switches', () => {
    expect(chooseSource({ kadoPurchases: 0, metaPurchases: 1 }, { ...RULE_DEFAULTS, trackingCheckMinMetaPurchases: 0 }).source).toBe('meta')
  })
})

describe('fatigue frequency', () => {
  it('ads read Meta 7-day frequency: getAdDecisionStats on the fresh window, else the window end day', () => {
    const rows = days(20).map((r) => (r.date === addDays(TODAY, -1) ? { ...r, frequency7d: 3.4 } : r.date === addDays(TODAY, -8) ? { ...r, frequency7d: 2.1 } : r))
    const plain = buildEntities({ today: TODAY, settings: { settledLagDays: 2 }, rows, meta: meta(), budgetChanges: new Map() })
    expect(plain.ads[0].windows.fresh7.frequency7d).toBe(3.4)
    expect(plain.ads[0].windows.prior7!.frequency7d).toBe(2.1)
    const stats = buildEntities({ today: TODAY, settings: { settledLagDays: 2 }, rows, meta: meta({ adFrequency: new Map([['a1', 4.2]]) }), budgetChanges: new Map() })
    expect(stats.ads[0].windows.fresh7.frequency7d).toBe(4.2)
    // No Meta frequency: impression-weighted daily frequency.
    const none = buildEntities({ today: TODAY, settings: { settledLagDays: 2 }, rows: days(20), meta: meta(), budgetChanges: new Map() })
    expect(none.ads[0].windows.fresh7.frequency7d).toBe(1.5)
  })
})

describe('requireTodaysVerdicts', () => {
  beforeEach(() => q.mockReset())
  it('ok when today evaluated; waits then gives up with stale_verdicts', async () => {
    q.mockResolvedValueOnce({ rows: [{ status: 'ok' }] })
    expect(await requireTodaysVerdicts('c', { now: () => NOW })).toEqual({ ok: true, asOf: TODAY })
    q.mockResolvedValue({ rows: [] })
    let t = NOW.getTime()
    const sleep = vi.fn(async (ms: number) => { t += ms })
    const r = await requireTodaysVerdicts('c', { now: () => new Date(t), sleep })
    expect(r).toEqual({ ok: false, asOf: TODAY, reason: 'stale_verdicts' })
    expect(sleep).toHaveBeenCalledTimes(20)
  })
  it('gives up at once when today failed', async () => {
    q.mockResolvedValueOnce({ rows: [{ status: 'failed' }] })
    expect((await requireTodaysVerdicts('c', { now: () => NOW })).reason).toBe('evaluate_failed')
  })
})

describe('rulebook_evaluate guard', () => {
  it('waits for the ad cost sync, every 5 minutes, then runs', async () => {
    let t = new Date('2026-12-14T04:45:00-05:00').getTime()
    const done = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true)
    const run = vi.fn().mockResolvedValue('ran')
    expect(await runRulebookEvaluate({ now: () => new Date(t), sleep: async (ms) => { t += ms }, syncDone: done, run })).toBe('ran')
    expect(etMinutes(new Date(t))).toBe(4 * 60 + 55)
  })
  it('fails loudly at 5:30 AM ET without a sync', async () => {
    let t = new Date('2026-12-14T04:45:00-05:00').getTime()
    await expect(runRulebookEvaluate({ now: () => new Date(t), sleep: async (ms) => { t += ms }, syncDone: async () => false, run: vi.fn() })).rejects.toThrow(/5:30 AM ET/)
    expect(etMinutes(new Date(t))).toBeLessThanOrEqual(5 * 60 + 30)
  })
  it('tracking warning text names the source', () => {
    expect(trackingWarningText('meta', 'Kado tracked 30%.').body).toContain('Meta (7-day click + 1-day view)')
    expect(trackingWarningText('kado', 'Back at 80%.').title).toContain('back to normal')
  })
})

describe('brief lines', () => {
  it('source line always, warning on Meta, break-even note, stale verdicts', () => {
    const ok = rulebookLines({ source: 'kado', ratio: 0.9 }, { asOf: TODAY, target: { breakEvenKnown: true } }, TODAY)
    expect(ok.warning).toBeNull()
    expect(ok.lines).toEqual(['Decisions use Kado tracked (last paid click, 7 days); Meta (7-day click + 1-day view) shown beside.'])
    const bad = rulebookLines({ source: 'meta', ratio: 0.3 }, { asOf: '2026-12-13', target: { breakEvenKnown: false } }, TODAY)
    expect(bad.warning).toContain('30%')
    expect(bad.lines.join(' ')).toContain('Break-even unknown')
    expect(bad.lines.join(' ')).toContain('No rulebook verdicts for today yet (last 2026-12-13)')
  })
})
