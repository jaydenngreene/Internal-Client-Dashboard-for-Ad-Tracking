import { describe, it, expect, vi, beforeEach } from 'vitest'

const query = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../slackUpdates', () => ({ getSlackConfig: async () => ({ teamUrl: null, clientUrl: null }), postSlack: vi.fn() }))
vi.mock('../../jobs/shopifyAnalytics/run', () => ({ shopifyAuth: vi.fn() }))

import { runChecks } from '../clientSetup'

function answer(preLaunch: boolean, spend7d: boolean) {
  query.mockImplementation(async (q: unknown) => {
    const sql = String(q)
    if (sql.includes('FROM client_integrations')) return { rows: [] }
    if (sql.includes('FROM clients WHERE id')) return { rows: [{ gcg_start_date: null, target_roas: null, target_cpa: null, pre_launch: preLaunch }] }
    return { rows: [{ last_spend: null, any_spend: spend7d, spend_7d: spend7d, last_order: null, any_order: false, last_visit: null }] }
  })
}

// "Kado pixel seeing visits" doesn't apply while a pre-launch client has no
// ad spend in 7 days (lib/prelaunch.ts); it applies again once ads run.
describe('setup checklist: pixel row and pre-launch', () => {
  beforeEach(() => query.mockReset())

  it('muted while pre-launch with no spend', async () => {
    answer(true, false)
    expect((await runChecks('c1')).kado_pixel.applies).toBe(false)
  })

  it('applies again once there is spend', async () => {
    answer(true, true)
    expect((await runChecks('c1')).kado_pixel.applies).toBe(true)
  })

  it('applies for a live client', async () => {
    answer(false, false)
    expect((await runChecks('c1')).kado_pixel.applies).toBe(true)
  })
})
