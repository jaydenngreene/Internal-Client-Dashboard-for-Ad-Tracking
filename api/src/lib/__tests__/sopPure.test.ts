import { describe, expect, it, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn(async () => ({ rows: [] })), connect: vi.fn() } }))

import { checkBudgetChange, cooldownStatus, etLabel } from '../rulebook/cooldown'
import { formatChange } from '../changeLog'
import { diffBudgets } from '../budgetSnapshots'
import { breakoutCopyHeld, judgeBreakout } from '../rulebook/rules/breakout'
import { funnelAlerts, funnelTable, funnelTableText, type FunnelNumbers } from '../rulebook/rules/funnel'
import { auditRules, auditText, type MetaRule } from '../metaRulesAudit'
import { combineAmounts, combineConfirmText, moveFor } from '../llCombine'
import { freedLine, headroomLine, monthlyRaiseFor, pacingNote } from '../budgetAware'
import { annotate, budgetCardElements, budgetCardLines } from '../budgetCards'
import { decideHold, holdBlocks, type FollowupRow } from '../recFollowups'
import { decideCutFollowup, pauseCardBlocks, raiseBeforeCut, rollbackTo } from '../pauseOrRollback'
import type { SavedVerdict } from '../rulebook/store'
import { decodeSop, shiftSources } from '../sopActions'
import { breakoutBlocks, originalBlocks } from '../breakout'
import { headroom, RULE_DEFAULTS, judgeBudget, ruleName, type Verdict } from '../rulebook'
import { ctx, entity, stats, at, NOW, TODAY } from '../rulebook/__fixtures__'
import type { RecItem } from '../recActions'

const EM = /—/

describe('cooldown (72h, 20%)', () => {
  const now = new Date('2026-12-14T15:00:00Z') // Mon 10:00 AM ET
  it('labels the next allowed change in ET', () => {
    expect(etLabel(new Date('2026-12-16T19:05:00Z'))).toBe('Wed Dec 16, 2:05 PM ET')
    const st = cooldownStatus([{ at: '2026-12-13T19:05:00Z', before: 100, after: 120 }], now)
    expect(st.inCooldown).toBe(true)
    expect(st.label).toBe('Next change allowed Wed Dec 16, 2:05 PM ET')
  })
  it('counts the newest change, Kado or Ads Manager alike, and frees up after 72h', () => {
    expect(cooldownStatus([{ at: '2026-12-11T14:59:00Z', before: 1, after: 2 }], now).inCooldown).toBe(false)
    expect(cooldownStatus([], now).label).toBeNull()
    expect(cooldownStatus([{ at: '2026-12-01T00:00:00Z', before: 1, after: 2 }, { at: '2026-12-12T00:00:00Z', before: 2, after: 1 }], now).inCooldown).toBe(true)
  })
  it('refuses inside the cooldown and steps over 20%, unless the full move was picked', () => {
    const fresh = [{ at: '2026-12-14T10:00:00Z', before: 100, after: 80 }]
    const r = checkBudgetChange({ before: 80, after: 90, changes: fresh, now })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toMatch(/Next change allowed/)
    expect(checkBudgetChange({ before: 100, after: 120, changes: [], now }).ok).toBe(true)
    expect(checkBudgetChange({ before: 100, after: 125, changes: [], now }).ok).toBe(false)
    expect(checkBudgetChange({ before: 100, after: 200, changes: [], now, allowFull: true }).ok).toBe(true)
    expect(checkBudgetChange({ before: 100, after: 200, changes: fresh, now, allowFull: true }).ok).toBe(false)
  })
  it('follows the client setting', () => {
    const s = { ...RULE_DEFAULTS, cooldownHours: 24 }
    expect(cooldownStatus([{ at: '2026-12-13T14:00:00Z', before: 1, after: 2 }], now, s).inCooldown).toBe(false)
  })
})

