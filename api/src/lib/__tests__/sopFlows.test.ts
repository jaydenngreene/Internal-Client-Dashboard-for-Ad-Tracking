import { beforeEach, describe, expect, it, vi } from 'vitest'

// Flows with the database, Meta and Slack mocked. No live calls.
const query = vi.fn()
const posted: { url: string; body: string; title?: string; blocks?: unknown[] }[] = []
const graph = vi.fn()

vi.mock('../../db', () => ({
  db: {
    query: (...a: unknown[]) => query(...a),
    connect: async () => ({ query: (...a: unknown[]) => query(...a), release: () => undefined }),
  },
}))
vi.mock('../slackPost', async (orig) => ({
  ...(await orig<typeof import('../slackPost')>()),
  postColored: async (url: string, m: { body: string; title?: string; blocks?: unknown[] }) => {
    posted.push({ url, body: m.body, title: m.title, blocks: m.blocks })
  },
}))
vi.mock('../creativeTesting/metaBuilder', () => ({ metaGraph: (...a: unknown[]) => graph(...a) }))
vi.mock('../creativeTesting/variations', () => ({ offerFor: async () => null, offerBlocks: () => [] }))
const liveBudget = vi.fn(async () => ({ daily: 100 as number | null, hasLifetimeBudget: false }))
vi.mock('../adBudget', async (orig) => ({ ...(await orig<typeof import('../adBudget')>()), getDailyBudgetBase: () => liveBudget() }))
vi.mock('../slackChannels', () => ({ slackCall: vi.fn(async (method: string) => (method === 'users.info' ? { user: { profile: { email: 'mb@gcg.test' } } } : { user: { id: 'ULEAD' } })) }))

import { recordBudgetChange } from '../budgetChanges'
import { snapshotClient } from '../budgetSnapshots'
import { guardBudgetChange } from '../rulebook/cooldown'
import { auditClient } from '../metaRulesAudit'
import { duplicateBreakout } from '../breakout'
import { runFollowups } from '../recFollowups'
import { actOnPauseCard } from '../pauseOrRollback'
import { checkMonthlyRaise } from '../budgetAware'
import { decodeLL } from '../learningLimited'

const sqls = () => query.mock.calls.map((c) => String(c[0]))
const TEAM = { rows: [{ config: { slack_webhook_url: 'https://hooks.slack.com/services/T/B/X' } }] }

/** Route each SQL to an answer by a substring. */
function route(map: [RegExp, unknown][]) {
  query.mockImplementation(async (sql: string) => {
    for (const [re, rows] of map) if (re.test(sql)) return typeof rows === 'function' ? (rows as () => unknown)() : rows
    return { rows: [], rowCount: 0 }
  })
}

beforeEach(() => {
  query.mockReset()
  graph.mockReset()
  posted.length = 0
})

describe('recordBudgetChange: change log and cut follow-up', () => {
  it('a Kado cut is logged, posted to the team channel and gets a 3-day follow-up', async () => {
    route([
      [/INSERT INTO budget_changes/, { rows: [{ id: 'bc1' }] }],
      [/platform = 'alerts'/, TEAM],
      [/client_rule_settings/, { rows: [] }],
    ])
    const id = await recordBudgetChange({ clientId: 'c1', platform: 'facebook_ads', objectId: '1', objectName: 'Broad', beforeDaily: 100, afterDaily: 80, by: { label: 'Jo', via: 'slack' } })
    expect(id).toBe('bc1')
    expect(posted[0].body).toContain('Budget `Broad`: $100.00 to $80.00/day (-20%), by Jo in Kado (Slack)')
    const fu = query.mock.calls.find((c) => /INSERT INTO rec_followups/.test(String(c[0])))!
    expect(String(fu[0])).toContain("'cut'")
    expect((fu[1] as unknown[])[8]).toMatch(/^\d{4}-\d{2}-\d{2}$/) // ET due date
  })
  it('a raise gets no follow-up', async () => {
    route([[/INSERT INTO budget_changes/, { rows: [{ id: 'bc2' }] }], [/platform = 'alerts'/, TEAM]])
    await recordBudgetChange({ clientId: 'c1', platform: 'facebook_ads', objectId: '1', beforeDaily: 80, afterDaily: 96, by: { label: 'Jo', via: 'dashboard' } })
    expect(sqls().some((s) => /rec_followups/.test(s))).toBe(false)
  })
})

