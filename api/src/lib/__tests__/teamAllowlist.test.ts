import { describe, it, expect, vi, beforeEach } from 'vitest'

const query = vi.fn()
const sendEmail = vi.fn(async () => {})
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../email', () => ({ sendEmail: (...a: unknown[]) => sendEmail(...(a as [])) }))
vi.mock('../slackPost', async (orig) => ({ ...(await orig<typeof import('../slackPost')>()), postColored: vi.fn(async () => {}) }))

import {
  alertDestinations,
  alertTargetsError,
  checkAlertPhone,
  emailOnAllowlist,
  getTeamAllowlist,
  normalizePhone,
  parseAllowlistInput,
  teamEmailError,
  teamEmailRefusal,
} from '../teamAllowlist'
import { createInvite } from '../invites'
import { sendAlert } from '../alerts'

/** app_settings rows for the allowlist query; anything else gets `rest`. */
function settings(domains: unknown, phones: unknown, rest: (sql: string) => unknown = () => ({ rows: [] })) {
  query.mockImplementation(async (q: unknown) => {
    const sql = String(q)
    if (sql.includes('FROM app_settings')) {
      const rows = []
      if (domains !== undefined) rows.push({ key: 'gcg_email_domains', value: domains })
      if (phones !== undefined) rows.push({ key: 'team_alert_phones', value: phones })
      return { rows }
    }
    return rest(sql)
  })
}

describe('team allowlist rules', () => {
  it('matches the email domain exactly', () => {
    const d = ['partnerwithgcg.com']
    expect(emailOnAllowlist('Jay@PartnerWithGCG.com', d)).toBe(true)
    expect(emailOnAllowlist('jay@evil-partnerwithgcg.com', d)).toBe(false)
    expect(emailOnAllowlist('jay@partnerwithgcg.com.evil.io', d)).toBe(false)
    expect(emailOnAllowlist('jay@gmail.com', d)).toBe(false)
    expect(emailOnAllowlist('not-an-email', d)).toBe(false)
    expect(teamEmailRefusal('owner@clientbrand.com', d)).toMatch(/GCG team only/)
    expect(teamEmailRefusal('a@partnerwithgcg.com', d)).toBeNull()
  })

  it('normalizes phones and checks them against the team list', () => {
    expect(normalizePhone('(555) 123-4567')).toBe('+15551234567')
    expect(normalizePhone('+1 555 123 4567')).toBe('+15551234567')
    expect(normalizePhone('123')).toBeNull()
    expect(checkAlertPhone('555-123-4567', ['+15551234567'])).toEqual({ ok: true, unconfigured: false })
    expect(checkAlertPhone('555-999-0000', ['+15551234567']).ok).toBe(false)
    // Empty list = not configured yet: allowed (the caller logs it).
    expect(checkAlertPhone('555-999-0000', [])).toEqual({ ok: true, unconfigured: true })
    expect(checkAlertPhone('nope', []).ok).toBe(false)
  })

  it('checks Team page saves', () => {
    expect(parseAllowlistInput({ domains: ['@PartnerWithGCG.com', 'partnerwithgcg.com'] })).toEqual({ ok: true, domains: ['partnerwithgcg.com'] })
    expect(parseAllowlistInput({ domains: [] }).ok).toBe(false)
    expect(parseAllowlistInput({ domains: ['not a domain'] }).ok).toBe(false)
    expect(parseAllowlistInput({ phones: ['555 123 4567'] })).toEqual({ ok: true, phones: ['+15551234567'] })
    expect(parseAllowlistInput({ phones: [] })).toEqual({ ok: true, phones: [] })
    expect(parseAllowlistInput({ phones: ['12'] }).ok).toBe(false)
  })
})

describe('getTeamAllowlist', () => {
  beforeEach(() => query.mockReset())

  it('defaults to partnerwithgcg.com when the setting is missing or the read fails', async () => {
    settings(undefined, undefined)
    expect(await getTeamAllowlist()).toEqual({ domains: ['partnerwithgcg.com'], phones: [] })
    query.mockRejectedValueOnce(new Error('relation "app_settings" does not exist'))
    expect((await getTeamAllowlist()).domains).toEqual(['partnerwithgcg.com'])
  })

  it('refuses non-GCG emails for logins', async () => {
    settings(['partnerwithgcg.com'], [])
    expect(await teamEmailError('new@partnerwithgcg.com')).toBeNull()
    expect(await teamEmailError('client@brand.com')).toMatch(/@partnerwithgcg\.com/)
  })
})

describe('alert email and phone are team-only', () => {
  beforeEach(() => {
    query.mockReset()
    sendEmail.mockClear()
  })

  it('on save', async () => {
    settings(['partnerwithgcg.com'], ['+15551234567'])
    expect(await alertTargetsError({})).toBeNull()
    expect(await alertTargetsError({ alert_email: 'ops@partnerwithgcg.com', alert_phone: '555-123-4567' })).toBeNull()
    expect(await alertTargetsError({ alert_email: 'owner@clientbrand.com' })).toMatch(/GCG team/)
    expect(await alertTargetsError({ alert_phone: '555-000-1111' })).toMatch(/team phone/)
  })

  it('an empty phone list does not block SMS (not configured yet), and is logged', async () => {
    settings(['partnerwithgcg.com'], [])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await alertTargetsError({ alert_phone: '555-000-1111' })).toBeNull()
    expect(await alertDestinations('c1', { alert_phone: '555-000-1111' })).toEqual({ email: null, phone: '555-000-1111' })
    expect(warn.mock.calls.some((c) => /not configured yet/.test(String(c[0])) && !/555-000-1111/.test(String(c[0])))).toBe(true)
    warn.mockRestore()
  })

  it('at send time: a client email saved before the rule is not sent', async () => {
    settings(['partnerwithgcg.com'], ['+15551234567'], (sql) =>
      sql.includes("platform = 'alerts'") ? { rows: [{ config: { alert_email: 'owner@clientbrand.com', alert_phone: '555-000-1111' } }] } : { rows: [] }
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    await sendAlert('c1', 'Title', 'msg')
    expect(sendEmail).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled() // no Twilio call
    fetchSpy.mockRestore()
    warn.mockRestore()
  })

  it('at send time: a GCG email still goes out', async () => {
    settings(['partnerwithgcg.com'], [], (sql) => (sql.includes("platform = 'alerts'") ? { rows: [{ config: { alert_email: 'ops@partnerwithgcg.com' } }] } : { rows: [] }))
    await sendAlert('c1', 'Title', 'msg')
    expect(sendEmail).toHaveBeenCalledWith('ops@partnerwithgcg.com', 'Title', expect.any(String))
  })
})

describe('createInvite', () => {
  beforeEach(() => query.mockReset())

  it('throws for a non-GCG email before writing anything', async () => {
    settings(['partnerwithgcg.com'], [])
    await expect(
      createInvite({ ownerUserId: 'o', invitedBy: 'o', email: 'client@brand.com', firstName: 'A', lastName: 'B', role: 'viewer', allClients: false, clientIds: [] })
    ).rejects.toThrow(/GCG team only/)
    expect(query.mock.calls.some((c) => String(c[0]).includes('team_invites'))).toBe(false)
  })
})
