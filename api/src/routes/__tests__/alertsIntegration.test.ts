import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

// A tiny stand-in for client_integrations that applies the upsert's SET the
// way Postgres would: `config || EXCLUDED.config` merges, `EXCLUDED.config`
// replaces.
const rows = new Map<string, Record<string, unknown>>()
const query = vi.fn(async (sql: string, params: unknown[] = []) => {
  if (sql.includes('INSERT INTO client_integrations')) {
    const [clientId, platform, json] = params as [string, string, string]
    const key = `${clientId}:${platform}`
    const incoming = JSON.parse(json) as Record<string, unknown>
    const saved = rows.get(key)
    const merge = /client_integrations\.config\s*\|\|\s*EXCLUDED\.config/.test(sql)
    const next = saved && merge ? { ...saved, ...incoming } : incoming
    rows.set(key, next)
    return { rows: [{ client_id: clientId, platform, config: next }], rowCount: 1 }
  }
  return { rows: [], rowCount: 0 }
})
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...(a as [string, unknown[]])) } }))

import { clientRoutes } from '../clients'

const C = '11111111-2222-4333-8444-555555555555'

function app() {
  const a = Fastify()
  a.decorateRequest('userId', undefined)
  a.register(clientRoutes)
  return a
}

// Bug (2026-12-14 audit): saving the Alerts form replaced the whole alerts
// config, wiping the Slack channel ids Kado had saved there itself.
describe('POST /clients/:id/integrations/alerts', () => {
  beforeEach(() => {
    rows.clear()
    rows.set(`${C}:alerts`, {
      slack_team_channel_id: 'CTEAM',
      slack_client_channel_id: 'CCLIENT',
      slack_team_welcome: 'CTEAM',
      alert_email: 'old@partnerwithgcg.com',
      alert_phone: '+15550000000',
    })
  })

  it('keeps keys the form never sends (Kado-built channel ids)', async () => {
    const res = await app().inject({
      method: 'POST',
      url: `/clients/${C}/integrations/alerts`,
      payload: { alert_email: 'team@partnerwithgcg.com' },
    })
    expect(res.statusCode).toBe(200)
    const saved = rows.get(`${C}:alerts`)!
    expect(saved).toMatchObject({ slack_team_channel_id: 'CTEAM', slack_client_channel_id: 'CCLIENT', slack_team_welcome: 'CTEAM' })
    expect(saved.alert_email).toBe('team@partnerwithgcg.com')
  })

  it('sends all 4 form keys, so a field left blank is cleared', async () => {
    await app().inject({ method: 'POST', url: `/clients/${C}/integrations/alerts`, payload: { alert_email: 'team@partnerwithgcg.com' } })
    const saved = rows.get(`${C}:alerts`)!
    expect(saved.alert_phone).toBe('')
    expect(saved.slack_webhook_url).toBe('')
    expect(saved.slack_client_webhook_url).toBe('')
    expect(saved).not.toHaveProperty('client_auto_send') // retired (fix/client-facing)
  })

  it('refuses an alert email outside the GCG team domains and saves nothing', async () => {
    const res = await app().inject({ method: 'POST', url: `/clients/${C}/integrations/alerts`, payload: { alert_email: 'owner@gmail.com' } })
    expect(res.statusCode).toBe(400)
    expect(rows.get(`${C}:alerts`)!.alert_email).toBe('old@partnerwithgcg.com')
  })

  it('creates the row when there is none', async () => {
    rows.clear()
    await app().inject({ method: 'POST', url: `/clients/${C}/integrations/alerts`, payload: { alert_phone: '+15551112222' } })
    expect(rows.get(`${C}:alerts`)).toMatchObject({ alert_phone: '+15551112222', alert_email: '' })
  })
})