describe('change log line', () => {
  it('says what, who, where and when in ET, no em dashes', () => {
    const at = new Date('2026-12-14T19:05:00Z')
    const k = formatChange({ clientId: 'c', action: 'budget', objectName: 'Broad', before: 100, after: 80, by: { label: 'Jo', via: 'slack' }, at })
    expect(k).toBe(':pencil2: Budget `Broad`: $100.00 to $80.00/day (-20%), by Jo in Kado (Slack), Mon Dec 14, 2:05 PM ET.')
    const am = formatChange({ clientId: 'c', action: 'budget', objectName: 'Broad', before: 80, after: 150, by: { label: 'Someone', via: 'ads_manager' }, at })
    expect(am).toContain('by Someone in Meta Ads Manager')
    expect(am).toContain('+88%')
    for (const action of ['pause', 'turn_on', 'duplicate', 'combine', 'monthly_budget'] as const) {
      expect(formatChange({ clientId: 'c', action, objectName: 'X', after: 5, by: { label: 'Jo', via: 'dashboard' }, at })).not.toMatch(EM)
    }
  })
})

describe('Ads Manager budget diff', () => {
  const prev = new Map([
    ['a', { daily: 100, seenAt: new Date() }],
    ['b', { daily: 50, seenAt: new Date() }],
    ['c', { daily: 30, seenAt: new Date() }],
  ])
  it('finds moved budgets Kado did not make, skips first sightings and Kado changes', () => {
    const out = diffBudgets(prev, [
      { objectId: 'a', level: 'adset', name: 'A', campaignId: 'k', daily: 150 },
      { objectId: 'b', level: 'adset', name: 'B', campaignId: 'k', daily: 40 },
      { objectId: 'c', level: 'campaign', name: 'C', campaignId: 'c', daily: 30 },
      { objectId: 'new', level: 'adset', name: 'N', campaignId: 'k', daily: 10 },
    ], new Set(['b']))
    expect(out).toEqual([{ objectId: 'a', level: 'adset', name: 'A', before: 100, after: 150 }])
  })
})

