import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const query = vi.fn()
const connQuery = vi.fn()
const release = vi.fn()
vi.mock('../../db', () => ({
  db: { query: (...a: unknown[]) => query(...a), connect: async () => ({ query: (...a: unknown[]) => connQuery(...a), release }) },
}))
vi.mock('../../lib/budgetChanges', () => ({ kadoActor: async () => ({ label: 'Jordan Lead', via: 'dashboard' }) }))
vi.mock('../../lib/rulebook/target', () => ({ getRulebookTarget: async () => ({ cpa: 30, roas: 3, source: 'manual_roas', breakEvenKnown: false }) }))

import { ruleSettingsRoutes } from '../ruleSettings'
import { neededFor } from '../../lib/access'
import { RESOLVERS } from '../../lib/ownership'

async function app() {
  const a = Fastify()
  a.decorateRequest('userId', undefined)
  a.addHook('preHandler', async (req) => {
    ;(req as unknown as { userId: string }).userId = 'u1'
  })
  await a.register(ruleSettingsRoutes)
  return a
}

beforeEach(() => {
  query.mockReset()
  connQuery.mockReset()
  release.mockReset()
  connQuery.mockResolvedValue({ rows: [] })
})

describe('GET /clients/:id/rule-settings', () => {
  it('shows defaults, overrides, the values in use, the target and the log', async () => {
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM clients')) return { rows: [{ '?column?': 1 }] }
      if (sql.includes('FROM client_rule_settings_log')) return { rows: [{ key: 'fatigueFrequencyCold', old_value: null, new_value: 2.5, changed_by_label: 'Seeded', created_at: new Date('2026-12-14T12:00:00Z') }] }
      if (sql.includes('FROM client_rule_settings')) return { rows: [{ overrides: { fatigueFrequencyCold: 2.5, fatigueFrequencyWarm: 3.5 } }] }
      return { rows: [] }
    })
    const res = await (await app()).inject({ method: 'GET', url: '/clients/c1/rule-settings' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.settings.fatigueFrequencyCold).toBe(2.5)
    expect(body.defaults.fatigueFrequencyCold).toBe(3)
    expect(body.overrides).toEqual({ fatigueFrequencyCold: 2.5, fatigueFrequencyWarm: 3.5 })
    expect(body.spec.scaleRefreshDays).toMatchObject({ min: 14, max: 28 })
    expect(body.target).toMatchObject({ cpa: 30, breakEvenKnown: false })
    expect(body.log[0]).toMatchObject({ key: 'fatigueFrequencyCold', to: 2.5, changedBy: 'Seeded' })
  })
  it('404 for an unknown client', async () => {
    query.mockResolvedValue({ rows: [] })
    expect((await (await app()).inject({ method: 'GET', url: '/clients/nope/rule-settings' })).statusCode).toBe(404)
  })
})

describe('PATCH /clients/:id/rule-settings', () => {
  beforeEach(() => {
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM clients')) return { rows: [{ '?column?': 1 }] }
      if (sql.includes('FROM client_rule_settings')) return { rows: [{ overrides: { cooldownHours: 48 } }] }
      return { rows: [] }
    })
  })
  it('saves the overrides and logs each change in one transaction', async () => {
    const res = await (await app()).inject({ method: 'PATCH', url: '/clients/c1/rule-settings', payload: { overrides: { cooldownHours: null, scaleRefreshDays: 14 } } })
    expect(res.statusCode).toBe(200)
    expect(res.json().settings).toMatchObject({ cooldownHours: 72, scaleRefreshDays: 14 })
    const sqls = connQuery.mock.calls.map((c) => String(c[0]))
    expect(sqls[0]).toBe('BEGIN')
    expect(sqls.filter((s) => s.includes('INSERT INTO client_rule_settings_log'))).toHaveLength(2)
    expect(sqls.at(-1)).toBe('COMMIT')
    const upsert = connQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO client_rule_settings ('))!
    expect(JSON.parse(upsert[1][1])).toEqual({ scaleRefreshDays: 14 })
    expect(upsert[1][2]).toBe('u1')
    const log = connQuery.mock.calls.find((c) => String(c[0]).includes('client_rule_settings_log'))!
    expect(log[1]).toEqual(['c1', 'cooldownHours', '48', 'null', 'u1', 'Jordan Lead'])
    expect(release).toHaveBeenCalled()
  })
  it('400 on a bad value, nothing saved', async () => {
    const res = await (await app()).inject({ method: 'PATCH', url: '/clients/c1/rule-settings', payload: { overrides: { scaleRefreshDays: 40 } } })
    expect(res.statusCode).toBe(400)
    expect(res.json().errors).toEqual(['scaleRefreshDays must be between 14 and 28'])
    expect(connQuery).not.toHaveBeenCalled()
  })
})

describe('rule-settings access', () => {
  it('account leads and up may change settings; anyone with the client may view', () => {
    expect(neededFor('PATCH', '/clients/:id/rule-settings')).toBe('account_lead')
    expect(neededFor('GET', '/clients/:id/rule-settings')).toBe('view')
  })
  it('the route is checked against the client it names', () => {
    expect(RESOLVERS['/clients/:id/rule-settings']).toBe('client')
  })
})
