import { describe, it, expect, vi, beforeEach } from 'vitest'

const query = vi.fn()
const findChannelId = vi.fn()
const invite = vi.fn()
const slackCall = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../slackChannels', () => ({
  findChannelId: (...a: unknown[]) => findChannelId(...a),
  invite: (...a: unknown[]) => invite(...a),
  slackCall: (...a: unknown[]) => slackCall(...a),
}))

import { addToCreativeChannel, afterRoleSet, CREATIVE_CHANNEL } from '../creativeChannel'

const tick = () => new Promise((r) => setImmediate(r))

beforeEach(() => {
  for (const f of [query, findChannelId, invite, slackCall]) f.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

describe('the creative strategist role adds people to #gcg-creative', () => {
  it('is #gcg-creative by default', () => {
    expect(CREATIVE_CHANNEL).toBe('gcg-creative')
  })

  it('only the Creative strategist role triggers it', async () => {
    const add = vi.fn().mockResolvedValue(undefined)
    for (const role of ['viewer', 'media_buyer', 'account_lead', 'admin']) afterRoleSet('u1', role, add)
    await tick()
    expect(add).not.toHaveBeenCalled()
    afterRoleSet('u1', 'creative_strategist', add)
    await tick()
    expect(add).toHaveBeenCalledWith(['u1'])
  })

  it('a failure never reaches the caller', async () => {
    const add = vi.fn().mockRejectedValue(new Error('slack down'))
    expect(() => afterRoleSet(['u1'], 'creative_strategist', add)).not.toThrow()
    await tick()
    expect(add).toHaveBeenCalled()
  })

  it('invites each person by their Kado email, and lists anyone with no Slack account', async () => {
    query.mockResolvedValue({ rows: [{ email: 'sam@partnerwithgcg.com' }, { email: 'nobody@partnerwithgcg.com' }] })
    findChannelId.mockResolvedValue('C123')
    slackCall.mockImplementation(async (_m: string, p: { email: string }) => {
      if (p.email === 'sam@partnerwithgcg.com') return { user: { id: 'USAM' } }
      throw new Error('users_not_found')
    })
    const r = await addToCreativeChannel(['u1', 'u2', 'u1'])
    expect(query.mock.calls[0][1]).toEqual([['u1', 'u2']])
    expect(findChannelId).toHaveBeenCalledWith('gcg-creative')
    expect(invite).toHaveBeenCalledWith('C123', ['USAM'])
    expect(r).toEqual({ added: ['sam@partnerwithgcg.com'], skipped: [{ email: 'nobody@partnerwithgcg.com', reason: 'No Slack account uses this email.' }], error: null })
  })

  it("says so when Kado can't find the channel or isn't in it, and invites nobody", async () => {
    query.mockResolvedValue({ rows: [{ email: 'sam@partnerwithgcg.com' }] })
    findChannelId.mockResolvedValue(null)
    const r = await addToCreativeChannel(['u1'])
    expect(r.error).toContain('Add the Kado app to #gcg-creative')
    expect(invite).not.toHaveBeenCalled()
  })

  it('never removes anyone', async () => {
    query.mockResolvedValue({ rows: [{ email: 'sam@partnerwithgcg.com' }] })
    findChannelId.mockResolvedValue('C123')
    slackCall.mockResolvedValue({ user: { id: 'USAM' } })
    await addToCreativeChannel(['u1'])
    expect(slackCall.mock.calls.map((c) => c[0])).not.toContain('conversations.kick')
  })
})