describe('breakout rule', () => {
  const c = ctx() // target CPA from fixtures
  const cpa = c.target.cpa!
  it('needs 30%+ under target on 5+ purchases in 3 days', () => {
    const good = entity({ windows: { fresh3: stats({ spend: cpa * 0.6 * 6, purchases: 6, revenue: 1000 }) } })
    const v = judgeBreakout(good, c)
    expect(v?.ruleId).toBe('breakout')
    expect(v?.options).toEqual(['duplicate_1.5x', 'duplicate_2x'])
    expect(judgeBreakout(entity({ windows: { fresh3: stats({ spend: cpa * 0.6 * 4, purchases: 4 }) } }), c)).toBeNull()
    expect(judgeBreakout(entity({ windows: { fresh3: stats({ spend: cpa * 0.75 * 6, purchases: 6 }) } }), c)).toBeNull()
    // exactly 30% under counts
    expect(judgeBreakout(entity({ windows: { fresh3: stats({ spend: cpa * 0.7 * 5, purchases: 5 }) } }), c)).not.toBeNull()
  })
  it('never on TEST_, learning, paused or ads', () => {
    const w = { fresh3: stats({ spend: cpa * 0.5 * 6, purchases: 6 }) }
    expect(judgeBreakout(entity({ campaignName: 'TEST_COLD_X', windows: w }), c)).toBeNull()
    expect(judgeBreakout(entity({ learning: true, windows: w }), c)).toBeNull()
    expect(judgeBreakout(entity({ live: false, windows: w }), c)).toBeNull()
    expect(judgeBreakout(entity({ level: 'ad', windows: w }), c)).toBeNull()
  })
  it('the copy held target on its last 3 days', () => {
    expect(breakoutCopyHeld(entity({ windows: { fresh3: stats({ spend: cpa * 2, purchases: 2 }) } }), c)?.ruleId).toBe('breakout_held')
    expect(breakoutCopyHeld(entity({ windows: { fresh3: stats({ spend: cpa * 3, purchases: 2 }) } }), c)).toBeNull()
    expect(breakoutCopyHeld(entity({ windows: { fresh3: stats({ spend: 50, purchases: 0 }) } }), c)).toBeNull()
  })
  it('cards: 1.5x and 2x with confirms, headroom line, original card hides the cut in cooldown', () => {
    const v = judgeBreakout(entity({ windows: { fresh3: stats({ spend: cpa * 0.5 * 6, purchases: 6 }) } }), c)!
    const h = headroom({ monthlyBudget: 3000, spentMtd: 1000, runRateDaily: 100, today: '2026-12-14' })
    const card = breakoutBlocks('11111111-1111-1111-1111-111111111111', v, 100, h, ['Target: real 30-day (no manual target)'])
    const json = JSON.stringify(card.blocks)
    expect(json).toContain('sop:bo:go:11111111-1111-1111-1111-111111111111:15')
    expect(json).toContain('sop:bo:go:11111111-1111-1111-1111-111111111111:20')
    expect(json).toContain('Duplicate at 2x ($200.00/day)')
    expect(json).toContain('Are you sure?')
    expect(card.text).toContain('Ad budget:')
    expect(card.text).toContain('Target: real 30-day (no manual target)')
    expect(json).not.toMatch(EM)
    const o = originalBlocks({ id: 'b1', source_name: 'Orig', source_adset_id: '1' }, v, 100, 'Next change allowed Wed Dec 16, 2:05 PM ET')
    expect(JSON.stringify(o.blocks)).not.toContain('origcut')
    expect(JSON.stringify(originalBlocks({ id: 'b1', source_name: 'Orig', source_adset_id: '1' }, v, 100, null).blocks)).toContain('Cut the original 20% ($80.00/day)')
  })
  it('thresholds are per-client rule settings (defaults are the SOP)', () => {
    expect(RULE_DEFAULTS).toMatchObject({ breakoutUnderPct: 0.3, breakoutMinPurchases: 5, breakoutHeldDays: 3, breakoutReofferDays: 7 })
    const e = entity({ windows: { fresh3: stats({ spend: cpa * 0.6 * 6, purchases: 6 }) } }) // 40% under
    expect(judgeBreakout(e, c)).not.toBeNull()
    expect(judgeBreakout(e, ctx({ settings: { breakoutUnderPct: 0.5 } }))).toBeNull()
    expect(judgeBreakout(e, ctx({ settings: { breakoutMinPurchases: 8 } }))).toBeNull()
    expect(judgeBreakout(e, c)?.ruleName).toContain('30%+ under target on 5+ purchases')
    expect(ruleName('breakout', { ...RULE_DEFAULTS, breakoutUnderPct: 0.5 })).toContain('50%+ under target')
  })
})

const week = (o: Partial<FunnelNumbers>): FunnelNumbers => ({ adSpend: 1000, impressions: 100000, linkClicks: 1500, sessions: 1200, addToCarts: 60, checkouts: 30, orders: 20, revenue: 1600, ...o })

describe('funnel', () => {
  it('good clicks, few add to carts', () => {
    const a = funnelAlerts(week({ addToCarts: 20 }), 40)
    expect(a.map((x) => x.id)).toEqual(['funnel_landing_page'])
    expect(a[0].line).not.toMatch(EM)
    // expensive clicks: not "cheap clicks"
    expect(funnelAlerts(week({ addToCarts: 20, adSpend: 10000 }), 40)).toEqual([])
    // thin week
    expect(funnelAlerts(week({ addToCarts: 5, linkClicks: 100, impressions: 5000 }), 40)).toEqual([])
  })
  it('lots of add to carts, few purchases', () => {
    const a = funnelAlerts(week({ addToCarts: 150, orders: 20 }), 40)
    expect(a.map((x) => x.id)).toEqual(['funnel_checkout'])
    expect(funnelAlerts(week({ addToCarts: 150, orders: 40 }), 40)).toEqual([])
    expect(RULE_DEFAULTS.funnelLowCartToPurchase).toBe(0.2)
    // a client that sets a lower bar gets no alert
    expect(funnelAlerts(week({ addToCarts: 150, orders: 20 }), 40, { ...RULE_DEFAULTS, funnelLowCartToPurchase: 0.1 })).toEqual([])
  })
  it('weekly table names the step that fell most', () => {
    const t = funnelTable(week({ addToCarts: 40 }), week({}))
    expect(t.rows.map((r) => r.label)).toEqual(['CTR', 'Add to cart rate', 'Checkout rate', 'Conversion rate', 'AOV', 'MER'])
    expect(t.weakest).toBe('atcRate')
    const text = funnelTableText(t)
    expect(text).toContain('Weakest step: *Add to cart rate*')
    expect(text).not.toMatch(EM)
    expect(funnelTable(week({}), week({})).weakest).toBeNull()
  })
})