describe('budget snapshots: Ads Manager changes', () => {
  it('logs a budget Kado did not change as via ads_manager and saves the snapshot', async () => {
    const seen = new Date(Date.now() - 15 * 60000)
    route([
      [/SELECT object_id, daily_budget, seen_at FROM budget_snapshots/, { rows: [{ object_id: 'a', daily_budget: '100', seen_at: seen }, { object_id: 'b', daily_budget: '50', seen_at: seen }] }],
      [/SELECT object_id, created_at FROM budget_changes/, { rows: [{ object_id: 'b', created_at: new Date() }] }],
      [/INSERT INTO budget_changes/, { rows: [{ id: 'x' }] }],
      [/platform = 'alerts'/, TEAM],
    ])
    const n = await snapshotClient('c1', async () => [
      { objectId: 'a', level: 'adset', name: 'A', campaignId: 'k', daily: 150 },
      { objectId: 'b', level: 'adset', name: 'B', campaignId: 'k', daily: 40 },
    ])
    expect(n).toBe(1)
    const ins = query.mock.calls.find((c) => /INSERT INTO budget_changes/.test(String(c[0])))!
    expect(ins[1]).toEqual(['c1', 'facebook_ads', 'a', 100, 150, 'Someone', 'ads_manager', 'A'])
    expect(posted[0].body).toContain('in Meta Ads Manager')
    expect(sqls().filter((s) => /INSERT INTO budget_snapshots/.test(s))).toHaveLength(2)
  })
})

describe('guardBudgetChange counts Ads Manager rows', () => {
  it('refuses a change 10 hours after any logged change', async () => {
    route([
      [/FROM budget_changes/, { rows: [{ object_id: 'o', created_at: new Date(Date.now() - 10 * 3600000), before_daily: '100', after_daily: '150' }] }],
      [/client_rule_settings/, { rows: [] }],
    ])
    const g = await guardBudgetChange('c1', 'o', 150, 165)
    expect(g.ok).toBe(false)
    if (!g.ok) expect(g.message).toMatch(/Next change allowed \w{3} \w{3} \d+, \d+:\d\d (AM|PM) ET/)
  })
})

describe('Meta rules audit stores and posts once (mocked GET)', () => {
  it('reads, judges, stores, posts', async () => {
    route([
      [/platform = 'facebook_ads'/, { rows: [{ config: { access_token: 't', ad_account_id: '123' } }] }],
      [/client_rule_settings/, { rows: [] }],
      [/FROM clients WHERE id/, { rows: [{ target_cpa: '40' }] }],
      [/INSERT INTO meta_rule_audits/, { rows: [{ posted: false }] }],
      [/platform = 'alerts'/, TEAM],
    ])
    const fetchRules = vi.fn(async () => [{ id: '1', name: 'Revive', status: 'ENABLED', evaluation_spec: { filters: [{ field: 'campaign.name', operator: 'NOT_CONTAIN', value: 'TEST_' }] }, execution_spec: { execution_type: 'UNPAUSE' } }])
    const f = await auditClient('c1', new Date('2026-12-14T15:00:00Z'), fetchRules)
    expect(fetchRules).toHaveBeenCalledWith('t', 'act_123')
    expect(f?.map((x) => x.kind)).toEqual(['unpause'])
    expect(posted[0].title).toBe('Meta automated rules: weekly check')
    const ins = query.mock.calls.find((c) => /INSERT INTO meta_rule_audits/.test(String(c[0])))!
    expect((ins[1] as unknown[])[1]).toBe('2026-12-14') // ET Monday
    expect(graph).not.toHaveBeenCalled()
  })
})

