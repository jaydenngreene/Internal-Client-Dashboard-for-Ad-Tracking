import { describe, it, expect, vi, beforeEach } from 'vitest'

// In-memory sent_alerts with a movable clock, applying the claim's WHERE the
// way Postgres would. The metrics queries answer from `yesterday`/`baseline`.
let now = Date.parse('2026-12-14T12:00:00Z')
const sent = new Map<string, number>()
let yesterday = { cost: 200, revenue: 100 }
let baseline = { cost: 700, revenue: 2100 } // $100/day at 3.00 ROAS

const query = vi.fn(async (sql: string, params: unknown[] = []) => {
  if (sql.includes('INSERT INTO sent_alerts')) {
    const [clientId, key, days] = params as [string, string, number]
    const k = `${clientId}:${key}`
    const last = sent.get(k)
    if (last === undefined || last <= now - days * 86400000) {
      sent.set(k, now)
      return { rows: [{ '?column?': 1 }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  }
  const [from, to] = params as [string, string]
  const m = from === to ? yesterday : baseline
  return { rows: [{ client_id: 'c1', cost: String(m.cost), revenue: String(m.revenue) }], rowCount: 1 }
})
const sendAlert = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...(a as [string, unknown[]])) } }))
vi.mock('../alerts', () => ({ sendAlert: (...a: unknown[]) => sendAlert(...a) }))

import { detectAnomalies, ANOMALY_QUIET_DAYS } from '../../jobs/anomalyDetection/run'
import { claimAlert } from '../alertDedupe'

describe('anomaly alert dedupe', () => {
  beforeEach(() => {
    sent.clear()
    sendAlert.mockReset()
    now = Date.parse('2026-12-14T12:00:00Z')
    yesterday = { cost: 200, revenue: 100 }
    baseline = { cost: 700, revenue: 2100 }
  })

  it('claimAlert uses one atomic upsert with the quiet period', async () => {
    expect(await claimAlert('c1', 'anomaly:spend_up', 3)).toBe(true)
    expect(await claimAlert('c1', 'anomaly:spend_up', 3)).toBe(false)
    const call = query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO sent_alerts'))!
    expect(String(call[0])).toMatch(/ON CONFLICT \(client_id, alert_key\) DO UPDATE SET sent_at = NOW\(\)\s+WHERE sent_alerts\.sent_at <= NOW\(\) - make_interval\(days => \$3\)\s+RETURNING 1/)
  })

  it('sends spend and ROAS lines once, then stays quiet for 3 days', async () => {
    expect(ANOMALY_QUIET_DAYS).toBe(3)
    expect(await detectAnomalies()).toBe(1)
    const body = String(sendAlert.mock.calls[0][2])
    expect(body).toMatch(/Spend up 100%/)
    expect(body).toMatch(/ROAS dropped/)

    sendAlert.mockReset()
    now += 86400000 // next morning, same problem
    expect(await detectAnomalies()).toBe(0)
    expect(sendAlert).not.toHaveBeenCalled()

    now += 2 * 86400000 // 3 days after the first send
    expect(await detectAnomalies()).toBe(1)
  })

  it('claims each line on its own: a new ROAS drop still goes out after a spend alert', async () => {
    yesterday = { cost: 200, revenue: 800 } // spend up, ROAS fine (4.00)
    await detectAnomalies()
    expect(String(sendAlert.mock.calls[0][2])).not.toMatch(/ROAS/)

    sendAlert.mockReset()
    now += 86400000
    yesterday = { cost: 200, revenue: 100 } // spend still up, ROAS now drops
    expect(await detectAnomalies()).toBe(1)
    const body = String(sendAlert.mock.calls[0][2])
    expect(body).toMatch(/ROAS dropped/)
    expect(body).not.toMatch(/Spend up/)
  })

  it('spend up and spend down are separate keys', async () => {
    await detectAnomalies()
    sendAlert.mockReset()
    now += 86400000
    yesterday = { cost: 20, revenue: 60 } // spend down 80%, ROAS 3.00 (fine)
    expect(await detectAnomalies()).toBe(1)
    expect(String(sendAlert.mock.calls[0][2])).toMatch(/Spend down 80%/)
  })
})