describe('Meta automated rules audit (mocked rules)', () => {
  const s = { maxChangePct: 0.2, pauseOverPct: 0.5 }
  const rules: MetaRule[] = [
    { id: '1', name: 'Kill tests', status: 'ENABLED', evaluation_spec: { filters: [{ field: 'campaign.name', operator: 'CONTAIN', value: 'TEST_' }] }, execution_spec: { execution_type: 'PAUSE' } },
    { id: '2', name: 'Revive', status: 'ENABLED', evaluation_spec: { filters: [{ field: 'campaign.name', operator: 'NOT_CONTAIN', value: 'TEST_' }] }, execution_spec: { execution_type: 'UNPAUSE' } },
    { id: '3', name: 'Scale', status: 'ENABLED', evaluation_spec: { filters: [{ field: 'adset.id', operator: 'IN', value: ['999'] }, { field: 'time_preset', value: 'LAST_14_DAYS' }] }, execution_spec: { execution_type: 'CHANGE_BUDGET', execution_options: [{ field: 'change_spec', value: { amount: 30, unit: 'PERCENTAGE' } }] } },
    { id: '4', name: 'Pause pricey', status: 'ENABLED', evaluation_spec: { filters: [{ field: 'campaign.name', operator: 'CONTAIN', value: 'SCALE_' }, { field: 'cost_per_purchase_fb', operator: 'GREATER_THAN', value: 5000 }] }, execution_spec: { execution_type: 'PAUSE' } },
    { id: '5', name: 'Old', status: 'DISABLED', execution_spec: { execution_type: 'UNPAUSE' } },
    { id: '6', name: 'Everything', status: 'ENABLED', evaluation_spec: { filters: [{ field: 'time_preset', value: 'LAST_3_DAYS' }] }, execution_spec: { execution_type: 'PAUSE' } },
  ]
  it('flags TEST_ rules, auto unpause and threshold mismatches; skips disabled rules', () => {
    const f = auditRules(rules, new Set(['999']), s, 40)
    const kinds = f.map((x) => `${x.ruleId}:${x.kind}`)
    expect(kinds).toContain('1:test_campaign')
    expect(kinds).toContain('2:unpause')
    expect(kinds).not.toContain('2:test_campaign')
    expect(kinds).toContain('3:test_campaign') // id-scoped to a TEST_ ad set
    expect(kinds).toContain('3:budget_step')
    expect(kinds).toContain('3:budget_windows')
    expect(kinds).toContain('4:pause_threshold') // $50 < $60 pause line
    expect(kinds).toContain('6:test_campaign') // no scope at all
    expect(kinds.some((k) => k.startsWith('5:'))).toBe(false)
    const text = auditText(f, 5)
    expect(text).toContain('read-only, nothing was changed')
    expect(text).not.toMatch(EM)
  })
  it('a pause line at or above the rulebook passes', () => {
    const ok: MetaRule = { ...rules[3], evaluation_spec: { filters: [{ field: 'campaign.name', operator: 'CONTAIN', value: 'SCALE_' }, { field: 'cost_per_purchase_fb', operator: 'GREATER_THAN', value: 6000 }] } }
    expect(auditRules([ok], new Set(), s, 40)).toEqual([])
  })
})