describe('breakout duplicate (mocked Meta)', () => {
  it('copies paused into the same campaign, sets the budget, then turns it on', async () => {
    route([
      [/UPDATE breakout_copies SET status = 'building'/, { rows: [{ id: 'b1', client_id: 'c1', source_adset_id: '111', source_name: 'Winner', campaign_id: '999', source_daily: '100', status: 'building', verdict: null }] }],
      [/platform = 'facebook_ads'/, { rows: [{ config: { access_token: 't', ad_account_id: 'act_1' } }] }],
      [/platform = 'alerts'/, TEAM],
    ])
    graph.mockImplementation(async (_m: string, path: string) => (path === '111/copies' ? { copied_adset_id: '222' } : { success: true }))
    const r = await duplicateBreakout('b1', 2, { label: 'Jo', via: 'slack' })
    expect(r.ok).toBe(true)
    expect(graph.mock.calls.map((c) => [c[0], c[1], c[3]])).toEqual([
      ['POST', '111/copies', { deep_copy: true, status_option: 'PAUSED', campaign_id: '999', rename_options: { rename_suffix: '_Breakout' } }],
      ['POST', '222', { daily_budget: '20000' }],
      ['POST', '222', { status: 'ACTIVE' }],
    ])
    expect(sqls().some((s) => /INSERT INTO rec_followups/.test(s) && /'breakout'/.test(s))).toBe(true)
    expect(posted[0].body).toContain('Duplicated `Winner` at $200.00/day')
  })
  it('a double click copies once', async () => {
    route([[/UPDATE breakout_copies SET status = 'building'/, { rows: [] }]])
    const r = await duplicateBreakout('b1', 1.5, { label: 'Jo', via: 'slack' })
    expect(r.ok).toBe(false)
    expect(graph).not.toHaveBeenCalled()
  })
})

// ---------- Pause or roll back (3 days after a cut) ----------

const FU = '77777777-7777-7777-7777-777777777777'
const fuRow = (o: Record<string, unknown> = {}) => ({
  id: FU, client_id: 'c1', kind: 'cut', platform: 'facebook_ads', level: 'adset', object_id: '555', object_name: 'Broad',
  before_daily: '120', after_daily: '100', due_on: '2026-12-14', created_at: '2026-12-10T20:00:00Z', breakout_id: null, ...o,
})
const verdictRow = (action: string, ruleId: string) => ({
  as_of: '2026-12-14', level: 'adset', entity_id: '555', entity_name: 'Broad', campaign_id: 'c9', campaign_name: 'Prospecting', adset_id: null,
  rule_id: ruleId, rule_name: ruleId === 'budget_pause' ? 'Still 20%+ over target 3 days after a cut: pause or roll back' : 'Between break-even and target: hold, make new versions',
  action, decision_source: 'kado', numbers: [{ key: 'cpa7day', label: '7-day CPA', value: 42, unit: 'usd' }], other_numbers: [{ key: 'cpa7day', label: '7-day CPA', value: 45, unit: 'usd' }],
  step: null, new_daily_budget: null, recheck_on: null, options: [], blocked: null, details: { dailyBudget: 100 },
})
const NOW_ET = new Date('2026-12-14T10:20:00Z') // 5:20 AM ET
const ok = async () => ({ ok: true, asOf: '2026-12-14' })

function followupRoutes(verdicts: unknown[], changes: unknown[] = []) {
  route([
    [/FROM rec_followups WHERE status = 'pending' AND kind IN/, { rows: [fuRow()] }],
    [/FROM rule_evaluations e JOIN clients/, { rows: [] }],
    [/FROM rule_evaluations\s+WHERE client_id = \$1 AND status = 'ok'/, { rows: [{ as_of: '2026-12-14', status: 'ok', decision_source: 'kado', finished_at: null, target: { cpa: 30, roas: 3, source: 'real_30d', breakEvenKnown: true }, data_label: null }] }],
    [/FROM rule_verdicts WHERE client_id = \$1 AND as_of = \$2 AND entity_id = \$3/, { rows: verdicts }],
    [/FROM budget_changes/, { rows: changes }],
    [/platform = 'alerts'/, TEAM],
  ])
}

