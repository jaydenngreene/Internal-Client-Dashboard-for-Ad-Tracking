import { timingSafeEqual } from 'node:crypto'
import { getMetaTimezone } from '../lib/metrics/metaTimezone'
import { revenueBasisStatus } from '../lib/metrics/storeRevenue'
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { assertDbTimezone, db } from '../db'
import { wholePurchases } from '../lib/metrics/roas'
import { getPaceReport } from '../lib/pace'
import { addDays, cpaOf, getWindowPerformance, revenueOf, roasOf, salesOf, todayIn } from '../lib/recommendations/performance'
import { getClientTarget } from '../lib/recommendations/targets'
import { getDecisionSourceState, getVerdicts, latestEvaluation, verdictsAsOf, type SavedVerdict } from '../lib/rulebook/store'
import { getCostReport, type CostReport } from '../lib/costs/report'
import { starvedSection, type StarvedSection } from '../lib/starvedAdsets'
import { verdictRuleLine, verdictSourceLine, factValue } from '../lib/rulebook/cards'
import { SOURCE_LABEL } from '../lib/rulebook/source'
import { BREAK_EVEN_UNKNOWN, REAL_TARGET_LINE } from '../lib/rulebook/explain'
import { fetchFacebookActiveAds, fetchFacebookAdsets, fetchFacebookCampaignBudgets, CampaignBudget, FacebookAdset } from '../jobs/adCosts/facebook'
import { getCartStats, getSlackConfig } from '../lib/slackUpdates'
import { postColored, SLACK_COLORS } from '../lib/slackPost'
import { BriefInput, buildDailyBrief, checkTurnOffs, validateBriefInput } from '../lib/dailyBrief'
import { recentlyHandled } from '../lib/handled'
import { closeResolved, getLiveMeta, hasSpend, isOff, LiveMeta } from '../lib/liveAds'
import { listOpenTodos } from '../lib/briefTodos'
import { creativeAgentRoutes } from './creativeAgent'
import { aiTeamAgentRoutes } from './aiTeam'
import { trackingMutedSql } from '../lib/prelaunch'

// Agent API (2026-12-09), mounted at /api/v1/agents. Used by the GCG overnight
// cloud agents (repo jaydenngreene/gcg-agents): daily brief, data health
// check, bug-fix pass. Separate key (AGENT_API_KEY) from API_SECRET so agent
// access can be revoked on its own.
//
// Read-only except for posting to Slack, and posting is limited on purpose:
// a client's TEAM channel (never the client-facing one) or #dev-internal.
// Webhook URLs never leave the server.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_TITLE = 300
const MAX_BODY = 12000

export type ColorKey = keyof typeof SLACK_COLORS

function keyMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function requireAgentKey(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const expected = process.env.AGENT_API_KEY
  const header = req.headers.authorization
  const given = header?.startsWith('Bearer ') ? header.slice(7) : ''
  // Unset key = agent API off. Short keys are refused so a typo'd env var
  // can't leave it guessable.
  if (!expected || expected.length < 32 || !given || !keyMatches(given, expected)) {
    return reply.code(401).send({ error: 'Unauthorized' })
  }
}

interface PostBody {
  color?: string
  title?: string
  body?: string
}

export function validatePost(b: PostBody | undefined): { ok: true; color: string; title: string; body: string } | { ok: false; error: string } {
  if (!b || typeof b.body !== 'string' || !b.body.trim()) return { ok: false, error: 'body required' }
  if (typeof b.color !== 'string' || !(b.color in SLACK_COLORS)) {
    return { ok: false, error: `color must be one of: ${Object.keys(SLACK_COLORS).join(', ')}` }
  }
  const title = typeof b.title === 'string' ? b.title.trim() : ''
  if (title.length > MAX_TITLE) return { ok: false, error: `title over ${MAX_TITLE} chars` }
  if (b.body.length > MAX_BODY) return { ok: false, error: `body over ${MAX_BODY} chars` }
  return { ok: true, color: SLACK_COLORS[b.color as ColorKey], title, body: b.body }
}