describe('Learning Limited Combine: 20% cap unless the full budget is picked', () => {
  it('caps at 20% of the target, shows both amounts', () => {
    const a = combineAmounts(5000, 10000) // $50 into $100
    expect(a).toEqual({ capCents: 2000, fullCents: 5000, canMove: true })
    expect(moveFor('cap', a)).toBe(2000)
    expect(moveFor('full', a)).toBe(5000)
    expect(moveFor('none', a)).toBe(0)
    const t = combineConfirmText('Src', 'Tgt', 10000, a, 'cap')
    expect(t).toContain('$20.00/day (the 20% cap)')
    expect(t).toContain('the full budget would be $50.00/day')
    expect(combineConfirmText('Src', 'Tgt', 10000, a, 'full')).toContain('The 20% cap would move $20.00/day')
    expect(t).not.toMatch(EM)
  })
  it('small source moves whole under the cap; no budget on either side moves nothing', () => {
    expect(combineAmounts(1000, 10000).capCents).toBe(1000)
    expect(combineAmounts(null, 10000).canMove).toBe(false)
    expect(moveFor('full', combineAmounts(5000, null))).toBe(0)
  })
})

describe('budget-aware cards', () => {
  const h = headroom({ monthlyBudget: 3100, spentMtd: 1300, runRateDaily: 100, today: '2026-12-14' }) // 18 days left: 1300+1800=3100
  it('headroom line and pacing note', () => {
    expect(headroomLine(h)).toBe('Ad budget: $0.00/day of headroom left this month ($1,300 spent of $3,100, on pace for $3,100).')
    expect(headroomLine(headroom({ monthlyBudget: null, spentMtd: 0, runRateDaily: 0, today: '2026-12-14' }))).toBe('Ad budget: No ad budget set in Settings.')
    expect(pacingNote(h)).toContain('On track')
    const over = headroom({ monthlyBudget: 2000, spentMtd: 1300, runRateDaily: 100, today: '2026-12-14' })
    expect(pacingNote(over)).toContain('Over by $1,100')
    expect(monthlyRaiseFor(20, h)).toBe(360)
  })
  it('freed money suggestions', () => {
    expect(freedLine(20, [])).toBe('Frees $20.00/day.')
    expect(freedLine(20, [{ id: '1', name: 'Winner', increaseDaily: 15 }])).toBe('Frees $20.00/day. It could fund: Winner (+$15.00/day).')
  })
  it('a raise that does not fit: Shift / Raise the monthly budget and do it / Dismiss', () => {
    const item: RecItem = { kind: 'b', id: '22222222-2222-2222-2222-222222222222', adName: 'W', why: 'x', dailyBudget: 100, step: 0.2, objectId: 'o1' }
    const a = annotate(item, h, new Map(), [])!
    expect(a.fits).toBe(false)
    expect(a.shortByDaily).toBe(20)
    const dismiss = { d: 1 }
    const els = budgetCardElements({ ...item, budget: a }, ['usual'], dismiss) as { action_id?: string }[]
    expect(els.map((e) => e.action_id ?? 'dismiss')).toEqual([`sop:shift:${item.id}:20`, `sop:rmb:${item.id}:20`, 'dismiss'])
    expect(budgetCardLines({ ...item, budget: a })).toContain('Ad budget:')
  })
  it('in cooldown: only Dismiss; a cut shows what it frees', () => {
    const item: RecItem = { kind: 'd', id: 'x', adName: 'L', why: 'x', dailyBudget: 100, objectId: 'o2' }
    const a = annotate(item, h, new Map([['o2', 'Next change allowed Wed Dec 16, 2:05 PM ET']]), [{ id: 'r', name: 'W', increaseDaily: 10 }])!
    expect(a.cooldown).toContain('Next change allowed')
    expect(a.freed).toBe('Frees $20.00/day. It could fund: W (+$10.00/day).')
    expect(budgetCardElements({ ...item, budget: a }, ['usual'], 'dismiss')).toEqual(['dismiss'])
    const room = headroom({ monthlyBudget: 10000, spentMtd: 1300, runRateDaily: 100, today: '2026-12-14' })
    const b: RecItem = { kind: 'b', id: 'y', adName: 'W', why: 'x', dailyBudget: 100, step: 0.2, objectId: 'o3' }
    expect(budgetCardElements({ ...b, budget: annotate(b, room, new Map(), [])! }, ['usual'], 'd')).toEqual(['usual'])
  })
  it('shift sources: 20% each, never the target, a winner or one in cooldown', () => {
    const snaps = [
      { objectId: 't', name: 'T', dailyBudget: 500, level: 'adset' },
      { objectId: 'a', name: 'A', dailyBudget: 100, level: 'adset' },
      { objectId: 'b', name: 'B', dailyBudget: 300, level: 'adset' },
      { objectId: 'c', name: 'C', dailyBudget: 400, level: 'adset' },
      { objectId: 'w', name: 'W', dailyBudget: 900, level: 'adset' },
    ]
    expect(shiftSources(snaps, 't', 50, new Set(['c']), new Set(['w']), 0.2).map((x) => x.id)).toEqual(['b'])
  })
})