describe('cut follow-up job (5:20 AM ET, on the 4:45 verdicts)', () => {
  const changes = [
    { object_id: '555', created_at: '2026-12-05T15:00:00Z', before_daily: '80', after_daily: '120' },
    { object_id: '555', created_at: '2026-12-10T20:00:00Z', before_daily: '120', after_daily: '100' },
  ]
  it('still 20%+ over: posts the Pause or roll back card and stores the roll back amount', async () => {
    followupRoutes([verdictRow('pause', 'budget_pause')], changes)
    const n = await runFollowups(NOW_ET, { require: ok })
    expect(n).toBe(1)
    expect(posted[0].title).toBe('Pause or roll back: Broad')
    expect(posted[0].body).toContain('Target: real 30-day (no manual target)')
    expect(JSON.stringify(posted[0].blocks)).toContain(`sop:fu:rollback:${FU}`)
    const upd = query.mock.calls.find((c) => /UPDATE rec_followups SET status = \$2/.test(String(c[0])))!
    expect((upd[1] as unknown[]).slice(1, 3)).toEqual(['posted', 'over'])
    expect(JSON.parse(String((upd[1] as unknown[])[3])).rollbackTo).toBe(80) // back to before the raise, 20% max
  })
  it('recovered: no card, closed as recovered', async () => {
    followupRoutes([], changes)
    expect(await runFollowups(NOW_ET, { require: ok })).toBe(0)
    expect(posted).toHaveLength(0)
    const upd = query.mock.calls.find((c) => /UPDATE rec_followups SET status = \$2/.test(String(c[0])))!
    expect((upd[1] as unknown[]).slice(1, 3)).toEqual(['done', 'recovered'])
  })
  it('held at or above break-even: no card', async () => {
    followupRoutes([verdictRow('hold', 'hold')], changes)
    expect(await runFollowups(NOW_ET, { require: ok })).toBe(0)
    expect(posted.filter((p) => p.title?.startsWith('Pause or roll back'))).toHaveLength(0)
    const upd = query.mock.calls.find((c) => /UPDATE rec_followups SET status = \$2/.test(String(c[0])))!
    expect((upd[1] as unknown[]).slice(1, 3)).toEqual(['done', 'held'])
  })
  it('in the 72h cooldown (budget changed yesterday): the card has no roll back button', async () => {
    followupRoutes([verdictRow('pause', 'budget_pause')], [...changes, { object_id: '555', created_at: '2026-12-13T15:00:00Z', before_daily: '100', after_daily: '110' }])
    await runFollowups(NOW_ET, { require: ok })
    expect(posted[0].title).toBe('Pause or roll back: Broad')
    const json = JSON.stringify(posted[0].blocks)
    expect(json).not.toContain('sop:fu:rollback')
    expect(json).toContain('sop:fu:pause')
    expect(json).toContain('Next change allowed')
  })
  it('no verdicts today: skips the client and records stale_verdicts', async () => {
    followupRoutes([verdictRow('pause', 'budget_pause')], changes)
    expect(await runFollowups(NOW_ET, { require: async () => ({ ok: false, asOf: '2026-12-14', reason: 'stale_verdicts' as const }) })).toBe(0)
    expect(posted).toHaveLength(0)
    expect(query.mock.calls.some((c) => /INSERT INTO job_runs/.test(String(c[0])) && String((c[1] as unknown[])[1]).startsWith('stale_verdicts'))).toBe(true)
  })
})

