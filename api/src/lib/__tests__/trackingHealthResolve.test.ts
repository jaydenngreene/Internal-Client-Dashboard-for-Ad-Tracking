import { describe, it, expect, vi, beforeEach } from 'vitest'

// Fake answers per query shape; every SQL text is recorded for the checks.
let pixel = { ever_had_sessions: true, recent_sessions: '5' }
let traffic = { yesterday_count: '300', baseline_count: '2100' } // 300/day: no drop
let spend: { platform: string; total_spend: string }[] = []
let sources: { utm_source: string; count: string }[] = []
const sqls: string[] = []
const query = vi.fn(async (sql: string) => {
  sqls.push(sql)
  if (sql.includes('FROM clients c')) return { rows: [{ id: 'c1', name: 'BlackB4U' }] }
  if (sql.includes('AS ever_had_sessions')) return { rows: [pixel] }
  if (sql.includes('AS yesterday_count')) return { rows: [traffic] }
  if (sql.includes('FROM ad_costs')) return { rows: spend }
  if (sql.includes('LOWER(TRIM(utm_source))')) return { rows: sources }
  return { rows: [], rowCount: 0 }
})
const sendAlert = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...(a as [string])) } }))
vi.mock('../alerts', () => ({ sendAlert: (...a: unknown[]) => sendAlert(...a) }))

import { detectTrackingHealthIssues } from '../../jobs/trackingHealth/run'

const resolves = () =>
  query.mock.calls.filter((c) => String(c[0]).includes("SET status = 'resolved'")).map((c) => (c as unknown as [string, unknown[]])[1])

// Tracking signals clear on their own (migration 121), and sessions Kado built
// from orders never count as pixel visits.
describe('tracking signals resolve when the problem goes away', () => {
  beforeEach(() => {
    query.mockClear()
    sendAlert.mockReset()
    sqls.length = 0
    pixel = { ever_had_sessions: true, recent_sessions: '5' }
    traffic = { yesterday_count: '300', baseline_count: '2100' }
    spend = []
    sources = []
  })

  it('visits back and traffic normal: pixel_silent and traffic_drop resolve', async () => {
    expect(await detectTrackingHealthIssues()).toBe(0)
    expect(resolves()).toEqual([
      ['c1', 'pixel_silent', null],
      ['c1', 'traffic_drop', null],
    ])
  })

  it('the platform has matching visits again: its orphaned-spend signal resolves', async () => {
    spend = [{ platform: 'facebook_ads', total_spend: '300' }]
    sources = [{ utm_source: 'facebook', count: '800' }]
    await detectTrackingHealthIssues()
    expect(resolves()).toContainEqual(['c1', 'platform_orphaned_spend', 'facebook_ads'])
  })

  it('still broken: nothing resolves', async () => {
    pixel = { ever_had_sessions: true, recent_sessions: '0' }
    traffic = { yesterday_count: '0', baseline_count: '2100' }
    await detectTrackingHealthIssues()
    expect(resolves()).toEqual([])
    expect(sqls.some((s) => s.includes('INSERT INTO tracking_health_signals'))).toBe(true)
  })

  it('order-built sessions are left out of every count', async () => {
    spend = [{ platform: 'facebook_ads', total_spend: '60' }]
    await detectTrackingHealthIssues()
    const sessionSql = sqls.filter((s) => s.includes('FROM sessions'))
    expect(sessionSql.length).toBeGreaterThanOrEqual(3)
    for (const s of sessionSql) {
      const parts = s.split('FROM sessions').slice(1)
      for (const p of parts) expect(p).toMatch(/NOT COALESCE\(from_order, false\)/)
    }
  })
})
