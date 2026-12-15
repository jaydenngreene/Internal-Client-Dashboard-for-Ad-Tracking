import { describe, it, expect, vi, beforeEach } from 'vitest'

const query = vi.fn()
const sendAlert = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../alerts', () => ({ sendAlert: (...a: unknown[]) => sendAlert(...a) }))

import { detectTrackingHealthIssues } from '../../jobs/trackingHealth/run'
import { isTrackingMuted, trackingMutedSql, trackingMuted, PRELAUNCH_SPEND_DAYS } from '../prelaunch'

// Pre-launch clients (2026-12-14, migration 120): tracking alerts are muted
// only while the client is pre-launch AND had no ad spend in the last 7 days.
describe('pre-launch tracking mute', () => {
  beforeEach(() => {
    query.mockReset()
    sendAlert.mockReset()
  })

  it('mutes only pre-launch clients with no spend in 7 days', () => {
    expect(PRELAUNCH_SPEND_DAYS).toBe(7)
    expect(isTrackingMuted(true, 0)).toBe(true)
    expect(isTrackingMuted(true, 12.5)).toBe(false) // launched: alerts come back on their own
    expect(isTrackingMuted(false, 0)).toBe(false)
  })

  it('builds the SQL condition for a fixed alias and refuses anything else', () => {
    const sql = trackingMutedSql('c')
    expect(sql).toContain('c.pre_launch')
    expect(sql).toContain('pl_ac.client_id = c.id')
    expect(sql).toContain('CURRENT_DATE - 7')
    expect(() => trackingMutedSql('c; DROP TABLE clients')).toThrow()
  })

  it('trackingMuted reads the condition for one client', async () => {
    query.mockResolvedValueOnce({ rows: [{ muted: true }] })
    expect(await trackingMuted('c1')).toBe(true)
    expect(query.mock.calls[0][1]).toEqual(['c1'])
    query.mockResolvedValueOnce({ rows: [] })
    expect(await trackingMuted('nope')).toBe(false)
  })

  it('the tracking job skips muted clients when it picks who to check', async () => {
    query.mockResolvedValue({ rows: [] })
    expect(await detectTrackingHealthIssues()).toBe(0)
    const pick = String(query.mock.calls[0][0])
    expect(pick).toContain('FROM clients c')
    expect(pick).toContain(`NOT ${trackingMutedSql('c')}`)
    expect(sendAlert).not.toHaveBeenCalled()
  })
})