function adRow(e: Parameters<typeof revenueOf>[0], liveMeta: LiveMeta | null) {
  const ctr = e.impressions > 0 ? (e.clicks / e.impressions) * 100 : null
  return {
    name: e.adName ?? e.adId ?? '(unnamed ad)',
    adId: e.adId,
    platform: e.platform,
    // false = paused, archived or deleted in Meta now; null = can't tell.
    live: liveMeta && e.platform === 'facebook_ads' && e.adId ? !isOff(liveMeta, 'ads', e.platform, e.adId) : null,
    campaign: e.campaignName,
    campaignId: e.campaignId,
    adset: e.adsetName,
    adsetId: e.adsetId,
    spend: round(e.spend),
    revenue: round(revenueOf(e)),
    // Whole purchases (2026-12-14): blended model credit is rounded, never 2.4 sales.
    purchases: wholePurchases(salesOf(e)),
    roas: nullableRound(roasOf(e)),
    costPerPurchase: nullableRound(cpaOf(e)),
    impressions: e.impressions,
    clicks: e.clicks,
    ctrPct: nullableRound(ctr),
    frequency: nullableRound(e.avgFrequency),
  }
}

const round = (v: number, dp = 2) => Math.round(v * 10 ** dp) / 10 ** dp
const nullableRound = (v: number | null) => (v === null || !Number.isFinite(v) ? null : round(v))

type WindowPerf = Awaited<ReturnType<typeof getWindowPerformance>>

async function topAds(clientId: string, from: string, to: string, limit: number, liveMeta: LiveMeta | null) {
  return topAdsFrom(await getWindowPerformance(clientId, from, to), limit, liveMeta)
}

function topAdsFrom(perf: WindowPerf, limit: number, liveMeta: LiveMeta | null) {
  return {
    storeRevenue: round(perf.storeRevenue),
    storeOrders: perf.storeOrders,
    ads: [...perf.ads.values()]
      .filter((e) => e.spend > 0 || revenueOf(e) > 0)
      .sort((a, b) => b.spend - a.spend)
      .slice(0, limit)
      .map((e) => adRow(e, liveMeta)),
  }
}

// Verdicts for /daily (one rulebook, 2026-12-14): every decision the brief
// makes comes from here, already decided by rulebook_evaluate at 4:45 AM ET.
// Each item carries the rule's name and numbers, so a to-do can copy them.
export function verdictItem(v: SavedVerdict) {
  return {
    level: v.level,
    id: v.entityId,
    name: v.entityName,
    campaign: v.campaignName,
    ruleId: v.ruleId,
    ruleName: v.ruleName,
    action: v.action,
    line: verdictRuleLine(v),
    sourceLine: verdictSourceLine(v),
    numbers: v.numbers,
    otherNumbers: v.otherNumbers,
    ...(v.step !== null ? { step: v.step } : {}),
    ...(v.newDailyBudget !== null ? { newDailyBudget: v.newDailyBudget } : {}),
    ...(v.recheckOn ? { recheckOn: v.recheckOn } : {}),
    ...(v.blocked ? { blocked: v.blocked } : {}),
    ...(v.options.length ? { options: v.options } : {}),
    ...(v.newWinner ? { newWinner: true } : {}),
    ...(v.pairWith ? { pairWith: v.pairWith } : {}),
  }
}

export function verdictGroups(all: SavedVerdict[]) {
  const by = (...actions: string[]) => all.filter((v) => actions.includes(v.action)).map(verdictItem)
  return {
    turnOff: by('turn_off'),
    watch: by('watch'),
    cut: by('cut', 'rollback'),
    pause: by('pause'),
    raise: by('raise'),
    shift: by('shift'),
    winners: by('winner'),
    hold: by('hold'),
    fatigue: by('fatigued', 'refresh'),
    starved: by('starved'),
    learning: by('learning'),
    waiting: by('wait', 'cooldown'),
    noTarget: by('no_target'),
  }
}

/** Starved ads in the old /daily shape plus the rule, from today's verdicts. */
export function starvedFromVerdicts(all: SavedVerdict[]) {
  return all
    .filter((v) => v.action === 'starved')
    .map((v) => ({
      name: v.entityName ?? v.entityId,
      adId: v.entityId,
      campaign: v.campaignName,
      spend7d: factValue(v, 'spend7day'),
      adsetSpend7d: factValue(v, 'adsetSpend7'),
      daysLive: factValue(v, 'daysLive'),
      ruleName: v.ruleName,
      line: verdictRuleLine(v),
    }))
}

