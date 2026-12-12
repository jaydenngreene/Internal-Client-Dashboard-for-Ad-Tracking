import { describe, expect, it, vi, beforeEach } from 'vitest'

const query = vi.fn()
const slackCall = vi.fn()
const postColored = vi.fn(async () => {})
const getSlackConfig = vi.fn()
vi.mock('../../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../../slackUpdates', () => ({ getSlackConfig: (...a: unknown[]) => getSlackConfig(...a) }))
vi.mock('../../slackChannels', async (orig) => ({
  ...(await orig<typeof import('../../slackChannels')>()),
  slackCall: (...a: unknown[]) => slackCall(...a),
}))
vi.mock('../../slackPost', async (orig) => ({
  ...(await orig<typeof import('../../slackPost')>()),
  postColored: (...a: unknown[]) => postColored(...(a as [])),
}))

import { pingOwnerForRules, rulesPingText } from '../pipeline'

const owner = { rows: [{ email: 'owner@example.com', access_email: 'access@example.com', slug: 'acme', channel_id: 'C_GCG' }] }

describe('ICA done: rules file ping for the owner', () => {
  beforeEach(() => {
    query.mockReset()
    slackCall.mockReset()
    postColored.mockClear()
    getSlackConfig.mockResolvedValue({ teamUrl: 'slack-channel:C_GCG', clientUrl: null, clientAutoSend: false })
  })

  it('posts once in #gcg- tagging the owner, with both paths', async () => {
    query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce(owner)
    slackCall.mockResolvedValueOnce({ ok: true, user: { id: 'U_OWNER' } })
    expect(await pingOwnerForRules('client-1', 'Acme', 'run-1')).toBe(true)
    expect(slackCall).toHaveBeenCalledWith('users.lookupByEmail', { email: 'owner@example.com' }, true)
    const [url, msg] = postColored.mock.calls[0] as unknown as [string, { body: string }]
    expect(url).toBe('slack-channel:C_GCG')
    expect(msg.body).toContain('<@U_OWNER> The Acme ICA is in.')
    expect(msg.body).toContain('E:\\Clients\\acme\\context\\rules.md')
    expect(msg.body).toContain('gcg-agents `clients/acme/rules.md` with `client.json` (Kado client id client-1, #gcg-acme (C_GCG))')
    expect(msg.body).not.toContain('—')
  })

  it('does not post twice for the same run', async () => {
    query.mockResolvedValueOnce({ rowCount: 0 })
    expect(await pingOwnerForRules('client-1', 'Acme', 'run-1')).toBe(false)
    expect(postColored).not.toHaveBeenCalled()
  })

  it('falls back to no tag when Slack has no user with those emails', async () => {
    query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce(owner)
    slackCall.mockRejectedValue(new Error('users_not_found'))
    await pingOwnerForRules('client-1', 'Acme', 'run-2')
    expect(slackCall).toHaveBeenCalledTimes(2) // login email, then access email
    const [, msg] = postColored.mock.calls[0] as unknown as [string, { body: string }]
    expect(msg.body.startsWith('The Acme ICA is in.')).toBe(true)
  })

  it('skips when the client has no team channel', async () => {
    getSlackConfig.mockResolvedValue({ teamUrl: null, clientUrl: null, clientAutoSend: false })
    expect(await pingOwnerForRules('client-1', 'Acme', 'run-3')).toBe(false)
    expect(query).not.toHaveBeenCalled()
  })

  it('works without a channel id', () => {
    expect(rulesPingText({ slackUserId: null, clientName: 'Acme', clientId: 'x', slug: 'acme', channelId: null })).toContain('(Kado client id x, #gcg-acme)')
  })
})
