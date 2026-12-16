import { describe, expect, it } from 'vitest'
import { decideFunding, decodeFunding, fundingBlocks, fundingText, moveLabel, shiftSourcesFrom, verdictCpa, weeklyFundingLine, type FundingState } from '../creativeTesting/funding'
import { RULE_DEFAULTS, type Headroom } from '../rulebook'

const ADSET = '11111111-2222-3333-4444-555555555555'
const head = (headroomDaily: number | null): Headroom => ({
  known: headroomDaily !== null,
  message: headroomDaily === null ? 'No ad budget set in Settings.' : null,
  monthlyBudget: headroomDaily === null ? null : 3000,
  spentMtd: 1500,
  runRateDaily: 100,
  daysLeft: 15,
  projectedMonth: 3000,
  remaining: headroomDaily === null ? null : headroomDaily * 15,
  headroomDaily,
  pacing: headroomDaily === null ? null : 'on_track',
})
const state = (headroomDaily: number | null, o: Partial<FundingState> = {}): FundingState => ({
  headroom: head(headroomDaily),
  freed: [],
  sources: [],
  settings: RULE_DEFAULTS as FundingState['settings'],
  ...o,
})
const need = { clientId: 'c', ads: 3, targetCpa: 25, adsetDaily: 22 }
const fact = (key: string, value: number | null) => ({ key, label: key, value, unit: 'usd' as const })

describe('funding guard: refuse unless headroom plus money already freed covers it', () => {
  it('a client with no monthly budget set is let through, with the No ad budget line', () => {
    const r = decideFunding(need, state(null))
    expect(r).toEqual({ ok: true, note: 'Ad budget: No ad budget set in Settings.' })
  })

  it('headroom covers it: built', () => {
    expect(decideFunding(need, state(30)).ok).toBe(true)
  })

  it('headroom plus money freed today covers it: built', () => {
    expect(decideFunding(need, state(10, { freed: [{ id: 'x', name: 'Cut_Today', daily: 12 }] })).ok).toBe(true)
  })

  it('short: refused with the needed budget and the plan, and shifts never count as funded', () => {
    const r = decideFunding(need, state(-9.46, { sources: [{ id: 'big', name: 'Big', daily: 1000, isWinner: false, hoursSinceChange: null }] }))
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.reason).toBe('no_headroom')
    expect(r.message).toContain('needs $22.00/day and only $0.00/day is free')
    expect(r.plan?.fullyFunded).toBe(true) // on paper the shift covers it
    expect(r.plan?.fundedNow).toBe(false) // but nothing was moved yet
  })

  it("the ad set's own budget is what must fit when it is more than the rule minimum", () => {
    const r = decideFunding({ ...need, adsetDaily: 40 }, state(30))
    expect(r.ok).toBe(false)
  })

  it('an ad set whose budget is below what its ads need is refused (never build underfunded)', () => {
    const r = decideFunding({ ...need, adsetDaily: 15 }, state(500))
    expect(r).toMatchObject({ ok: false, reason: 'underfunded_adset' })
    if (!r.ok) expect(r.message).toBe('This ad set is set to $15.00/day, but its 3 ads need $22.00/day (3 x 2 x $25.00 target CPA over 7 days). Raise its budget or take ads out, then try again.')
  })
})

describe('shift sources from today\'s rulebook verdicts', () => {
  const objects = [
    { id: 'a1', name: 'Loser_Pause', dailyBudget: 30 },
    { id: 'a2', name: 'Loser_Cut', dailyBudget: 100 },
    { id: 'a3', name: 'Winner', dailyBudget: 200 },
    { id: 'a4', name: 'Learning', dailyBudget: 80 },
    { id: 'a5', name: 'TEST_Running', dailyBudget: 40 },
    { id: 'a6', name: 'Plain', dailyBudget: 60 },
  ]
  const verdicts = [
    { entityId: 'a1', action: 'pause' as const, newDailyBudget: null, numbers: [fact('spend14', 300), fact('cpa14', 50)] },
    { entityId: 'a2', action: 'cut' as const, newDailyBudget: 80, numbers: [fact('cpa14', 37.5)] },
    { entityId: 'a3', action: 'winner' as const, newDailyBudget: null, numbers: [] },
    { entityId: 'a4', action: 'learning' as const, newDailyBudget: null, numbers: [] },
  ]
  const src = shiftSourcesFrom(objects, verdicts, new Map([['a6', 10]]), new Set(['a5']))

  it('maps losers, winners and Learning, and never offers a running creative test', () => {
    expect(src.map((s) => s.id)).toEqual(['a1', 'a2', 'a3', 'a4', 'a6'])
    expect(src.find((s) => s.id === 'a1')).toMatchObject({ loser: { action: 'pause', cutTo: null }, cpa: 50 })
    expect(src.find((s) => s.id === 'a2')).toMatchObject({ loser: { action: 'cut', cutTo: 80 }, cpa: 37.5 })
    expect(src.find((s) => s.id === 'a3')).toMatchObject({ isWinner: true, loser: null })
    expect(src.find((s) => s.id === 'a4')).toMatchObject({ learning: true })
    expect(src.find((s) => s.id === 'a6')).toMatchObject({ hoursSinceChange: 10, loser: null })
  })

  it('the refusal lists losers first with the right amounts, skipping winners, Learning and the cooldown', () => {
    const r = decideFunding({ clientId: 'c', ads: 4, targetCpa: 25, adsetDaily: 29 }, state(0, { sources: src }))
    expect(r.ok).toBe(false)
    if (r.ok) return
    const shifts = r.plan!.steps.filter((s) => s.kind === 'shift')
    // Pause_2x (whole $30) covers the $29: one move. a6 is cooling (10 hours), a3 a winner, a4 Learning.
    expect(shifts).toEqual([expect.objectContaining({ id: 'a1', amountDaily: 30, move: 'pause', toDaily: 0, cpa: 50, loser: true })])
  })

  it('reads the CPA the verdict was judged on', () => {
    expect(verdictCpa({ numbers: [fact('spend7', 10), fact('cpa7', 12.5)] })).toBe(12.5)
    expect(verdictCpa({ numbers: [fact('cpa7', null)] })).toBeNull()
  })
})