// Budget level of each active Meta campaign (2026-12-10), so a "shift budget
// from ad A to ad B" never gets suggested for two ads in one ad set (Meta has
// no ad-level budget). Null when Meta can't be reached.
export async function campaignBudgets(clientId: string): Promise<CampaignBudget[]> {
  const { rows } = await db.query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`,
    [clientId]
  )
  const out: CampaignBudget[] = []
  for (const r of rows) {
    if (!r.config?.access_token || !r.config?.ad_account_id) continue
    out.push(...(await fetchFacebookCampaignBudgets(r.config.access_token, r.config.ad_account_id)))
  }
  return out
}

export async function metaAdsets(clientId: string): Promise<FacebookAdset[]> {
  const { rows } = await db.query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`,
    [clientId]
  )
  const out: FacebookAdset[] = []
  for (const r of rows) {
    if (!r.config?.access_token || !r.config?.ad_account_id) continue
    out.push(...(await fetchFacebookAdsets(r.config.access_token, r.config.ad_account_id)))
  }
  return out
}

// Ad sets over the 7 days (2026-12-10): totals from the same per-ad numbers
// as last7Days, so a whole losing ad set can be flagged once, plus Meta's
// budget and learning phase where Meta could be reached.
export function adsetRows(weekPerf: WindowPerf, campaigns: CampaignBudget[] | null, adsets: FacebookAdset[] | null) {
  const groups = new Map<string, { adsetId: string; adset: string | null; campaign: string | null; campaignId: string | null; platform: string; spend: number; revenue: number; purchases: number; ads: string[] }>()
  for (const e of weekPerf.ads.values()) {
    if (!e.adsetId || (e.spend <= 0 && revenueOf(e) <= 0)) continue
    const g = groups.get(e.adsetId) ?? { adsetId: e.adsetId, adset: e.adsetName, campaign: e.campaignName, campaignId: e.campaignId, platform: e.platform, spend: 0, revenue: 0, purchases: 0, ads: [] }
    g.spend += e.spend
    g.revenue += revenueOf(e)
    g.purchases += salesOf(e)
    g.ads.push(e.adName ?? e.adId ?? '(unnamed ad)')
    groups.set(e.adsetId, g)
  }
  return [...groups.values()]
    .sort((a, b) => b.spend - a.spend)
    .map((g) => {
      const meta = adsets?.find((x) => x.adsetId === g.adsetId) ?? null
      const camp = campaigns?.find((c) => c.campaignId === g.campaignId) ?? null
      return {
        adsetId: g.adsetId,
        adset: g.adset,
        campaign: g.campaign,
        campaignId: g.campaignId,
        platform: g.platform,
        spend: round(g.spend),
        revenue: round(g.revenue),
        purchases: round(g.purchases, 1),
        roas: g.spend > 0 ? round(g.revenue / g.spend) : null,
        costPerPurchase: g.purchases > 0 ? round(g.spend / g.purchases) : null,
        ads: g.ads,
        live: adsets ? meta !== null : null,
        budgetLevel: camp?.budgetLevel ?? null,
        dailyBudget: camp?.budgetLevel === 'campaign' ? camp.dailyBudget : meta?.dailyBudget ?? null,
        learning: meta?.learning ?? null,
        created: meta?.created ?? null,
        lastBigEdit: meta?.lastBigEdit ?? null,
      }
    })
}

