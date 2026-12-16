import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  adset: null as Record<string, unknown> | null,
  sources: [] as Record<string, unknown>[],
  setStatus: vi.fn(),
  executeBudgetStep: vi.fn(),
  getDailyBudgetBase: vi.fn(),
  recordBudgetChange: vi.fn(),
  applyDecision: vi.fn(),
  checkMonthlyRaise: vi.fn(),
  raiseMonthlyBudget: vi.fn(),
}))
vi.mock('../creativeTesting/slackApproval', () => ({ loadApprovalAdset: async () => m.adset, applyDecision: m.applyDecision }))
vi.mock('../creativeTesting/funding', () => ({ loadFundingState: async () => ({ sources: m.sources, settings: { cooldownHours: 72 } }) }))
vi.mock('../sop/meta', () => ({ metaFor: async () => ({ config: { access_token: 't' }, token: 't', account: 'act_1' }), setStatus: m.setStatus }))
vi.mock('../adBudget', () => ({ executeBudgetStep: m.executeBudgetStep, getDailyBudgetBase: m.getDailyBudgetBase }))
vi.mock('../budgetChanges', () => ({ recordBudgetChange: m.recordBudgetChange, slackActor: async () => ({ label: 'Jay', via: 'slack' }) }))
vi.mock('../budgetAware', () => ({ checkMonthlyRaise: m.checkMonthlyRaise, raiseMonthlyBudget: m.raiseMonthlyBudget }))

import { fundAndBuild } from '../creativeTesting/fundingActions'

const ADSET = '11111111-2222-3333-4444-555555555555'
const loser = { id: '120001', name: 'Loser_Pause', daily: 30, isWinner: false, learning: false, hoursSinceChange: null, loser: { action: 'pause', cutTo: null }, cpa: 50 }
const steady = { id: '120002', name: 'Steady', daily: 100, isWinner: false, learning: false, hoursSinceChange: 200, loser: null, cpa: 20 }
const value = JSON.stringify({ m: 1.2, l: '2026-12-21', h: 'home' })

beforeEach(() => {
  m.adset = { id: ADSET, client_id: 'c', name: 'T_SET', status: 'pending_approval' }
  m.sources = [loser, steady]
  for (const f of [m.setStatus, m.executeBudgetStep, m.getDailyBudgetBase, m.recordBudgetChange, m.applyDecision, m.checkMonthlyRaise, m.raiseMonthlyBudget]) f.mockReset()
  m.applyDecision.mockResolvedValue({ ok: true, summary: ':white_check_mark: *Approved*' })
})

