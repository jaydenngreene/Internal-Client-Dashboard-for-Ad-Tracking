import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  claimed: new Set<string>(),
  queries: [] as { sql: string; params: unknown[] }[],
  posts: [] as { url: string; m: { color: string; title?: string; body: string; blocks?: unknown[] } }[],
  slackFails: false,
  health: new Map<string, string | null>(),
}))

vi.mock('../../db', () => ({
  db: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      h.queries.push({ sql, params })
      if (sql.includes('INSERT INTO creative_alerts')) {
        const k = String(params[1])
        if (h.claimed.has(k)) return { rows: [], rowCount: 0 }
        h.claimed.add(k)
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('DELETE FROM creative_alerts')) {
        h.claimed.delete(String(params[1]))
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('INSERT INTO meta_account_health')) {
        h.health.set(`${params[0]}|${params[1]}`, sql.includes('error = NULL') ? null : (params[params.length - 1] as string))
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('SELECT error FROM meta_account_health')) {
        const k = `${params[0]}|${params[1]}`
        return { rows: h.health.has(k) ? [{ error: h.health.get(k) }] : [], rowCount: 1 }
      }
      if (sql.includes('SELECT name FROM clients')) return { rows: [{ name: 'Acme Co' }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }),
  },
}))
vi.mock('../sop/meta', () => ({ metaFor: vi.fn(async () => ({ config: {}, token: 'fake-token', account: 'act_1' })) }))
vi.mock('../slackUpdates', () => ({ getSlackConfig: vi.fn(async () => ({ teamUrl: 'slack-channel:TEAM', clientUrl: 'slack-channel:CLIENT' })) }))
vi.mock('../slackPost', async (orig) => ({
  ...(await orig<typeof import('../slackPost')>()),
  postColored: vi.fn(async (url: string, m: { color: string; title?: string; body: string; blocks?: unknown[] }) => {
    if (h.slackFails) throw new Error('Slack webhook failed (500)')
    h.posts.push({ url, m })
  }),
}))

import {
  accountAlertKey, accountPost, accountStatusText, adAlertKey, checkClientRejections, countRecentAds, feedbackReasons, fetchAccount,
  fetchFlaggedAds, freshReadOpts, isParamError, readFailedKey, readFailedPost, metaTime, noDash, postable, rateAlertKey, ratePost, rateLevel, rejectedAdsPost, rejectionRate, MAX_LISTED, type FlaggedAd, type Graph,
} from '../creativeTesting/rejectionMonitor'
import { MetaError } from '../creativeTesting/metaBuilder'
import { SLACK_COLORS } from '../slackPost'

const DASH = /[–—]/
const NOW = new Date('2026-12-23T11:10:00Z') // 6:10 AM ET
const ad = (p: Partial<FlaggedAd> = {}): FlaggedAd => ({
  id: '120001', name: 'OKO_Bloat_Hook1', status: 'DISAPPROVED', campaignName: 'TEST_COLD', adsetName: 'T_26W52_A1',
  reasons: ['Personal attributes: Ads must not imply personal attributes'], createdTime: '2026-12-20T10:00:00-0500', updatedTime: '2026-12-21T09:00:00-0500', ...p,
})

describe('rejection rate and levels', () => {
  it('rate is rejected over made, null when nothing was made', () => {
    expect(rejectionRate(20, 1)).toBe(0.05)
    expect(rejectionRate(0, 0)).toBeNull()
    expect(rejectionRate(4, 9)).toBe(1)
  })
  it('5% warns, 10% is urgent, only with 10+ ads made', () => {
    expect(rateLevel(100, 4)).toBe('ok')
    expect(rateLevel(100, 5)).toBe('warning')
    expect(rateLevel(100, 9)).toBe('warning')
    expect(rateLevel(100, 10)).toBe('urgent')
    expect(rateLevel(10, 1)).toBe('urgent')
    expect(rateLevel(9, 5)).toBe('too_few')
    expect(rateLevel(0, 0)).toBe('too_few')
  })
})

describe('de-dup keys', () => {
  it('each ad once (shared with the creative test alerts), the rate once per level per week, the account per day', () => {
    expect(adAlertKey('120001')).toBe('meta_rejected:120001')
    expect(rateAlertKey('warning', '2026-12-21')).toBe('meta_reject_rate:warning:2026-12-21')
    expect(rateAlertKey('urgent', '2026-12-21')).not.toBe(rateAlertKey('warning', '2026-12-21'))
    expect(accountAlertKey(2, '2026-12-23')).toBe('meta_account:2:2026-12-23')
    expect(accountAlertKey(2, '2026-12-24')).not.toBe(accountAlertKey(2, '2026-12-23'))
  })
})

