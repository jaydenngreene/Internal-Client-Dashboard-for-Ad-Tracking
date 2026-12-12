import { beforeEach, describe, expect, it, vi } from 'vitest'

// Two-way sync (2026-12-11): an ICA form submitted, or an auto check that
// passes or breaks, redraws the live Slack checklists right away. And a
// signed Slack click reaches the checklist handler and redraws.

const query = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
const onSetupChanged = vi.fn(async () => {})
const handleChecklistAction = vi.fn()
vi.mock('../setupSlack/run', () => ({
  onSetupChanged: (...a: unknown[]) => onSetupChanged(...(a as [])),
  handleChecklistAction: (...a: unknown[]) => handleChecklistAction(...a),
}))
const setManualItem = vi.fn(async () => true)
vi.mock('../clientSetup', async (orig) => ({ ...(await orig<typeof import('../clientSetup')>()), setManualItem: (...a: unknown[]) => setManualItem(...(a as [])) }))

import crypto from 'node:crypto'
import Fastify from 'fastify'
import { submitForm } from '../ica/pipeline'
import { ICA_QUESTIONS } from '../ica/questions'
import { actionId } from '../setupSlack/render'
import { slackInteractionRoutes } from '../../routes/slackInteractions'

const CLIENT = '11111111-2222-4333-8444-555555555555'
const flush = () => new Promise((r) => setTimeout(r, 20))

beforeEach(() => {
  query.mockReset()
  onSetupChanged.mockClear()
  setManualItem.mockClear()
  handleChecklistAction.mockReset()
})

describe('ICA form submitted', () => {
  it('ticks the ICA item and redraws the Slack lists', async () => {
    query.mockImplementation(async (sql: string) =>
      sql.includes("SET answers = $2::jsonb") ? { rows: [{ id: 'run1', client_id: CLIENT }], rowCount: 1 } : { rows: [], rowCount: 0 }
    )
    const answers = Object.fromEntries(ICA_QUESTIONS.slice(0, 6).map((q) => [q.id, 'an answer']))
    expect(await submitForm('tok', 'Cara', answers)).toBe('ok')
    await flush()
    expect(setManualItem).toHaveBeenCalledWith(CLIENT, 'ica_questionnaire', 'done', 'ICA form (Cara)')
    expect(onSetupChanged).toHaveBeenCalledWith(CLIENT)
  })
})

describe('auto checks', () => {
  it('a check that changes redraws the lists; no change, no redraw', async () => {
    const { refreshChecks } = await import('../clientSetup')
    const prev: { check_key: string; ok: boolean; applies: boolean }[] = []
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT check_key, ok, applies FROM client_health_state')) return { rows: prev }
      if (sql.includes('FROM client_integrations WHERE client_id = $1')) return { rows: [] }
      if (sql.includes('SELECT gcg_start_date')) return { rows: [{ gcg_start_date: null, target_roas: null, target_cpa: null }] }
      if (sql.includes('AS last_spend')) return { rows: [{ last_spend: null, any_spend: false, last_order: null, any_order: false, last_visit: null }] }
      if (sql.includes("platform = 'alerts'")) return { rows: [] }
      return { rows: [] }
    })
    const first = await refreshChecks(CLIENT)
    await flush()
    expect(onSetupChanged).toHaveBeenCalledWith(CLIENT)
    onSetupChanged.mockClear()
    for (const [k, r] of Object.entries(first.results)) prev.push({ check_key: k, ok: r.ok, applies: r.applies })
    await refreshChecks(CLIENT)
    await flush()
    expect(onSetupChanged).not.toHaveBeenCalled()
  })
})

describe('POST /slack/interactions: checklist clicks', () => {
  function signed(body: string) {
    const ts = String(Math.floor(Date.now() / 1000))
    const sig = `v0=${crypto.createHmac('sha256', 'secret').update(`v0:${ts}:${body}`).digest('hex')}`
    return { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': sig }
  }

  it('passes the tick to the checklist and redraws, even when refused', async () => {
    process.env.KADO_SLACK_SIGNING_SECRET = 'secret'
    handleChecklistAction.mockResolvedValue({ ok: false, message: 'Jayden only: only the account owner can tick this.' })
    const fetchMock = vi.fn(async () => new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)
    const app = Fastify()
    await app.register(slackInteractionRoutes)
    const payload = {
      type: 'block_actions',
      user: { id: 'U_BUYER' },
      channel: { id: 'CTEAM' },
      response_url: 'https://hooks.slack.com/actions/x',
      actions: [{ action_id: actionId('team', CLIENT, 'agent_rules'), type: 'checkboxes', selected_options: [{ value: 'done' }] }],
    }
    const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`
    const res = await app.inject({ method: 'POST', url: '/slack/interactions', payload: body, headers: signed(body) })
    expect(res.statusCode).toBe(200)
    await flush()
    expect(handleChecklistAction).toHaveBeenCalledWith({ side: 'team', clientId: CLIENT, key: 'agent_rules', pick: 'done' }, 'U_BUYER', 'CTEAM')
    expect(onSetupChanged).toHaveBeenCalledWith(CLIENT)
    expect(JSON.stringify((fetchMock.mock.calls as unknown as [string, RequestInit][])[0][1].body)).toContain('Jayden only')
    vi.unstubAllGlobals()
    delete process.env.KADO_SLACK_SIGNING_SECRET
  })
})