describe('the refusal card', () => {
  const sources = [
    { id: '120001', name: 'Loser_Pause', daily: 30, isWinner: false, hoursSinceChange: null, loser: { action: 'pause' as const, cutTo: null }, cpa: 50 },
    { id: '120002', name: 'Steady', daily: 100, isWinner: false, hoursSinceChange: null, cpa: 20 },
  ]
  const r = decideFunding({ clientId: 'c', ads: 6, targetCpa: 25, adsetDaily: 43 }, state(-9.46, { sources }))
  if (r.ok) throw new Error('expected a refusal')
  const blocks = fundingBlocks('T_BB4U_SET', r, { adsetId: ADSET, decision: { m: 1, l: '2026-12-21', h: 'product' } })
  const json = JSON.stringify(blocks)

  it('shows the needed budget, the headroom, a Move button per shift and Raise monthly budget', () => {
    expect(json).toContain("Not built: T_BB4U_SET isn't funded.")
    expect(json).toContain('Needed: $43.00/day')
    expect(json).toContain('over the monthly budget by $9.46/day')
    expect(json).toContain('Move $30.00/day from Loser_Pause (CPA $50.00 vs $25.00 target) and build')
    expect(json).toContain('Move $13.00/day from Steady (CPA $20.00 vs $25.00 target) and build')
    expect(json).toContain('Raise monthly budget +')
    expect(json).toContain('account leads and up only')
  })

  it('every Move button asks to confirm the Meta change and carries the Approve choices', () => {
    const buttons = blocks.map((b) => (b as { accessory?: { action_id: string; value: string; confirm?: unknown } }).accessory).filter(Boolean)
    expect(buttons).toHaveLength(2)
    for (const b of buttons) {
      expect(b!.confirm).toBeTruthy()
      expect(JSON.parse(b!.value)).toEqual({ m: 1, l: '2026-12-21', h: 'product' })
    }
    expect(decodeFunding(buttons[0]!.action_id)).toEqual({ kind: 'move', adsetId: ADSET, objectId: '120001', cents: 3000, move: 'pause' })
    expect(decodeFunding(buttons[1]!.action_id)).toEqual({ kind: 'move', adsetId: ADSET, objectId: '120002', cents: 1300, move: 'cut' })
  })

  it('decodes Raise and rejects anything else', () => {
    expect(decodeFunding(`fund:raise:${ADSET}:15000`)).toEqual({ kind: 'raise', adsetId: ADSET, cents: 15000 })
    expect(decodeFunding(`fund:move:${ADSET}:abc:100:p`)).toBeNull()
    expect(decodeFunding('fund:delete:x')).toBeNull()
  })

  it('labels a loser with no sales', () => {
    expect(moveLabel({ kind: 'shift', id: 'x', name: 'Zero', amountDaily: 10, cpa: null }, 25)).toBe('Move $10.00/day from Zero (no sales vs $25.00 target) and build')
  })

  it('text-only refusal (Test this, new versions, Graduate) lists where money could come from', () => {
    expect(fundingText(r)).toContain('Money could come from: Loser_Pause ($30.00/day, CPA $50.00), Steady ($13.00/day, CPA $20.00).')
  })

  it("the weekly plan's line says it isn't funded yet, before Thursday", () => {
    expect(weeklyFundingLine(r, 4, 43)).toContain('*Not funded yet:* 4 slots ($43.00/day each).')
    expect(weeklyFundingLine({ ok: true, note: 'Funded.' }, 1, null)).toBe(':moneybag: 1 slot: Funded.')
  })
})