export async function agentRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAgentKey)
  await creativeAgentRoutes(app)
  await aiTeamAgentRoutes(app)

  app.get('/clients', async (_req, reply) => {
    const { rows } = await db.query<{ id: string; name: string; timezone: string | null; has_team_channel: boolean; page_names: string[] | null; page_id: string | null }>(
      // pre_launch: set in Settings. tracking_muted: pre-launch AND no ad spend
      // in 7 days (lib/prelaunch.ts); skip tracking problems for these.
      `SELECT c.id, c.name, 'America/New_York' AS timezone,
              c.pre_launch, ${trackingMutedSql('c')} AS tracking_muted,
              COALESCE(NULLIF(TRIM(ci.config->>'slack_webhook_url'), ''), NULLIF(TRIM(ci.config->>'slack_team_channel_id'), '')) IS NOT NULL AS has_team_channel,
              c.ad_page_names AS page_names, NULLIF(TRIM(cs.page_id), '') AS page_id
       FROM clients c
       LEFT JOIN client_integrations ci ON ci.client_id = c.id AND ci.platform = 'alerts'
       LEFT JOIN creative_settings cs ON cs.client_id = c.id
       WHERE NOT c.is_demo
       ORDER BY c.name`
    )
    // ad_pages: the Facebook pages this client's ads run under. The competitor
    // agent never picks an ad from any client's page (match pageID, then name).
    return reply.send(
      rows.map(({ page_names, page_id, ...c }) => ({ ...c, ad_pages: { ids: page_id ? [page_id] : [], names: page_names ?? [] } }))
    )
  })

  // Everything a morning brief needs for one client, as raw numbers.
  app.get<{ Params: { id: string }; Querystring: { date?: string } }>('/clients/:id/daily', async (req, reply) => {
    const { rows } = await db.query<{ name: string }>(
      `SELECT name FROM clients WHERE id = $1`,
      [req.params.id]
    )
    const client = rows[0]
    if (!client) return reply.code(404).send({ error: 'Client not found' })
    if (req.query.date !== undefined && !DATE_RE.test(req.query.date)) {
      return reply.code(400).send({ error: 'date must be YYYY-MM-DD' })
    }
    const id = req.params.id
    const day = req.query.date ?? addDays(todayIn(), -1)
    const weekFrom = addDays(day, -6)
    const monthStart = `${day.slice(0, 7)}-01`

    const fortnightFrom = addDays(day, -13)
    const monthFrom = addDays(day, -29)

    const liveMeta = await getLiveMeta(id)
    const spending = await hasSpend(id, weekFrom, day)
    await closeResolved(id, liveMeta)
    const [dayPace, weekPace, monthPace, dayAds, weekPerf, fortnightAds, thirtyAds, target, dayCart, weekCart, recs, tracking] = await Promise.all([
      getPaceReport(id, day, day, 'days'),
      getPaceReport(id, weekFrom, day, 'days'),
      getPaceReport(id, monthStart, day, 'months'),
      topAds(id, day, day, 10, liveMeta),
      getWindowPerformance(id, weekFrom, day),
      topAds(id, fortnightFrom, day, 20, liveMeta),
      topAds(id, monthFrom, day, 40, liveMeta),
      getClientTarget(id),
      getCartStats(id, day, day),
      getCartStats(id, weekFrom, day),
      db.query<{ kind: string; n: string }>(
        `SELECT 'pause' AS kind, COUNT(*) n FROM pause_candidates WHERE client_id = $1 AND status = 'pending'
         UNION ALL SELECT 'budget', COUNT(*) FROM budget_reallocation_suggestions WHERE client_id = $1 AND status = 'pending'
         UNION ALL SELECT 'fatigue', COUNT(*) FROM creative_fatigue_signals WHERE client_id = $1 AND status = 'active'`,
        [id]
      ),
      db.query<{ signal_type: string; platform: string | null; severity: string; message: string; created_at: string }>(
        `SELECT signal_type, platform, severity, message, created_at FROM tracking_health_signals
         WHERE client_id = $1 AND status = 'active' AND created_at > NOW() - INTERVAL '7 days'
         ORDER BY severity, created_at`,
        [id]
      ),
    ])

    // All ads with spend (not just the top 15) so every losing ad is visible.
    const weekAds = topAdsFrom(weekPerf, 100, liveMeta)
    const [verdicts, asOf, sourceState, evaluation] = await Promise.all([getVerdicts(id), verdictsAsOf(id), getDecisionSourceState(id), latestEvaluation(id)])
    const starved = starvedFromVerdicts(verdicts)
    const starvedError: string | null = null
    // Grouped per ad set, at most 5 lines, each ad set at most once a week
    // unless its starved count changes (lib/starvedAdsets.ts).
    let starvedSets: StarvedSection | null = null
    let starvedSetsError: string | null = null
    try {
      starvedSets = asOf && asOf.asOf === todayIn('America/New_York') ? await starvedSection(id, verdicts) : null
    } catch (err) {
      starvedSetsError = err instanceof Error ? err.message.slice(0, 200) : 'starved ad sets failed'
    }

    // Real costs (fix/costs): which break-even the rulebook used, % of units
    // with a Shopify cost, top products with no cost, missing Shopify scopes.
    let costs: CostReport | null = null
    let costsError: string | null = null
    try {
      costs = await getCostReport(id, evaluation?.target ?? null)
    } catch (err) {
      costsError = err instanceof Error ? err.message.slice(0, 200) : 'cost report failed'
    }

    let budgets: CampaignBudget[] | null = null
    let budgetsError: string | null = null
    try {
      budgets = await campaignBudgets(id)
    } catch (err) {
      budgetsError = err instanceof Error ? err.message.slice(0, 200) : 'Meta request failed'
    }
    let metaSets: FacebookAdset[] | null = null
    let metaSetsError: string | null = null
    try {
      metaSets = await metaAdsets(id)
    } catch (err) {
      metaSetsError = err instanceof Error ? err.message.slice(0, 200) : 'Meta request failed'
    }

    const metaTz = await getMetaTimezone(id)
    const pace = (p: Awaited<ReturnType<typeof getPaceReport>>) => ({
      current: p.current,
      previous: p.previous,
      changePct: p.change,
    })

    return reply.send({
      client: { id, name: client.name, timezone: 'America/New_York' },
      date: day,
      // Non-ET Meta ad accounts (2026-12-14): Meta's days of spend are in
      // these zones, orders are ET. Repeat metaTimezoneNote when it isn't null.
      metaTimezone: metaTz.zones,
      metaTimezoneNote: metaTz.note,
      // True = no ad spend in the 7 days: Kado won't post a brief for this client.
      skipBrief: !spending,
      notes: [
        'Account ROAS is MER (store revenue / ad spend, custom costs not included). Ad-level revenue is still the scaled (blended) estimate until the rulebook lands; say Kado ROAS only for decision numbers. Purchases are whole numbers.',
        'yesterday.previous is the day before; last7Days.previous is the 7 days before that.',
        'An ad with little spend has not been tested; do not call it a loser.',
      ],
      yesterday: { ...pace(dayPace), store: dayCart, ads: dayAds },
      last7Days: { ...pace(weekPace), store: weekCart, ads: weekAds },
      // Per-ad numbers only, for spotting what's winning over two weeks.
      last14Days: { from: fortnightFrom, to: day, ads: fortnightAds },
      // Per-ad numbers over 30 days, to tell a real loser from a short dip.
      last30Days: { from: monthFrom, to: day, ads: thirtyAds },
      // Where each active Meta campaign's budget lives: 'campaign' (CBO) or
      // 'adset' (ABO). There is no ad-level budget. Null (with
      // campaignBudgetsError) when Meta couldn't be reached.
      campaignBudgets: budgets,
      ...(budgetsError ? { campaignBudgetsError: budgetsError } : {}),
      // Ad sets over the 7 days with totals, and Meta's budget and learning
      // phase (null fields when Meta couldn't be reached; see adsetsMetaError).
      adsets7d: adsetRows(weekPerf, budgets, metaSets),
      ...(metaSetsError ? { adsetsMetaError: metaSetsError } : {}),
      // Live ads the ad set isn't spending on (rulebook rule: live 3+ days, under
      // 10% of the ad set's 7-day spend and under 0.5x target CPA).
      starvedAds: starved,
      ...(starvedError ? { starvedAdsError: starvedError } : {}),
      // The brief's starved section: one line per ad set (max 5), then starvedMore.
      starvedAdsets: starvedSets ? starvedSets.adsets.map((g) => ({ adsetId: g.adsetId, adset: g.adset, campaign: g.campaign, count: g.count, line: g.line, ads: g.ads.map((x) => x.name), adIds: g.ads.map((x) => x.adId) })) : null,
      starvedMore: starvedSets && starvedSets.more > 0 ? { count: starvedSets.more, line: starvedSets.moreLine, url: starvedSets.moreUrl } : null,
      ...(starvedSetsError ? { starvedAdsetsError: starvedSetsError } : {}),
      // The client's target, the same one every rule uses.
      target: {
        targetRoas: nullableRound(target.targetRoas),
        targetCpa: nullableRound(target.targetCpa),
        breakEvenRoas: nullableRound(target.breakEvenRoas),
        breakEvenKnown: target.breakEvenKnown,
        // Settled 7-day ROAS at or above this = making money: never paused, cut
        // or turned off (break-even, or 2.50 when margins are missing). Only
        // called "held" (verdicts.hold) while it's still under the target.
        holdRoas: nullableRound(target.holdRoas),
        // Old name for holdRoas, kept for briefs that still read it.
        keepRoas: nullableRound(target.holdRoas),
        ...(target.breakEvenKnown ? {} : { breakEvenNote: BREAK_EVEN_UNKNOWN }),
        source: target.source,
        label: target.label,
        // Every card on the real 30-day target carries this line.
        ...(target.source === 'real_30d' ? { realTargetLine: REAL_TARGET_LINE } : {}),
      },
      // Real costs (fix/costs). breakEven.source: real_orders (last 30 settled
      // days, 20+ orders) or margins (the % settings). lines go in the brief as is.
      costs: costs
        ? {
            breakEven: { ...costs.breakEven, roas: nullableRound(costs.breakEven.roas) },
            unitsCostedPct: costs.breakEven.unitsCostedPct,
            // fix/costs-2: where unit costs came from. "estimated from current
            // cost" = the variant's current Shopify cost (no cost at sale).
            unitsAtSalePct: costs.coverage.unitsAtSalePct,
            unitsEstimatedPct: costs.coverage.unitsEstimatedPct,
            unitsManualPct: costs.coverage.unitsManualPct,
            costCoverage: costs.coverage.text,
            productsWithoutCost: costs.missingCost.top,
            productsWithoutCostMore: costs.missingCost.more,
            missingShopifyScopes: costs.shopifyApp ? costs.missingScopes : [],
            lines: costs.lines,
          }
        : null,
      ...(costsError ? { costsError } : {}),
      // The real 30-day target fell 15%+ in 60 days (saved by rulebook_evaluate).
      // The brief prints drift.text as is. Null = no warning.
      targetDrift: evaluation?.target?.drift ?? null,
      // Which numbers decide, and the tracking check behind it.
      decisionSource: sourceState
        ? { source: sourceState.source, label: SOURCE_LABEL[sourceState.source], trackingOk: sourceState.trackingOk, ratio: sourceState.ratio, reason: sourceState.reason, since: sourceState.changedAt }
        : { source: target.decisionSource, label: SOURCE_LABEL[target.decisionSource], trackingOk: target.decisionSource === 'kado', ratio: null, reason: null, since: null },
      // Today's verdicts (rulebook_evaluate, 4:45 AM ET). Null asOf = none yet
      // today: the brief says so and makes no turn off, cut or raise to-dos.
      verdictsAsOf: asOf && asOf.asOf === todayIn('America/New_York') ? asOf.asOf : null,
      lastVerdictsAsOf: asOf?.asOf ?? null,
      verdicts: verdictGroups(verdicts),
      monthToDate: { current: monthPace.current, goal: monthPace.goal },
      openRecommendations: Object.fromEntries(recs.rows.map((r) => [r.kind, Number(r.n)])),
      trackingProblems: tracking.rows,
      // Done, dismissed or changed by a person in the last week: never suggest again.
      recentlyHandled: await recentlyHandled(id),
      // Still-open to-dos from earlier briefs. They carry over automatically;
      // don't suggest them again.
      openTodos: (await listOpenTodos(id, 50)).map((t) => ({ who: t.who, text: t.text, since: t.first_brief_date, priority: t.priority })),
    })
  })

  // Is the data pipeline working? System jobs plus per-client freshness.
  app.get('/health', async (_req, reply) => {
    const [jobs, clients] = await Promise.all([
      db.query(
        `SELECT j.job_name, j.status, j.error, j.started_at, j.finished_at,
                (SELECT COUNT(*) FROM job_runs f WHERE f.job_name = j.job_name AND f.status = 'failure'
                   AND f.finished_at > NOW() - INTERVAL '24 hours')::int AS failures_24h
         FROM (SELECT DISTINCT ON (job_name) * FROM job_runs ORDER BY job_name, finished_at DESC) j
         ORDER BY j.job_name`
      ),
      db.query(
        `SELECT c.id, c.name, 'America/New_York' AS timezone,
                c.pre_launch, ${trackingMutedSql('c')} AS tracking_muted,
                (SELECT MAX(started_at) FROM sessions s WHERE s.client_id = c.id) AS last_session_at,
                (SELECT MAX(purchased_at) FROM purchases p WHERE p.client_id = c.id) AS last_purchase_at,
                (SELECT COALESCE(json_agg(json_build_object('platform', platform, 'last_date', last_date, 'spend_last_3_days', spend3)), '[]'::json)
                   FROM (SELECT platform, MAX(date) AS last_date,
                                SUM(spend) FILTER (WHERE date > CURRENT_DATE - 3) AS spend3
                         FROM ad_costs a WHERE a.client_id = c.id GROUP BY platform) x) AS ad_cost_sync,
                (SELECT COALESCE(json_agg(json_build_object('signal_type', signal_type, 'platform', platform, 'severity', severity,
                                                            'message', message, 'created_at', created_at) ORDER BY created_at DESC), '[]'::json)
                   FROM tracking_health_signals t
                   WHERE t.client_id = c.id AND t.status = 'active' AND t.created_at > NOW() - INTERVAL '7 days') AS tracking_problems,
                COALESCE(NULLIF(TRIM(ci.config->>'slack_webhook_url'), ''), NULLIF(TRIM(ci.config->>'slack_team_channel_id'), '')) IS NOT NULL AS has_team_channel
         FROM clients c
         LEFT JOIN client_integrations ci ON ci.client_id = c.id AND ci.platform = 'alerts'
         WHERE NOT c.is_demo
         ORDER BY c.name`
      ),
    ])
    const tz = await assertDbTimezone()
    return reply.send({ now: new Date().toISOString(), dbTimezone: tz.dbTimezone, dbTimezoneOk: tz.ok, ...revenueBasisStatus(), jobs: jobs.rows, clients: clients.rows })
  })

  // Post to the client's TEAM channel only. There is deliberately no way to
  // reach the client-facing channel from here.
  app.post<{ Params: { id: string }; Body: PostBody }>('/clients/:id/post', async (req, reply) => {
    const v = validatePost(req.body)
    if (!v.ok) return reply.code(400).send({ error: v.error })
    const { teamUrl } = await getSlackConfig(req.params.id)
    if (!teamUrl) return reply.code(409).send({ error: 'No team Slack channel set for this client' })
    await postColored(teamUrl, { color: v.color, title: v.title || undefined, body: v.body })
    return reply.send({ posted: 'team' })
  })

  // Morning brief in Kado's own layout (stat grid + charts). The agent sends
  // only its judgement (headline, to-dos, ad notes); Kado fills the numbers.
  // ?dryRun=1 returns the rendered brief without posting, for review.
  app.post<{ Params: { id: string }; Querystring: { dryRun?: string }; Body: BriefInput }>(
    '/clients/:id/brief',
    async (req, reply) => {
      const err = validateBriefInput(req.body) ?? (await checkTurnOffs(req.params.id, req.body))
      if (err) return reply.code(400).send({ error: err })
      const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true'
      if (dryRun) {
        const preview = await buildDailyBrief(req.params.id, req.body, { persist: false })
        if (!preview) return reply.code(404).send({ error: 'Client not found' })
        return reply.send({ posted: false, title: preview.title, text: preview.body, charts: preview.images.length, leftOut: preview.leftOut, noButton: preview.noButton })
      }
      // Check the channel before saving any to-dos, so a 409 leaves nothing behind.
      const { teamUrl } = await getSlackConfig(req.params.id)
      if (!teamUrl) return reply.code(409).send({ error: 'No team Slack channel set for this client' })
      // Not running ads: a brief would be zeros and empty charts, so none is posted.
      const { rows } = await db.query<{ id: string }>(`SELECT id FROM clients WHERE id = $1`, [req.params.id])
      if (!rows[0]) return reply.code(404).send({ error: 'Client not found' })
      const day = req.body.date ?? addDays(todayIn(), -1)
      if (!(await hasSpend(req.params.id, addDays(day, -6), day))) return reply.send({ posted: false, skipped: 'no_ad_spend' })
      const brief = await buildDailyBrief(req.params.id, req.body, { persist: true })
      if (!brief) return reply.code(404).send({ error: 'Client not found' })
      await postColored(teamUrl, {
        color: SLACK_COLORS.daily,
        title: brief.title,
        body: brief.body,
        blocks: brief.blocks,
        openTag: ':sunny: Morning brief · Kado',
      })
      return reply.send({ posted: 'team', title: brief.title, charts: brief.images.length })
    }
  )

  app.post<{ Body: PostBody }>('/dev/post', async (req, reply) => {
    const v = validatePost(req.body)
    if (!v.ok) return reply.code(400).send({ error: v.error })
    const url = process.env.SLACK_DEV_WEBHOOK_URL
    if (!url) return reply.code(409).send({ error: 'SLACK_DEV_WEBHOOK_URL not set' })
    await postColored(url, { color: v.color, title: v.title || undefined, body: v.body })
    return reply.send({ posted: 'dev' })
  })
}