/** A verdict as rule_verdicts gives it back. */
const saved = (v: Verdict, o: Partial<SavedVerdict> = {}): SavedVerdict => ({
  asOf: TODAY, level: v.level, entityId: v.entityId, entityName: v.entityName, campaignId: 'c1', campaignName: 'Prospecting', adsetId: null, adsetName: null,
  ruleId: v.ruleId, ruleName: v.ruleName, action: v.action, source: v.source, numbers: v.numbers, otherNumbers: v.otherNumbers,
  step: v.step ?? null, newDailyBudget: v.newDailyBudget ?? null, recheckOn: v.recheckOn ?? null, options: v.options ?? [], blocked: v.blocked ?? null,
  newWinner: false, early: false, pairWith: null, dailyBudget: 80, ...o,
})

describe('3 days after a cut: Pause or roll back', () => {
  const cutAt = new Date(NOW.getTime() - 4 * 86400000).toISOString()
  const raiseAt = new Date(NOW.getTime() - 9 * 86400000).toISOString()
  const changes = [{ at: raiseAt, before: 80, after: 100 }, { at: cutAt, before: 100, after: 80 }]
  const cut = (w: { s7: ReturnType<typeof at>; s14: ReturnType<typeof at> }) => entity({ dailyBudget: 80, budgetChanges: changes, windows: { settled7: w.s7, settled14: w.s14 } })

  it('still 20%+ over on settled 7 and 14 days: the card', () => {
    const c = ctx()
    const v = judgeBudget(cut({ s7: at(840, 42, 2), s14: at(1680, 42, 2) }), c) // CPA 42 vs 30 = 40% over
    expect(v?.ruleId).toBe('budget_pause')
    const d = decideCutFollowup([saved(v!)])
    expect(d.outcome).toBe('over')
  })
  it('recovered (under the pause line): no card', () => {
    const v = judgeBudget(cut({ s7: at(660, 33, 2.7), s14: at(1320, 33, 2.7) }), ctx()) // 10% over
    expect(v).toBeNull()
    expect(decideCutFollowup([]).outcome).toBe('recovered')
    expect(decideCutFollowup([saved({ ...judgeBudget(cut({ s7: at(840, 42, 2), s14: at(1680, 42, 2) }), ctx())!, action: 'raise' })]).outcome).toBe('recovered')
  })
  it('held at or above break-even (ecommerce): no pause card', () => {
    const c = ctx({ ecommerce: true }) // break-even / hold ROAS 2, target 3
    const v = judgeBudget(cut({ s7: at(840, 42, 2.5), s14: at(1680, 42, 2.5) }), c)
    expect(v?.action).toBe('hold')
    expect(decideCutFollowup([saved(v!)]).outcome).toBe('held')
    // at or above target it's protected and gets no verdict at all: recovered, still no card
    expect(judgeBudget(cut({ s7: at(840, 42, 3.2), s14: at(1680, 42, 3.2) }), c)).toBeNull()
  })
  it('too soon (under 72h since the cut): judged again tomorrow', () => {
    const soon = entity({ dailyBudget: 80, budgetChanges: [{ at: new Date(NOW.getTime() - 50 * 3600000).toISOString(), before: 100, after: 80 }], windows: { settled7: at(840, 42, 2), settled14: at(1680, 42, 2) } })
    const v = judgeBudget(soon, ctx())
    expect(v?.action).toBe('wait')
    expect(decideCutFollowup([saved(v!)]).outcome).toBe('wait')
  })
  it('roll back only when the over-target followed a raise, 20% at most per change', () => {
    const raise = raiseBeforeCut(changes, cutAt)
    expect(raise).toEqual({ at: raiseAt, before: 80, after: 100 })
    expect(raiseBeforeCut([{ at: cutAt, before: 100, after: 80 }], cutAt)).toBeNull()
    expect(rollbackTo(100, raise, 0.2)).toBe(80)
    expect(rollbackTo(150, raise, 0.2)).toBe(120)
    expect(rollbackTo(80, raise, 0.2)).toBeNull() // the cut already took it back
    expect(rollbackTo(100, null, 0.2)).toBeNull()
  })

  const row: FollowupRow = { id: '33333333-3333-3333-3333-333333333333', client_id: 'c', kind: 'cut', platform: 'facebook_ads', level: 'adset', object_id: '1', object_name: 'Broad', before_daily: '120', after_daily: '100', due_on: '2026-12-14', created_at: '2026-12-10T20:00:00Z' }
  const v = saved(judgeBudget(cut({ s7: at(840, 42, 2), s14: at(1680, 42, 2) }), ctx())!, { dailyBudget: 100 })
  const base = { row, verdict: v, target: { breakEvenKnown: true, source: 'real_30d' as const }, settings: RULE_DEFAULTS, current: 100, raise: { at: raiseAt, before: 80, after: 100 }, rollbackTo: 80 as number | null, cooldownLabel: null as string | null }

  it('card: rule line, source line, target line and four buttons with confirms', () => {
    const card = pauseCardBlocks(base)
    expect(card.title).toBe('Pause or roll back: Broad')
    expect(card.text).toContain('*Pause or roll back* `Broad` (ad set in `Prospecting`)')
    expect(card.text).toContain("3+ days later it's still 20%+ over target on settled data.")
    expect(card.text).toContain('It went over target after a raise on')
    expect(card.text).toContain('Still 20%+ over target 3 days after a cut: pause or roll back.')
    expect(card.text).toContain('Decided on ')
    expect(card.text).toContain('Target: real 30-day (no manual target)')
    const els = (card.blocks[1] as { elements: { action_id: string; text: { text: string }; confirm?: unknown }[] }).elements
    expect(els.map((e) => e.text.text)).toEqual(['Roll back the raise ($80.00/day)', 'Pause ad set', 'Keep and check again in 3 days', 'Dismiss'])
    expect(els.map((e) => e.action_id)).toEqual(['rollback', 'pause', 'keep', 'dismiss'].map((x) => `sop:fu:${x}:${row.id}`))
    expect(els[0].confirm).toBeDefined()
    expect(els[1].confirm).toBeDefined()
    expect(JSON.stringify(card.blocks)).not.toMatch(EM)
  })
  it('card: no raise, no roll back button; a manual target has no target line', () => {
    const card = pauseCardBlocks({ ...base, raise: null, rollbackTo: null, target: { breakEvenKnown: true, source: 'manual_cpa' } })
    const els = (card.blocks[1] as { elements: { text: { text: string } }[] }).elements
    expect(els.map((e) => e.text.text)).toEqual(['Pause ad set', 'Keep and check again in 3 days', 'Dismiss'])
    expect(card.text).not.toContain('Target: real 30-day')
    expect(card.text).not.toContain('after a raise')
  })
  it('card: inside the 72h cooldown the roll back gives way to "Next change allowed"', () => {
    const card = pauseCardBlocks({ ...base, cooldownLabel: 'Next change allowed Wed Dec 16, 2:05 PM ET' })
    const els = (card.blocks[1] as { elements: { text: { text: string } }[] }).elements
    expect(els.map((e) => e.text.text)).toEqual(['Pause ad set', 'Keep and check again in 3 days', 'Dismiss'])
    expect(JSON.stringify(card.blocks[2])).toContain('Next change allowed Wed Dec 16, 2:05 PM ET')
  })
})

