import { describe, it, expect, vi, beforeEach } from 'vitest'

const query = vi.fn()
const slackCall = vi.fn()
const getClientRole = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../slackChannels', () => ({ slackCall: (...a: unknown[]) => slackCall(...a) }))
vi.mock('../access', async (orig) => ({ ...(await orig<typeof import('../access')>()), getClientRole: (...a: unknown[]) => getClientRole(...a) }))

import { canDecidePlan, canDecidePlanRole, PLAN_DENIED } from '../creativeTesting/planAccess'
import { kadoUserFor } from '../videoAds/gate'

const CLIENT = '11111111-1111-4111-8111-111111111111'

beforeEach(() => {
  query.mockReset()
  slackCall.mockReset()
  getClientRole.mockReset()
  delete process.env.KADO_CREATIVE_APPROVERS
  slackCall.mockResolvedValue({ user: { profile: { email: 'Sam@PartnerWithGCG.com' } } })
  query.mockResolvedValue({ rows: [{ id: 'kado-user-1' }] })
})

describe('who decides on the weekly plan', () => {
  it('creative strategists, account leads, admins and the owner; never media buyers or viewers', () => {
    expect(canDecidePlanRole('creative_strategist')).toBe(true)
    expect(canDecidePlanRole('account_lead')).toBe(true)
    expect(canDecidePlanRole('admin')).toBe(true)
    expect(canDecidePlanRole('owner')).toBe(true)
    expect(canDecidePlanRole('media_buyer')).toBe(false)
    expect(canDecidePlanRole('viewer')).toBe(false)
    expect(canDecidePlanRole(null)).toBe(false)
  })

  it('uses the Kado role on that client, matched by the Slack email', async () => {
    getClientRole.mockResolvedValue('creative_strategist')
    expect(await canDecidePlan('U1', CLIENT)).toEqual({ ok: true })
    expect(query.mock.calls[0][1]).toEqual(['sam@partnerwithgcg.com'])
    expect(getClientRole).toHaveBeenCalledWith(CLIENT, 'kado-user-1')
  })

  it('refuses a media buyer with the reason', async () => {
    getClientRole.mockResolvedValue('media_buyer')
    expect(await canDecidePlan('U1', CLIENT)).toEqual({ ok: false, message: PLAN_DENIED })
  })

  it('refuses Slack guests and people with no Kado login', async () => {
    slackCall.mockResolvedValue({ user: { is_restricted: true, profile: { email: 'x@y.com' } } })
    expect((await canDecidePlan('U1', CLIENT)).ok).toBe(false)
    slackCall.mockResolvedValue({ user: { profile: { email: 'new@partnerwithgcg.com' } } })
    query.mockResolvedValue({ rows: [] })
    const r = await canDecidePlan('U1', CLIENT)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.message).toContain('No Kado login uses new@partnerwithgcg.com')
  })

  it('lets the KADO_CREATIVE_APPROVERS list through without a lookup', async () => {
    process.env.KADO_CREATIVE_APPROVERS = 'U9'
    expect(await canDecidePlan('U9', CLIENT)).toEqual({ ok: true })
    expect(slackCall).not.toHaveBeenCalled()
  })

  it('refuses when the plan item is gone', async () => {
    expect(await canDecidePlan('U1', null)).toEqual({ ok: false, message: 'That plan is gone.' })
  })
})

describe('making ads still needs media buyer or higher', () => {
  it('a creative strategist cannot make ads from Slack', async () => {
    getClientRole.mockResolvedValue('creative_strategist')
    const r = await kadoUserFor('U1', CLIENT)
    expect(r.ok).toBe(false)
    getClientRole.mockResolvedValue('media_buyer')
    expect(await kadoUserFor('U1', CLIENT)).toEqual({ ok: true, kadoUserId: 'kado-user-1' })
  })
})