describe("Meta's review feedback as readable reasons", () => {
  it('global and per placement, codes as words, no repeats', () => {
    expect(
      feedbackReasons({
        global: { PERSONAL_ATTRIBUTES: 'Ads must not imply   personal attributes.', 'Health and wellness': 'Claims need proof.' },
        placement_specific: { instagram: { UNREALISTIC_OUTCOMES: '' } },
      })
    ).toEqual(['Personal attributes: Ads must not imply personal attributes.', 'Health and wellness: Claims need proof.', 'On Instagram: Unrealistic outcomes'])
    expect(feedbackReasons({ global: { A: 'x' } }, [{ error_summary: 'Payment failed', error_message: 'Update the card' }])).toEqual(['A: x', 'Payment failed: Update the card'])
    expect(feedbackReasons({ 'Misleading claims': 'Misleading claims' })).toEqual(['Misleading claims'])
    expect(feedbackReasons(null)).toEqual([])
    expect(feedbackReasons({ global: { X: 'one' } }, [{ error_message: 'one more' }, { error_message: 'one more' }])).toEqual(['X: one', 'one more'])
  })
  it("strips dashes out of Meta's own text", () => {
    const r = feedbackReasons({ global: { Policy: 'No before — after images – ever' } })
    expect(r.join(' ')).not.toMatch(DASH)
    expect(noDash('a — b')).toBe('a, b')
  })
  it('account status and reason in plain words', () => {
    expect(accountStatusText(1, 0).label).toBe('Active')
    expect(accountStatusText(2, 1).label).toBe("Disabled: Meta turned the ad account off (Meta's reason: ad policy problems)")
    expect(accountStatusText(3, null).fix).toMatch(/Billing/)
    expect(accountStatusText(55, null).label).toBe('Not active (Meta status 55)')
  })
})

describe('Slack posts', () => {
  it('new rejected ads: name, campaign, reason, fix', () => {
    const p = rejectedAdsPost('Acme Co', [ad()])
    expect(p.color).toBe(SLACK_COLORS.urgent)
    expect(p.title).toBe(':no_entry: *Meta rejected 1 ad: Acme Co*')
    expect(p.body).toContain('*OKO_Bloat_Hook1* (Rejected)\nCampaign: TEST_COLD · Ad set: T_26W52_A1\n*Why:* Personal attributes: Ads must not imply personal attributes')
    expect(p.body).toContain('request a review in Ads Manager')
    expect(p.body).toContain("Don't keep re-submitting the same ad")
    expect(JSON.stringify(p)).not.toMatch(DASH)
  })
  it('caps the list and says how many more', () => {
    const many = Array.from({ length: MAX_LISTED + 3 }, (_, i) => ad({ id: String(i), name: `Ad ${i}`, status: i === 0 ? 'WITH_ISSUES' : 'DISAPPROVED', reasons: [] }))
    const p = rejectedAdsPost('Acme', many)
    expect(p.title).toBe(':no_entry: *Meta rejected or flagged 13 ads: Acme*')
    expect(p.body).toContain('And 3 more.')
    expect(p.body).toContain("Meta didn't give a reason")
    expect(p.blocks.length).toBe(MAX_LISTED + 2)
  })
  it('escapes names for Slack', () => {
    expect(rejectedAdsPost('A & <B>', [ad({ name: 'x<y>' })]).title).toBe(':no_entry: *Meta rejected 1 ad: A &amp; &lt;B&gt;*')
  })
  it('rate warning is yellow, urgent is red, and both say the levels are GCG\'s own', () => {
    const w = ratePost('Acme', 40, 3, 'warning')
    expect(w.color).toBe(SLACK_COLORS.followUp)
    expect(w.body).toContain('3 of the 40 ads made in the last 30 days were rejected (7.5%)')
    expect(w.body).toContain("Meta doesn't publish an exact limit. These levels are GCG's own: 5% is a warning, 10% is urgent")
    const u = ratePost('Acme', 20, 4, 'urgent')
    expect(u.color).toBe(SLACK_COLORS.urgent)
    expect(u.title).toBe(':rotating_light: *Meta rejection rate is very high: Acme*')
    expect(JSON.stringify([w, u])).not.toMatch(DASH)
  })
  it('account not active is urgent', () => {
    const p = accountPost('Acme', 2, 1)
    expect(p.color).toBe(SLACK_COLORS.urgent)
    expect(p.body).toContain("*Status:* Disabled: Meta turned the ad account off (Meta's reason: ad policy problems). No ads run until this is fixed.")
    expect(p.body).toContain('every morning until the account is active again')
    expect(JSON.stringify(p)).not.toMatch(DASH)
  })
})

