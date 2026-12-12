import { describe, it, expect, vi, beforeEach } from 'vitest'

const query = vi.fn()
const slackCall = vi.fn()
const ensureIcaRun = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../slackChannels', () => ({ slackCall: (...a: unknown[]) => slackCall(...a) }))
vi.mock('../ica/pipeline', () => ({ ensureIcaRun: (...a: unknown[]) => ensureIcaRun(...a) }))
const postWelcome = vi.fn()
vi.mock('../setupSlack/run', () => ({ postWelcome: (...a: unknown[]) => postWelcome(...a) }))

import { accessChecklist, joinMessage, onMemberJoined, ownerAccess, whoToAddLine } from '../slackJoin'

describe('client join welcome', () => {
  it('asks ecommerce for Shopify, service businesses for their CRM', () => {
    expect(accessChecklist('ecommerce').join()).toContain('Shopify')
    expect(accessChecklist('call').join()).toContain('Google Business Profile')
    expect(accessChecklist('info_product').join()).toContain('booking calendar')
    expect(accessChecklist('lead_gen').join()).not.toContain('Shopify')
  })
  it('tags them and links kickoff and the ICA form when there is one', () => {
    const m = joinMessage('U1', 'Sam', 'OKO', ['x'], 'https://k/ica/t')
    expect(m).toContain('<@U1>')
    expect(m).toContain('Book your kickoff call')
    expect(m).toContain('https://k/ica/t')
    expect(joinMessage('U1', '', 'OKO', ['x'], null)).not.toContain('ICA')
  })
  it('puts the ICA first, kickoff second, access third, and says why', () => {
    const m = joinMessage('U1', 'Sam', 'OKO', ['x'], 'https://k/ica/t')
    expect(m).toMatch(/1\. <https:\/\/k\/ica\/t\|Fill out the ICA questionnaire>/)
    expect(m).toContain("it's how we learn your customers, everything we build starts from it")
    expect(m).toMatch(/2\. <[^|]+\|Book your kickoff call>/)
    expect(m).toContain('3. Give us access')
    const noIca = joinMessage('U1', 'Sam', 'OKO', ['x'], null)
    expect(noIca).toMatch(/1\. <[^|]+\|Book your kickoff call>/)
    expect(noIca).toContain('2. Give us access')
    expect(m).not.toContain('—')
  })
  it('lists only the account owner as who to add, after the checklist', () => {
    const owner = ownerAccess({ email: 'owner@example.com', access_email: 'access@example.com', meta_business_id: '1234567890' })
    expect(owner).toEqual({ email: 'access@example.com', metaBusinessId: '1234567890' })
    const m = joinMessage('U1', 'Sam', 'OKO', ['*Shopify:* x'], 'https://k/ica/t', owner, 'ecommerce')
    expect(m.indexOf('Who to add')).toBeGreaterThan(m.indexOf('*Shopify:* x'))
    expect(m).toContain(
      'Add GCG on every platform above: Meta partner access with Business ID 1234567890, and access@example.com for Shopify, Klaviyo, Google and TikTok.'
    )
    expect(m).not.toContain('—')
    expect(joinMessage('U1', 'Sam', 'OKO', ['x'], null, null)).not.toContain('Who to add')
  })
  it('falls back to the login email, and names CRM, website and Google for non-store clients', () => {
    const owner = ownerAccess({ email: 'owner@example.com', access_email: null, meta_business_id: null })!
    expect(whoToAddLine(owner, 'lead_gen')).toBe('Add GCG on every platform above: owner@example.com for your CRM, website and Google.')
    expect(ownerAccess({ email: null, access_email: ' ', meta_business_id: null })).toBeNull()
    expect(ownerAccess(undefined)).toBeNull()
  })
})

describe('onMemberJoined', () => {
  beforeEach(() => {
    query.mockReset()
    slackCall.mockReset()
    ensureIcaRun.mockReset()
    postWelcome.mockReset()
  })
  const clientRow = { rows: [{ client_id: 'c1', name: 'oko', niche: 'ecommerce', joined: [] }] }

  it('skips a full member of our own workspace', async () => {
    query.mockResolvedValueOnce(clientRow)
    slackCall.mockImplementation(async (method: string) =>
      method === 'users.info'
        ? { user: { is_bot: false, is_restricted: false, is_ultra_restricted: false, team_id: 'T_GCG', profile: { first_name: 'Teammate' } } }
        : { team_id: 'T_GCG' }
    )
    expect(await onMemberJoined({ user: 'U_STAFF', channel: 'C1' })).toBe('skipped')
    expect(query).toHaveBeenCalledTimes(1) // never claimed
    expect(postWelcome).not.toHaveBeenCalled()
    expect(ensureIcaRun).not.toHaveBeenCalled()
  })

  it('posts once for a guest, with the ICA first and the owner to add', async () => {
    query
      .mockResolvedValueOnce(clientRow)
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [{ email: 'owner@example.com', access_email: 'lead@example.com', meta_business_id: '111222333' }] })
    ensureIcaRun.mockResolvedValue({ url: 'https://k/ica/t', created: false })
    slackCall.mockImplementation(async (method: string) =>
      method === 'users.info'
        ? { user: { is_restricted: true, team_id: 'T_GCG', profile: { first_name: 'Cara' } } }
        : method === 'auth.test'
          ? { team_id: 'T_GCG' }
          : { ok: true }
    )
    expect(await onMemberJoined({ user: 'U_GUEST', channel: 'C1' })).toBe('posted')
    const post = postWelcome.mock.calls[0][0] as { clientId: string; channel: string; fallback: string; intro: string; icaUrl: string; whoToAdd: string }
    expect(post).toMatchObject({ clientId: 'c1', channel: 'C1', icaUrl: 'https://k/ica/t' })
    expect(post.intro).toContain('<@U_GUEST>')
    expect(post.intro).toContain('OKO')
    expect(post.fallback).toContain('1. <https://k/ica/t|')
    expect(post.whoToAdd).toContain('Meta partner access with Business ID 111222333, and lead@example.com for Shopify')
    expect(post.fallback).not.toContain('(Owner)')
  })
})
