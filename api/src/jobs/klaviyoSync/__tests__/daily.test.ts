import { describe, expect, it } from 'vitest'
import { buildDailyRows, MessageInfo } from '../daily'

const messages = new Map<string, MessageInfo>([
  ['m1', { campaignId: 'c1', campaignName: 'BFCM', channel: 'email' }],
  ['m2', { campaignId: 'c2', campaignName: 'Text drop', channel: 'sms' }],
])
const dates = ['2026-12-01T00:00:00-05:00', '2026-12-02T00:00:00-05:00']

describe('Klaviyo daily rows', () => {
  it('one row per message per ET day, sends on the send day and orders on the order day', () => {
    const rows = buildDailyRows(messages, {
      recipients: { dates, groups: [{ messageId: 'm1', values: [1000, 0] }] },
      opens: { dates, groups: [{ messageId: 'm1', values: [400, 50] }] },
      clicks: { dates, groups: [{ messageId: 'm1', values: [40, 5] }] },
      orders: { dates, groups: [{ messageId: 'm1', values: [3, 2] }, { messageId: 'm2', values: [0, 1] }] },
      revenue: { dates, groups: [{ messageId: 'm1', values: [150.5, 99.999] }, { messageId: 'm2', values: [0, 30] }] },
    })
    expect(rows).toEqual([
      { campaignId: 'c1', campaignName: 'BFCM', messageId: 'm1', channel: 'email', date: '2026-12-01', recipients: 1000, opens: 400, clicks: 40, revenue: 150.5, orders: 3 },
      { campaignId: 'c1', campaignName: 'BFCM', messageId: 'm1', channel: 'email', date: '2026-12-02', recipients: 0, opens: 50, clicks: 5, revenue: 100, orders: 2 },
      { campaignId: 'c2', campaignName: 'Text drop', messageId: 'm2', channel: 'sms', date: '2026-12-02', recipients: 0, opens: 0, clicks: 0, revenue: 30, orders: 1 },
    ])
  })
  it('flow messages (not a campaign) are skipped, and summing days never repeats a send', () => {
    const rows = buildDailyRows(messages, { recipients: { dates, groups: [{ messageId: 'flow9', values: [500, 500] }, { messageId: 'm1', values: [1000, 0] }] } })
    expect(rows.map((r) => r.messageId)).toEqual(['m1'])
    expect(rows.reduce((s, r) => s + r.recipients, 0)).toBe(1000)
  })
})

describe('Klaviyo $message carries the campaign id', () => {
  it('groups keyed by campaign id are matched (flow message ids are skipped)', async () => {
    const { withCampaignIds } = await import('../daily')
    const lookup = withCampaignIds(new Map([['msg1', { campaignId: 'camp1', campaignName: 'BFCM', channel: 'email' as const }]]))
    const rows = buildDailyRows(lookup, {
      recipients: { dates: ['2026-12-01T00:00:00-05:00'], groups: [{ messageId: 'camp1', values: [500] }, { messageId: 'flowmsg', values: [9] }] },
    })
    expect(rows).toEqual([expect.objectContaining({ campaignId: 'camp1', messageId: 'camp1', recipients: 500 })])
  })
})