describe('reading Meta (fake graph)', () => {
  it('pages through flagged ads with the status filter', async () => {
    const calls: Record<string, unknown>[] = []
    const graph: Graph = async (_m, path, _t, params = {}) => {
      calls.push({ path, ...params })
      if (!params.after) {
        return { data: [{ id: '1', name: 'A', effective_status: 'DISAPPROVED', ad_review_feedback: { global: { X: 'y' } }, campaign: { name: 'C' }, adset: { name: 'S' } }], paging: { next: 'n', cursors: { after: 'c2' } } }
      }
      return { data: [{ id: '2', effective_status: 'WITH_ISSUES', issues_info: [{ error_summary: 'Bad link' }] }, { id: '3', effective_status: 'ACTIVE' }] }
    }
    const ads = await fetchFlaggedAds(graph, 'act_1', 'fake-token')
    expect(calls[0].path).toBe('act_1/ads')
    expect(calls[0].effective_status).toEqual(['DISAPPROVED', 'WITH_ISSUES'])
    expect(String(calls[0].fields)).toContain('ad_review_feedback')
    expect(calls[1].after).toBe('c2')
    expect(ads.map((a) => [a.id, a.status, a.campaignName, a.reasons])).toEqual([
      ['1', 'DISAPPROVED', 'C', ['X: y']],
      ['2', 'WITH_ISSUES', null, ['Bad link']],
    ])
  })

  it('counts ads made in 30 days, and falls back when Meta refuses the created_time filter', async () => {
    const rows = [
      { id: '1', effective_status: 'DISAPPROVED', created_time: '2026-12-20T10:00:00-0500' },
      { id: '2', effective_status: 'ACTIVE', created_time: '2026-12-01T10:00:00-0500' },
      { id: '3', effective_status: 'DISAPPROVED', created_time: '2026-10-01T10:00:00-0400' },
    ]
    let filtered = 0
    const graph: Graph = async (_m, _p, _t, params = {}) => {
      if (params.filtering) {
        filtered++
        throw new MetaError('Invalid filtering field', 100, false)
      }
      return { data: rows }
    }
    expect(await countRecentAds(graph, 'act_1', 't', NOW)).toEqual({ made: 2, rejected: 1 })
    expect(filtered).toBe(1)
  })

  it('reads the account status', async () => {
    const graph: Graph = async () => ({ account_status: 2, disable_reason: '1', id: 'act_1' })
    expect(await fetchAccount(graph, 'act_1', 't')).toEqual({ status: 2, disableReason: 1 })
  })

  it('Meta times with -0500 offsets parse; only recently touched ads post', () => {
    expect(metaTime('2026-12-20T10:00:00-0500')).toBe(Date.parse('2026-12-20T15:00:00Z'))
    const old = ad({ id: 'old', createdTime: '2025-01-01T00:00:00+0000', updatedTime: '2025-02-01T00:00:00+0000' })
    expect(postable([ad(), old], NOW).map((a) => a.id)).toEqual(['120001'])
  })
})