describe('hold cards', () => {
  const v = saved(judgeBudget(entity({ windows: { settled7: at(840, 42, 2.5), settled14: at(1680, 42, 2.5) } }), ctx({ ecommerce: true }))!)
  it('re-check reads this morning\'s verdicts', () => {
    expect(decideHold([v]).outcome).toBe('still_holding')
    expect(decideHold([]).outcome).toBe('no_longer_holding')
  })
  it('carries the Make new versions offer and the re-check date', () => {
    const offer = [{ type: 'section', block_id: 'var:1' }]
    const card = holdBlocks({ id: 'x', object_id: '1', object_name: 'Broad' }, { outcome: 'new', verdict: v }, offer, '2026-12-21', { breakEvenKnown: true, source: 'real_30d' })
    expect(card.text).toContain('Make new versions')
    expect(card.text).toContain('Mon, Dec 21')
    expect(card.text).toContain('Target: real 30-day (no manual target)')
    expect(card.blocks).toContainEqual(offer[0])
  })
})

describe('sop action ids', () => {
  const id = '44444444-4444-4444-4444-444444444444'
  it('decodes only what it knows', () => {
    expect(decodeSop(`sop:fu:pause:${id}`)).toEqual({ kind: 'fu', verb: 'pause', id })
    expect(decodeSop(`sop:fu:rollback:${id}`)).toEqual({ kind: 'fu', verb: 'rollback', id })
    expect(decodeSop(`sop:fu:keep:${id}`)).toEqual({ kind: 'fu', verb: 'keep', id })
    expect(decodeSop(`sop:fu:step:${id}`)).toBeNull()
    expect(decodeSop(`sop:bo:go:${id}:15`)).toEqual({ kind: 'bo', verb: 'go', id, multiplier: 1.5 })
    expect(decodeSop(`sop:bo:go:${id}:30`)).toBeNull()
    expect(decodeSop(`sop:bo:origoff:${id}`)).toEqual({ kind: 'bo', verb: 'origoff', id })
    expect(decodeSop(`sop:shift:${id}:20`)).toEqual({ kind: 'shift', id, pct: 20 })
    expect(decodeSop(`sop:shift:${id}:50`)).toBeNull()
    expect(decodeSop(`sop:shiftgo:${id}:20`, '120200000001')).toEqual({ kind: 'shiftgo', id, pct: 20, source: '120200000001' })
    expect(decodeSop(`sop:shiftgo:${id}:20`, 'nope')).toBeNull()
    expect(decodeSop(`sop:rmb:${id}:10`)).toEqual({ kind: 'rmb', id, pct: 10 })
    expect(decodeSop('rec:off:p:x')).toBeNull()
  })
})

describe('no em dashes in the SOP files', () => {
  it('none anywhere in the new modules or migrations', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const root = path.resolve(__dirname, '..')
    const files = [
      'rulebook/cooldown.ts', 'rulebook/rules/breakout.ts', 'rulebook/rules/funnel.ts', 'changeLog.ts', 'recFollowups.ts', 'breakout.ts',
      'budgetSnapshots.ts', 'budgetAware.ts', 'budgetCards.ts', 'funnel.ts', 'metaRulesAudit.ts', 'llCombine.ts', 'sopActions.ts', 'pauseOrRollback.ts',
      'sop/blocks.ts', 'sop/meta.ts', 'sop/ruleInputs.ts',
      '../../migrations/145_budget_snapshots_followups.sql', '../../migrations/146_breakout_monthly_budget.sql', '../../migrations/147_meta_rule_audits.sql',
    ]
    for (const f of files) expect([f, EM.test(fs.readFileSync(path.join(root, f), 'utf8'))]).toEqual([f, false])
  })
})
