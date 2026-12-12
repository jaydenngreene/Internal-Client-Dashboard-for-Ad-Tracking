import { describe, it, expect, vi, beforeEach } from 'vitest'

const query = vi.fn()
const slackCall = vi.fn()
const ensureIcaRun = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../slackChannels', () => ({ slackCall: (...a: unknown[]) => slackCall(...a) }))
vi.mock('../ica/pipeline', () => ({ ensureIcaRun: (...a: unknown[]) => ensureIcaRun(...a) }))

import { accessChecklist, joinMessage, onMemberJoined, peopleToAdd } from '../slackJoin'

const person = (over: Partial<Parameters<typeof peopleToAdd>[0][number]>) => ({
  user_id: 'u1',
  role: 'media_buyer',
  first_name: 'Lee',
  last_name: 'Ad',
  email: 'lead@example.com',
  access_email: null,
  meta_business_id: null,
  ...over,
})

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
  it('lists who to add after the checklist, skipping empty profiles', () => {
    const people = peopleToAdd([
      person({ user_id: 'o', role: 'owner', first_name: 'Olive', last_name: 'Own', email: 'owner@example.com', meta_business_id: '1234567890' }),
      person({ user_id: 'b', role: 'media_buyer', access_email: 'buyer.access@example.com' }),
      person({ user_id: 'b', role: 'admin', access_email: 'buyer.access@example.com' }), // same person twice: highest role wins
      person({ user_id: 'e', role: 'creative_strategist', email: 'empty@example.com' }), // nothing filled in
      person({ user_id: 'v', role: 'viewer', access_email: 'viewer@example.com' }), // viewers don't need access
    ])
    expect(people).toEqual([
      { name: 'Olive Own', role: 'Owner', email: 'owner@example.com', metaBusinessId: '1234567890' },
      { name: 'Lee Ad', role: 'Admin', email: 'buyer.access@example.com', metaBusinessId: null },
    ])
    const m = joinMessage('U1', 'Sam', 'OKO', ['*Shopify:* x'], 'https://k/ica/t', people, 'ecommerce')
    expect(m.indexOf('Who to add')).toBeGreaterThan(m.indexOf('*Shopify:* x'))
    expect(m).toContain(
      'Add each of these on every platform above: Meta partner access with the Business IDs, and the emails for Shopify, Klaviyo, Google and TikTok.'
    )
    expect(m).toContain('• *Olive Own* (Owner): owner@example.com, Meta Business ID 1234567890')
    expect(m).toContain('• *Lee Ad* (Admin): buyer.access@example.com')
    expect(joinMessage('U1', 'Sam', 'OKO', ['x'], null, [])).not.toContain('Who to add')
  })
})

describe('onMemberJoined', () => {
  beforeEach(() => {
    query.mockReset()
    slackCall.mockReset()
    ensureIcaRun.mockReset()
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
    expect(slackCall).not.toHaveBeenCalledWith('chat.postMessage', expect.anything())
    expect(ensureIcaRun).not.toHaveBeenCalled()
  })

  it('posts once for a guest, with the ICA first and the team to add', async () => {
    query
      .mockResolvedValueOnce(clientRow)
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [person({ role: 'owner', access_email: 'lead@example.com', meta_business_id: '111222333' })] })
    ensureIcaRun.mockResolvedValue({ url: 'https://k/ica/t', created: false })
    slackCall.mockImplementation(async (method: string) =>
      method === 'users.info'
        ? { user: { is_restricted: true, team_id: 'T_GCG', profile: { first_name: 'Cara' } } }
        : method === 'auth.test'
          ? { team_id: 'T_GCG' }
          : { ok: true }
    )
    expect(await onMemberJoined({ user: 'U_GUEST', channel: 'C1' })).toBe('posted')
    const post = slackCall.mock.calls.find((c) => c[0] === 'chat.postMessage')![1] as { text: string }
    expect(post.text).toContain('OKO')
    expect(post.text).toContain('1. <https://k/ica/t|')
    expect(post.text).toContain('• *Lee Ad* (Owner): lead@example.com, Meta Business ID 111222333')
  })
})