describe('the daily check (fake Meta, fake Slack, fake db)', () => {
  beforeEach(() => {
    h.claimed.clear()
    h.queries.length = 0
    h.posts.length = 0
    h.slackFails = false
    h.health.clear()
  })

  const fakeMeta = (o: { status?: number; flagged?: Record<string, unknown>[]; recent?: Record<string, unknown>[] }): Graph =>
    async (_m, path, _t, params = {}) => {
      if (path === 'act_1') return { account_status: o.status ?? 1, disable_reason: 0 }
      if (params.effective_status) return { data: o.flagged ?? [] }
      return { data: o.recent ?? [] }
    }
  const recent = (n: number, rejected: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `r${i}`, effective_status: i < rejected ? 'DISAPPROVED' : 'ACTIVE', created_time: '2026-12-15T10:00:00-0500' }))

  it('nothing posts when nothing is wrong, but the day is stored', async () => {
    const s = await checkClientRejections('c1', NOW, fakeMeta({ recent: recent(30, 1) }))
    expect(s).toMatchObject({ made30: 30, rejected30: 1, level: 'ok', accountStatus: 1, posted: [] })
    expect(h.posts).toEqual([])
    expect(h.queries.some((q) => q.sql.includes('INSERT INTO meta_account_health'))).toBe(true)
  })

  it('posts each rejected ad once, the rate once a week, the account every day, all to the team channel', async () => {
    const flagged = [{ id: '9', name: 'Hook A', effective_status: 'DISAPPROVED', ad_review_feedback: { global: { X: 'y' } }, created_time: '2026-12-20T10:00:00-0500', updated_time: '2026-12-21T10:00:00-0500' }]
    const meta = fakeMeta({ status: 2, flagged, recent: recent(20, 3) })
    const first = await checkClientRejections('c1', NOW, meta)
    expect(first.posted).toEqual(['meta_account:2:2026-12-23', 'meta_reject_rate:urgent:2026-12-21', 'meta_rejected:9'])
    expect(h.posts.every((p) => p.url === 'slack-channel:TEAM')).toBe(true)
    expect(h.posts.map((p) => p.m.color)).toEqual([SLACK_COLORS.urgent, SLACK_COLORS.urgent, SLACK_COLORS.urgent])
    expect(JSON.stringify(h.posts)).not.toMatch(DASH)

    h.posts.length = 0
    expect((await checkClientRejections('c1', NOW, meta)).posted).toEqual([])
    const tomorrow = new Date('2026-12-24T11:10:00Z')
    expect((await checkClientRejections('c1', tomorrow, meta)).posted).toEqual(['meta_account:2:2026-12-24'])
  })

  it('gives the claims back when Slack fails, so the next run tries again', async () => {
    h.slackFails = true
    const meta = fakeMeta({ recent: recent(20, 1) })
    const s = await checkClientRejections('c1', NOW, meta)
    expect(s.posted).toEqual([])
    expect(s.errors[0]).toMatch(/Slack/)
    expect(h.claimed.size).toBe(0)
    h.slackFails = false
    expect((await checkClientRejections('c1', NOW, meta)).posted).toEqual(['meta_reject_rate:warning:2026-12-21'])
  })

  it('a token problem is stored for the page, with no Slack post', async () => {
    const graph: Graph = async () => {
      throw new MetaError('Error validating access token: Session has expired', 190, false)
    }
    const s = await checkClientRejections('c1', NOW, graph)
    expect(s.errors[0]).toMatch(/Session has expired/)
    expect(h.posts).toEqual([])
    expect(JSON.stringify(h.queries)).not.toContain('fake-token')
  })
})