describe('Pause or roll back buttons', () => {
  const claimed = (verdict: unknown = { ruleName: 'Still 20%+ over target 3 days after a cut: pause or roll back', rollbackTo: 80 }) =>
    [/UPDATE rec_followups SET status = 'acted'/, { rows: [{ ...fuRow(), verdict }] }] as [RegExp, unknown]
  const meta = [/platform = 'facebook_ads'/, { rows: [{ config: { access_token: 't', ad_account_id: '1' } }] }] as [RegExp, unknown]

  it('Pause: pauses in Meta and logs it', async () => {
    route([claimed(), meta, [/platform = 'alerts'/, TEAM]])
    graph.mockResolvedValue({ success: true })
    const r = await actOnPauseCard(FU, 'pause', { label: 'Jo', via: 'slack' })
    expect(r.ok).toBe(true)
    expect(graph).toHaveBeenCalledWith('POST', '555', 't', { status: 'PAUSED' })
    expect(posted[0].body).toContain('`Broad`')
  })
  it('Roll back the raise: sets the budget, logs it, books the next follow-up', async () => {
    liveBudget.mockResolvedValueOnce({ daily: 100, hasLifetimeBudget: false })
    route([claimed(), meta, [/FROM budget_changes/, { rows: [] }], [/INSERT INTO budget_changes/, { rows: [{ id: 'bc9' }] }], [/platform = 'alerts'/, TEAM]])
    graph.mockResolvedValue({ success: true })
    const r = await actOnPauseCard(FU, 'rollback', { label: 'Jo', via: 'slack' }, NOW_ET)
    expect(r.ok).toBe(true)
    expect(graph).toHaveBeenCalledWith('POST', '555', 't', { daily_budget: '8000' })
    expect(posted[0].body).toContain('$100.00 to $80.00/day')
    expect(sqls().some((x) => /INSERT INTO rec_followups/.test(x))).toBe(true)
  })
  it('Roll back inside the 72h cooldown: refused, nothing changed in Meta, card stays open', async () => {
    liveBudget.mockResolvedValueOnce({ daily: 100, hasLifetimeBudget: false })
    route([claimed(), meta, [/FROM budget_changes/, { rows: [{ object_id: '555', created_at: new Date(NOW_ET.getTime() - 20 * 3600000), before_daily: '90', after_daily: '100' }] }]])
    const r = await actOnPauseCard(FU, 'rollback', { label: 'Jo', via: 'slack' }, NOW_ET)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toMatch(/Next change allowed/)
    expect(graph).not.toHaveBeenCalled()
    expect(sqls().some((x) => /SET status = 'posted'/.test(x))).toBe(true)
  })
  it('Keep and check again in 3 days: books a new follow-up 3 ET days out', async () => {
    route([claimed(), [/client_rule_settings/, { rows: [] }]])
    const r = await actOnPauseCard(FU, 'keep', { label: 'Jo', via: 'slack' }, NOW_ET)
    expect(r.ok).toBe(true)
    const ins = query.mock.calls.find((c) => /INSERT INTO rec_followups/.test(String(c[0])))!
    expect((ins[1] as unknown[])[1]).toBe('2026-12-17')
    expect(graph).not.toHaveBeenCalled()
  })
  it('Dismiss, and a second click acts once', async () => {
    route([claimed()])
    expect((await actOnPauseCard(FU, 'dismiss', { label: 'Jo', via: 'slack' })).ok).toBe(true)
    route([[/UPDATE rec_followups SET status = 'acted'/, { rows: [] }]])
    const again = await actOnPauseCard(FU, 'pause', { label: 'Jo', via: 'slack' })
    expect(again.ok).toBe(false)
    expect(graph).not.toHaveBeenCalled()
  })
})

describe('monthly budget raise: account lead and up', () => {
  it('a media buyer is refused and the account leads are pinged', async () => {
    route([
      [/FROM users WHERE LOWER\(email\)/, { rows: [{ id: 'u1' }] }],
      [/c.owner_user_id = \$2 AS is_owner/, { rows: [{ is_owner: false, collab_role: 'media_buyer', team_role: null }] }],
      [/SELECT DISTINCT u.email/, { rows: [{ email: 'lead@gcg.test' }] }],
    ])
    const r = await checkMonthlyRaise('c1', 'UMB')
    expect(r.allowed).toBe(false)
    if (!r.allowed) {
      expect(r.message).toMatch(/^Ask an account lead/)
      expect(r.ping).toContain('<@ULEAD>')
    }
  })
  it('an account lead may', async () => {
    route([
      [/FROM users WHERE LOWER\(email\)/, { rows: [{ id: 'u1' }] }],
      [/c.owner_user_id = \$2 AS is_owner/, { rows: [{ is_owner: false, collab_role: 'account_lead', team_role: null }] }],
    ])
    expect((await checkMonthlyRaise('c1', 'ULEAD')).allowed).toBe(true)
  })
  it('no Kado login: refused, no ping', async () => {
    route([[/FROM users WHERE LOWER\(email\)/, { rows: [] }]])
    const r = await checkMonthlyRaise('c1', 'UX')
    expect(r.allowed).toBe(false)
    if (!r.allowed) expect(r.ping).toBeNull()
  })
})

describe('Learning Limited combine actions', () => {
  const C = '55555555-5555-5555-5555-555555555555'
  it('picking the ad set opens the choice; the buttons carry cap or full', () => {
    expect(decodeLL(`ll:combine:${C}:120200`, '999')).toEqual({ verb: 'combine', clientId: C, adsetId: '120200', target: '999' })
    expect(decodeLL(`ll:combinego:${C}:120200:999:cap`)).toEqual({ verb: 'combinego', clientId: C, adsetId: '120200', target: '999', mode: 'cap' })
    expect(decodeLL(`ll:combinego:${C}:120200:999:full`)).toMatchObject({ mode: 'full' })
    expect(decodeLL(`ll:combinego:${C}:120200:999:all`)).toBeNull()
    expect(decodeLL(`ll:combinego:${C}:120200:120200:cap`)).toBeNull()
  })
})
