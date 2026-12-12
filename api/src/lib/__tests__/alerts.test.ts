import { describe, it, expect, vi, beforeEach } from 'vitest'

const query = vi.fn()
const postColored = vi.fn(async () => {})
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../email', () => ({ sendEmail: vi.fn(async () => {}) }))
vi.mock('../slackPost', async (orig) => ({
  ...(await orig<typeof import('../slackPost')>()),
  postColored: (...a: unknown[]) => postColored(...(a as [])),
}))

import { sendAlert } from '../alerts'
import { slackUrls } from '../slackPost'

describe('slackUrls', () => {
  it('uses the webhook if set, otherwise the channel Kado built', () => {
    expect(slackUrls({ slack_webhook_url: 'https://hooks/team', slack_team_channel_id: 'C1' }).teamUrl).toBe('https://hooks/team')
    expect(slackUrls({ slack_webhook_url: ' ', slack_team_channel_id: 'C1' }).teamUrl).toBe('slack-channel:C1')
    expect(slackUrls({ slack_client_channel_id: 'C2' }).clientUrl).toBe('slack-channel:C2')
    expect(slackUrls({ slack_client_webhook_url: 'https://hooks/client', slack_client_channel_id: 'C2' }).clientUrl).toBe('https://hooks/client')
    expect(slackUrls(null)).toEqual({ teamUrl: null, clientUrl: null })
  })
})

describe('sendAlert', () => {
  beforeEach(() => {
    query.mockReset()
    postColored.mockClear()
  })

  it('posts to the Kado-built #gcg- channel when there is no webhook', async () => {
    query.mockResolvedValueOnce({ rows: [{ config: { slack_team_channel_id: 'C_TEAM', slack_client_channel_id: 'C_CLIENT' } }] })
    await sendAlert('c1', 'Tracking may be broken', 'msg')
    expect(postColored).toHaveBeenCalledTimes(1)
    expect((postColored.mock.calls[0] as unknown[])[0]).toBe('slack-channel:C_TEAM')
  })

  it('still prefers the team webhook', async () => {
    query.mockResolvedValueOnce({ rows: [{ config: { slack_webhook_url: 'https://hooks/team', slack_team_channel_id: 'C_TEAM' } }] })
    await sendAlert('c1', 'Title', 'msg')
    expect((postColored.mock.calls[0] as unknown[])[0]).toBe('https://hooks/team')
  })

  it('skips Slack when neither is set', async () => {
    query.mockResolvedValueOnce({ rows: [{ config: {} }] })
    await sendAlert('c1', 'Title', 'msg')
    expect(postColored).not.toHaveBeenCalled()
  })
})