describe('when Meta refuses a field or the filter', () => {
  const flaggedRow = { id: '1', name: 'A', effective_status: 'DISAPPROVED', ad_review_feedback: { global: { X: 'y' } } }
  const refusing = (o: { issuesInfo?: boolean; statusFilter?: boolean }, calls: Record<string, unknown>[]): Graph =>
    async (_m, _p, _t, params = {}) => {
      calls.push(params)
      if (o.issuesInfo && String(params.fields).includes('issues_info')) throw new MetaError('(#100) Tried accessing nonexisting field (issues_info)', 100, false)
      if (o.statusFilter && params.effective_status) throw new MetaError('(#100) Param effective_status must be one of ...', 100, false)
      return { data: [flaggedRow, { id: '2', effective_status: 'ACTIVE' }] }
    }

  it('knows a permanent field or parameter error from the rest', () => {
    expect(isParamError(new MetaError('(#100) Tried accessing nonexisting field (issues_info)', 100, false))).toBe(true)
    expect(isParamError(new MetaError('Unknown issues_info thing', null, false))).toBe(true)
    expect(isParamError(new MetaError('(#100) whatever', 100, true))).toBe(false)
    expect(isParamError(new MetaError('Session has expired', 190, false))).toBe(false)
    expect(isParamError(new Error('(#100)'))).toBe(false)
  })

  it('retries once without issues_info, and the rest of the run skips it', async () => {
    const calls: Record<string, unknown>[] = []
    const opts = freshReadOpts()
    const graph = refusing({ issuesInfo: true }, calls)
    expect((await fetchFlaggedAds(graph, 'act_1', 't', opts)).map((a) => a.id)).toEqual(['1'])
    expect(calls.length).toBe(2)
    expect(String(calls[1].fields)).not.toContain('issues_info')
    expect(opts).toEqual({ noIssuesInfo: true, noStatusFilter: false })
    calls.length = 0
    await fetchFlaggedAds(graph, 'act_2', 't', opts)
    expect(calls.length).toBe(1)
  })

  it('retries without the effective_status filter and filters here', async () => {
    const calls: Record<string, unknown>[] = []
    const opts = freshReadOpts()
    const ads = await fetchFlaggedAds(refusing({ statusFilter: true }, calls), 'act_1', 't', opts)
    expect(ads.map((a) => [a.id, a.status])).toEqual([['1', 'DISAPPROVED']])
    expect(calls.length).toBe(2)
    expect(calls[1].effective_status).toBeUndefined()
    expect(String(calls[1].fields)).toContain('issues_info')
    expect(opts).toEqual({ noIssuesInfo: false, noStatusFilter: true })
  })

  it('drops both when Meta refuses both, then gives up on a third refusal', async () => {
    const calls: Record<string, unknown>[] = []
    const opts = freshReadOpts()
    expect((await fetchFlaggedAds(refusing({ issuesInfo: true, statusFilter: true }, calls), 'act_1', 't', opts)).length).toBe(1)
    expect(opts).toEqual({ noIssuesInfo: true, noStatusFilter: true })
    const always: Graph = async () => {
      throw new MetaError('(#100) Invalid parameter', 100, false)
    }
    await expect(fetchFlaggedAds(always, 'act_1', 't', freshReadOpts())).rejects.toThrow(/Invalid parameter/)
  })

  it('a token error is not retried', async () => {
    let n = 0
    const graph: Graph = async () => {
      n++
      throw new MetaError('Error validating access token', 190, false)
    }
    await expect(fetchFlaggedAds(graph, 'act_1', 't')).rejects.toThrow()
    expect(n).toBe(1)
  })
})

describe("Meta can't be read 2 days in a row", () => {
  beforeEach(() => {
    h.claimed.clear()
    h.queries.length = 0
    h.posts.length = 0
    h.slackFails = false
    h.health.clear()
  })
  const broken: Graph = async () => {
    throw new MetaError('Error validating access token: Session has expired', 190, false)
  }

  it('the message', () => {
    const p = readFailedPost('Acme', 'Session has expired \u2014 log in again')
    expect(p.color).toBe(SLACK_COLORS.followUp)
    expect(p.body).toBe("Kado couldn't read rejected ads for Acme for 2 days: Session has expired, log in again. Check the Meta connection in Integrations.")
    expect(JSON.stringify(p)).not.toMatch(DASH)
    expect(readFailedKey('2026-12-21')).toBe('meta_read_failed:2026-12-21')
  })

  it('day 1 stays quiet, day 2 posts once in the team channel, then once a week', async () => {
    await checkClientRejections('c1', new Date('2026-12-22T11:10:00Z'), broken)
    expect(h.posts).toEqual([])
    const s = await checkClientRejections('c1', NOW, broken)
    expect(s.posted).toEqual(['meta_read_failed:2026-12-21'])
    expect(h.posts.length).toBe(1)
    expect(h.posts[0].url).toBe('slack-channel:TEAM')
    expect(h.posts[0].m.body).toContain("Kado couldn't read rejected ads for Acme Co for 2 days: Error validating access token")
    expect(JSON.stringify(h.posts)).not.toContain('fake-token')
    await checkClientRejections('c1', new Date('2026-12-24T11:10:00Z'), broken)
    expect(h.posts.length).toBe(1)
  })

  it('a good day in between resets it', async () => {
    const ok: Graph = async (_m, path) => (path === 'act_1' ? { account_status: 1 } : { data: [] })
    await checkClientRejections('c1', new Date('2026-12-21T11:10:00Z'), broken)
    await checkClientRejections('c1', new Date('2026-12-22T11:10:00Z'), ok)
    await checkClientRejections('c1', NOW, broken)
    expect(h.posts).toEqual([])
  })

  it('ads failing while the account reads fine counts too', async () => {
    const adsBroken: Graph = async (_m, path) => {
      if (path === 'act_1') return { account_status: 1 }
      throw new MetaError('Unsupported get request', 100, false)
    }
    await checkClientRejections('c1', new Date('2026-12-22T11:10:00Z'), adsBroken)
    const s = await checkClientRejections('c1', NOW, adsBroken)
    expect(s.posted).toEqual(['meta_read_failed:2026-12-21'])
  })
})