describe('Move ... and build', () => {
  it('pauses a pause loser in Meta, logs it with no cut follow-up, then approves with the first choices and builds', async () => {
    const r = await fundAndBuild({ kind: 'move', adsetId: ADSET, objectId: '120001', cents: 3000, move: 'pause' }, value, 'U1')
    expect(m.setStatus).toHaveBeenCalledWith(expect.anything(), '120001', 'PAUSED')
    expect(m.recordBudgetChange).toHaveBeenCalledWith(expect.objectContaining({ objectId: '120001', beforeDaily: 30, afterDaily: 0, followup: false, note: 'Paused to fund T_SET.' }))
    expect(m.applyDecision).toHaveBeenCalledWith({ kind: 'approve', adsetId: ADSET, budgetMultiplier: 1.2, launchDate: '2026-12-21', landing: 'home', note: '' }, 'U1')
    expect(r).toMatchObject({ ok: true, build: { adsetId: ADSET, from: 'approved' } })
  })

  it('cuts a source by the amount on the button (from its live budget) and logs it, which starts the cooldown', async () => {
    m.getDailyBudgetBase.mockResolvedValue({ daily: 100, hasLifetimeBudget: false })
    m.executeBudgetStep.mockResolvedValue({ beforeCents: 10000, afterCents: 8700 })
    const r = await fundAndBuild({ kind: 'move', adsetId: ADSET, objectId: '120002', cents: 1300, move: 'cut' }, value, 'U1')
    expect(m.executeBudgetStep).toHaveBeenCalledWith('facebook_ads', expect.anything(), '120002', 'decrease', 0.13)
    expect(m.recordBudgetChange).toHaveBeenCalledWith(expect.objectContaining({ objectId: '120002', beforeDaily: 100, afterDaily: 87 }))
    expect(r.ok).toBe(true)
  })

  it('fail-safe: Meta refuses the change, so nothing is logged, approved or built', async () => {
    m.setStatus.mockRejectedValue(new Error('(#100) Invalid parameter.'))
    const r = await fundAndBuild({ kind: 'move', adsetId: ADSET, objectId: '120001', cents: 3000, move: 'pause' }, value, 'U1')
    expect(r).toEqual({ ok: false, message: 'Meta refused the change to Loser_Pause: (#100) Invalid parameter. Nothing was built.' })
    expect(m.recordBudgetChange).not.toHaveBeenCalled()
    expect(m.applyDecision).not.toHaveBeenCalled()
  })

  it('a source that became a winner, went into Learning or its cooldown since the card is refused before Meta', async () => {
    for (const changed of [{ isWinner: true }, { learning: true }, { hoursSinceChange: 5 }]) {
      m.sources = [{ ...loser, ...changed }]
      const r = await fundAndBuild({ kind: 'move', adsetId: ADSET, objectId: '120001', cents: 3000, move: 'pause' }, value, 'U1')
      expect(r.ok).toBe(false)
    }
    m.sources = []
    expect((await fundAndBuild({ kind: 'move', adsetId: ADSET, objectId: '120001', cents: 3000, move: 'pause' }, value, 'U1')).ok).toBe(false)
    expect(m.setStatus).not.toHaveBeenCalled()
  })

  it('an ad set already approved or live is left alone', async () => {
    m.adset = { ...m.adset!, status: 'live' }
    const r = await fundAndBuild({ kind: 'move', adsetId: ADSET, objectId: '120001', cents: 3000, move: 'pause' }, value, 'U1')
    expect(r.ok).toBe(false)
    expect(m.setStatus).not.toHaveBeenCalled()
  })

  it('a failed (refused) build is rebuilt from failed, without approving again', async () => {
    m.adset = { ...m.adset!, status: 'failed' }
    const r = await fundAndBuild({ kind: 'move', adsetId: ADSET, objectId: '120001', cents: 3000, move: 'pause' }, undefined, 'U1')
    expect(m.applyDecision).not.toHaveBeenCalled()
    expect(r).toMatchObject({ ok: true, build: { from: 'failed' } })
  })

  it('still not funded after the move: the money stays moved and the new card comes back', async () => {
    m.applyDecision.mockResolvedValue({ ok: false, message: 'Not built: still short.', blocks: [{ type: 'section' }] })
    const r = await fundAndBuild({ kind: 'move', adsetId: ADSET, objectId: '120001', cents: 3000, move: 'pause' }, value, 'U1')
    expect(r).toMatchObject({ ok: false, blocks: [{ type: 'section' }] })
    if (!r.ok) expect(r.message).toContain('It still isn\'t approved: Not built: still short.')
  })
})

describe('Raise monthly budget and build', () => {
  it('account leads only: anyone else gets the message and the leads get pinged, and nothing changes', async () => {
    m.checkMonthlyRaise.mockResolvedValue({ allowed: false, message: 'Ask an account lead to raise the monthly ad budget.', ping: '<@L1>: ...' })
    const r = await fundAndBuild({ kind: 'raise', adsetId: ADSET, cents: 15000 }, value, 'U1')
    expect(r).toEqual({ ok: false, message: 'Ask an account lead to raise the monthly ad budget.', ping: '<@L1>: ...' })
    expect(m.raiseMonthlyBudget).not.toHaveBeenCalled()
    expect(m.applyDecision).not.toHaveBeenCalled()
  })

  it('an account lead raises it by the card amount, then it approves and builds', async () => {
    m.checkMonthlyRaise.mockResolvedValue({ allowed: true, role: 'account_lead' })
    m.raiseMonthlyBudget.mockResolvedValue({ before: 2850, after: 3000 })
    const r = await fundAndBuild({ kind: 'raise', adsetId: ADSET, cents: 15000 }, value, 'U1')
    expect(m.raiseMonthlyBudget).toHaveBeenCalledWith('c', 150, { label: 'Jay', via: 'slack' }, 'Fund T_SET')
    expect(r.ok).toBe(true)
  })
})
