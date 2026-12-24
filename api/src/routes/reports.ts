import { getLateBuyShare, getPeopleStats } from '../lib/storefrontStats'
import { getMetaTimezone } from '../lib/metrics/metaTimezone'
import { getAccountDecisionTotals } from '../lib/metrics/adStats'
import { getAdSpend } from '../lib/metrics/spend'
import { makeWindow } from '../lib/metrics/windows'
import { revenueSql } from '../lib/metrics/storeRevenue'
import { addDays, etToday, monthEnd as etMonthEnd, monthStart as etMonthStart } from '../lib/metrics/etDate'
import { FastifyInstance } from 'fastify'
import { accessibleClientsWhere } from '../lib/access'
import { db } from '../db'
import { computeTrueProfit, MarginConfig } from '../lib/margin'
import { computeMaturityCurve, predictLifetimeValue } from '../lib/predictiveLtv'
import { projectSum } from '../lib/forecasting'
import { computeMMM } from '../lib/mmm'
import { computeMmmScenario, ScenarioAdjustment } from '../lib/mmmScenario'
import { computeBestPaths } from '../lib/bestPaths'
import { computeBuyingJourneySummary } from '../lib/buyingJourney'
import { computeAttributionComparison } from '../lib/attributionComparison'
import { computeAttributionModelComparison } from '../lib/attributionModelComparison'
import { computeCreativeRoles } from '../lib/creativeRoles'
import { computeJourneyPaths } from '../lib/journeyPaths'
import { getOverviewSummary } from '../lib/overviewSummary'
import { computeMarkovAttribution } from '../lib/markovAttribution'
import { resolveAdObjectFallback } from '../lib/adObjectFallback'
import { getShopifyGrossSalesSince } from '../jobs/shopifyAnalytics/run'
import { fetchFacebookAccountSpend } from '../jobs/adCosts/facebook'

export function defaultRange(from?: string, to?: string): { from: string; to: string } {
  if (from && to) return { from, to }
  // The 30 ET days ending ET today (2026-12-14; was UTC, which after 7 PM ET
  // already showed tomorrow).
  const today = etToday()
  return { from: addDays(today, -29), to: today }
}

// Same-length window immediately preceding [from, to] — for period-over-period deltas.
export function previousPeriod(from: string, to: string): { prevFrom: string; prevTo: string } {
  const fromDate = new Date(from + 'T00:00:00Z')
  const toDate = new Date(to + 'T00:00:00Z')
  const lengthDays = Math.round((toDate.getTime() - fromDate.getTime()) / 86400000) + 1
  const prevTo = new Date(fromDate)
  prevTo.setUTCDate(prevTo.getUTCDate() - 1)
  const prevFrom = new Date(prevTo)
  prevFrom.setUTCDate(prevFrom.getUTCDate() - (lengthDays - 1))
  return { prevFrom: prevFrom.toISOString().slice(0, 10), prevTo: prevTo.toISOString().slice(0, 10) }
}

function dateList(from: string, to: string): string[] {
  const dates: string[] = []
  const cur = new Date(from + 'T00:00:00Z')
  const end = new Date(to + 'T00:00:00Z')
  while (cur <= end) {
    dates.push(cur.toISOString().slice(0, 10))
    cur.setUTCDate(cur.getUTCDate() + 1)
  }
  return dates
}

interface OverviewQuery {
  from?: string
  to?: string
}


interface LeadsQuery {
  from?: string
  to?: string
}

interface BofQuery {
  from?: string
  to?: string
}

interface LtvQuery {
  from?: string
  to?: string
}

interface MofQuery {
  from?: string
  to?: string
}

interface CartProductsQuery {
  from?: string
  to?: string
}

interface CallsQuery {
  from?: string
  to?: string
}

interface FunnelQuery {
  from?: string
  to?: string
  breakdown?: 'campaign' | 'source' | 'keyword' | 'creative'
}

interface AgencyOverviewQuery {
  from?: string
  to?: string
}

interface AdBreakdownQuery {
  from?: string
  to?: string
  level?: 'campaign' | 'ad'
  type?: 'age' | 'gender' | 'placement'
}

interface OrdersQuery {
  from?: string
  to?: string
}

interface CohortsQuery {
  months?: string
}

interface SubscriptionsQuery {
  from?: string
  to?: string
}

interface SpendRow {
  campaign_id: string | null
  campaign_name: string | null
  platform: string
  cost: string
  impressions: string
  clicks: string
  platform_purchases?: string | null
  platform_value?: string | null
}

// Custom Costs (Step 26) have no campaign/ad structure, just a free-text label — they
// fold in as their own unmatched row (platform_label doubling as both name and
// platform), same "matched: false when there's no revenue counterpart" convention
// every other unmatched row in this file already uses.
function getSpendByCampaign(clientId: string, from: string, to: string) {
  return db.query<SpendRow>(
    `SELECT campaign_id, campaign_name, platform,
            SUM(spend) AS cost, SUM(impressions) AS impressions, SUM(clicks) AS clicks,
            SUM(platform_purchases) AS platform_purchases, SUM(platform_purchase_value) AS platform_value
     FROM ad_costs
     WHERE client_id = $1 AND date BETWEEN $2 AND $3
     GROUP BY campaign_id, campaign_name, platform
     UNION ALL
     SELECT NULL AS campaign_id, platform_label AS campaign_name, platform_label AS platform,
            SUM(spend) AS cost, 0 AS impressions, 0 AS clicks, NULL AS platform_purchases, NULL AS platform_value
     FROM custom_costs
     WHERE client_id = $1 AND date BETWEEN $2 AND $3
     GROUP BY platform_label`,
    [clientId, from, to]
  )
}

// Attributes each lead to the visitor's most recent session at-or-before the lead
// was created (first-touch-per-lead, same acquisition convention as customer_ltv) —
// independent of the client's purchase attribution_model, since a lead isn't
// revenue to split, just a single acquisition event.
// utm_source travels alongside utm_campaign here (not just utm_campaign) so the
// funnel route below can key on (campaign, platform) together, not campaign name
// alone — otherwise a client running same-named campaigns on two platforms (e.g.
// "Summer Sale" on both Facebook and Google) would collapse into one blended row.
function getLeadsByCampaign(clientId: string, from: string, to: string) {
  return db.query<{ utm_campaign: string | null; utm_source: string | null; leads: string }>(
    `SELECT s.utm_campaign, s.utm_source, COUNT(DISTINCT l.id) AS leads
     FROM leads l
     JOIN identities i ON i.client_id = l.client_id AND i.email = l.email
     JOIN LATERAL (
       SELECT utm_campaign, utm_source FROM sessions
       WHERE visitor_id = i.visitor_id
         AND started_at <= l.created_at
         AND started_at >= l.created_at - INTERVAL '90 days'
       ORDER BY started_at ASC
       LIMIT 1
     ) s ON true
     WHERE l.client_id = $1 AND l.created_at::date BETWEEN $2 AND $3
     GROUP BY s.utm_campaign, s.utm_source`,
    [clientId, from, to]
  )
}

function getRevenueByCampaign(clientId: string, from: string, to: string) {
  return db.query<{ utm_campaign: string | null; utm_source: string | null; revenue: string; sales: string }>(
    `SELECT s.utm_campaign, s.utm_source, SUM(a.attributed_revenue) AS revenue, COUNT(DISTINCT a.purchase_id) AS sales
     FROM attributions a
     JOIN sessions s ON s.id = a.session_id
     JOIN purchases p ON p.id = a.purchase_id
     WHERE a.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3
     GROUP BY s.utm_campaign, s.utm_source`,
    [clientId, from, to]
  )
}

// "Source" breakdown pairs ad_costs.platform ('facebook_ads') against
// sessions.utm_source ('facebook') — different vocabularies for the same thing.
// Strip a trailing "_ads" and lowercase both sides so 'facebook_ads' and
// 'facebook' merge into one row instead of showing up as two.
function getSpendBySource(clientId: string, from: string, to: string) {
  return db.query<{ platform: string; cost: string; impressions: string; clicks: string; platform_purchases: string | null; platform_value: string | null }>(
    `SELECT platform, SUM(spend) AS cost, SUM(impressions) AS impressions, SUM(clicks) AS clicks,
            SUM(platform_purchases) AS platform_purchases, SUM(platform_purchase_value) AS platform_value
     FROM ad_costs
     WHERE client_id = $1 AND date BETWEEN $2 AND $3
     GROUP BY platform
     UNION ALL
     SELECT platform_label AS platform, SUM(spend) AS cost, 0 AS impressions, 0 AS clicks, NULL AS platform_purchases, NULL AS platform_value
     FROM custom_costs
     WHERE client_id = $1 AND date BETWEEN $2 AND $3
     GROUP BY platform_label`,
    [clientId, from, to]
  )
}

function getLeadsBySource(clientId: string, from: string, to: string) {
  return db.query<{ utm_source: string | null; leads: string }>(
    `SELECT s.utm_source, COUNT(DISTINCT l.id) AS leads
     FROM leads l
     JOIN identities i ON i.client_id = l.client_id AND i.email = l.email
     JOIN LATERAL (
       SELECT utm_source FROM sessions
       WHERE visitor_id = i.visitor_id
         AND started_at <= l.created_at
         AND started_at >= l.created_at - INTERVAL '90 days'
       ORDER BY started_at ASC
       LIMIT 1
     ) s ON true
     WHERE l.client_id = $1 AND l.created_at::date BETWEEN $2 AND $3
     GROUP BY s.utm_source`,
    [clientId, from, to]
  )
}

function getRevenueBySource(clientId: string, from: string, to: string) {
  return db.query<{ utm_source: string | null; revenue: string; sales: string }>(
    `SELECT s.utm_source, SUM(a.attributed_revenue) AS revenue, COUNT(DISTINCT a.purchase_id) AS sales
     FROM attributions a
     JOIN sessions s ON s.id = a.session_id
     JOIN purchases p ON p.id = a.purchase_id
     WHERE a.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3
     GROUP BY s.utm_source`,
    [clientId, from, to]
  )
}

// Keyword/search-term breakdown (Step 27) — utm_term was already captured on every
// session (Step 1) but never surfaced in a report until now. No keyword-level
// ad_costs exists (ad_costs is ad-level, not keyword-level, from any current
// cost-sync fetcher), so this breakdown has no spend query at all — cost/matched
// degrade to 0/false for every row, same "no cost counterpart" convention every
// other unmatched row in this file already uses. True keyword-level ROAS would need
// a separate Google Ads keyword_view pull into a new table — a bigger lift, not this.
function getLeadsByKeyword(clientId: string, from: string, to: string) {
  return db.query<{ utm_term: string | null; leads: string }>(
    `SELECT s.utm_term, COUNT(DISTINCT l.id) AS leads
     FROM leads l
     JOIN identities i ON i.client_id = l.client_id AND i.email = l.email
     JOIN LATERAL (
       SELECT utm_term FROM sessions
       WHERE visitor_id = i.visitor_id
         AND started_at <= l.created_at
         AND started_at >= l.created_at - INTERVAL '90 days'
       ORDER BY started_at ASC
       LIMIT 1
     ) s ON true
     WHERE l.client_id = $1 AND l.created_at::date BETWEEN $2 AND $3
     GROUP BY s.utm_term`,
    [clientId, from, to]
  )
}

function getRevenueByKeyword(clientId: string, from: string, to: string) {
  return db.query<{ utm_term: string | null; revenue: string; sales: string }>(
    `SELECT s.utm_term, SUM(a.attributed_revenue) AS revenue, COUNT(DISTINCT a.purchase_id) AS sales
     FROM attributions a
     JOIN sessions s ON s.id = a.session_id
     JOIN purchases p ON p.id = a.purchase_id
     WHERE a.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3
     GROUP BY s.utm_term`,
    [clientId, from, to]
  )
}

// Creative/ad-level breakdown — the ad_costs table has carried ad_id/ad_name since
// Step 1, but no report ever grouped by it (only campaign/platform roll-ups). Spend
// keys off ad_id (a real unique id per platform, unlike campaign_name which can
// collide) with ad_name as the display label; leads/revenue match against
// sessions.utm_content (captured since Step 1, never surfaced — same situation
// utm_term was in before the Step 27 keyword breakdown), normalized the same way
// source/keyword already are since both sides are marketer-set labels, not a shared id.
function getSpendByCreative(clientId: string, from: string, to: string) {
  return db.query<{
    ad_id: string
    ad_name: string | null
    campaign_name: string | null
    platform: string
    cost: string
    impressions: string
    clicks: string
    platform_purchases: string | null
    platform_value: string | null
  }>(
    `SELECT ad_id, ad_name, campaign_name, platform,
            SUM(spend) AS cost, SUM(impressions) AS impressions, SUM(clicks) AS clicks,
            SUM(platform_purchases) AS platform_purchases, SUM(platform_purchase_value) AS platform_value
     FROM ad_costs
     WHERE client_id = $1 AND date BETWEEN $2 AND $3
     GROUP BY ad_id, ad_name, campaign_name, platform`,
    [clientId, from, to]
  )
}

function getLeadsByCreative(clientId: string, from: string, to: string) {
  return db.query<{ utm_content: string | null; utm_source: string | null; leads: string }>(
    `SELECT s.utm_content, s.utm_source, COUNT(DISTINCT l.id) AS leads
     FROM leads l
     JOIN identities i ON i.client_id = l.client_id AND i.email = l.email
     JOIN LATERAL (
       SELECT utm_content, utm_source FROM sessions
       WHERE visitor_id = i.visitor_id
         AND started_at <= l.created_at
         AND started_at >= l.created_at - INTERVAL '90 days'
       ORDER BY started_at ASC
       LIMIT 1
     ) s ON true
     WHERE l.client_id = $1 AND l.created_at::date BETWEEN $2 AND $3
     GROUP BY s.utm_content, s.utm_source`,
    [clientId, from, to]
  )
}

function getRevenueByCreative(clientId: string, from: string, to: string) {
  return db.query<{ utm_content: string | null; utm_source: string | null; revenue: string; sales: string }>(
    `SELECT s.utm_content, s.utm_source, SUM(a.attributed_revenue) AS revenue, COUNT(DISTINCT a.purchase_id) AS sales
     FROM attributions a
     JOIN sessions s ON s.id = a.session_id
     JOIN purchases p ON p.id = a.purchase_id
     WHERE a.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3
     GROUP BY s.utm_content, s.utm_source`,
    [clientId, from, to]
  )
}

const normalizeCreative = (name: string | null) => (name ?? '').trim().toLowerCase()
const normalizeKeyword = (name: string | null) => (name ?? '').trim().toLowerCase()
const normalizeCampaignName = (name: string | null) => (name ?? '').trim().toLowerCase()
const normalizeSource = (name: string | null) => (name ?? '').trim().toLowerCase().replace(/_ads$/, '')

// Meta account spend for a client from its GCG start date, cached an hour.
const metaSpendCache = new Map<string, { value: number; at: number }>()
async function metaSpendSince(clientId: string, token: string, account: string, since: string, until: string): Promise<number> {
  const key = `${clientId}:${since}:${until}`
  const hit = metaSpendCache.get(key)
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.value
  const value = await fetchFacebookAccountSpend(token, account, since, until)
  metaSpendCache.set(key, { value, at: Date.now() })
  return value
}

export async function reportRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string }; Querystring: OverviewQuery }>(
    '/clients/:id/reports/overview',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)

      const [summary, marginConfig, costByDay, revenueByDay, attributedRevenueByDay, salesByDay, attributedSalesByDay, decision, adSpend, metaTz] = await Promise.all([
        getOverviewSummary(clientId, from, to),
        db.query<MarginConfig>(
          `SELECT cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE id = $1`,
          [clientId]
        ),
        db.query<{ date: string; total: string }>(
          `SELECT date::text, SUM(spend) AS total FROM (
             SELECT date, spend FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3
             UNION ALL
             SELECT date, spend FROM custom_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3
           ) combined
           GROUP BY date`,
          [clientId, from, to]
        ),
        // Total revenue per day (every non-refunded purchase, attributed or not) —
        // matches the headline `revenue`/`profit` from getOverviewSummary, not the
        // attribution-only figure. Attributed-only revenue is still the campaign/
        // creative breakdown pages' job, not this account-wide trend chart's.
        db.query<{ date: string; total: string }>(
          `SELECT purchased_at::date::text AS date, SUM(${revenueSql()}) AS total FROM purchases
           WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3 AND NOT refunded
           GROUP BY purchased_at::date`,
          [clientId, from, to]
        ),
        // Same, but attribution-only — feeds the ROAS/ROI sparklines so they track
        // the same attributed-revenue basis as their headline numbers instead of
        // the total-revenue series above.
        db.query<{ date: string; total: string }>(
          `SELECT p.purchased_at::date::text AS date, SUM(a.attributed_revenue) AS total
           FROM attributions a JOIN purchases p ON p.id = a.purchase_id
           WHERE a.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3
           GROUP BY p.purchased_at::date`,
          [clientId, from, to]
        ),
        db.query<{ date: string; total: string }>(
          `SELECT purchased_at::date::text AS date, COUNT(*) AS total FROM purchases
           WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3 AND NOT refunded
           GROUP BY purchased_at::date`,
          [clientId, from, to]
        ),
        // How many of each day's sales actually have a matched session — feeds
        // the Attribution Rate tile's trend line (2026-07-25).
        db.query<{ date: string; total: string }>(
          `SELECT p.purchased_at::date::text AS date, COUNT(DISTINCT a.purchase_id) AS total
           FROM attributions a JOIN purchases p ON p.id = a.purchase_id
           WHERE a.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3 AND NOT p.refunded
           GROUP BY p.purchased_at::date`,
          [clientId, from, to]
        ),
        // The three ROAS names (2026-12-14): Kado ROAS from decision
        // attribution; MER on ad spend only (custom costs are not ad spend).
        getAccountDecisionTotals(clientId, makeWindow(from, to)),
        getAdSpend(clientId, makeWindow(from, to)),
        getMetaTimezone(clientId),
      ])

      const {
        cost,
        revenue,
        attributedRevenue,
        profit,
        roas,
        blendedRoas,
        roi,
        trueProfit,
        trueRoi,
        leads,
        sales,
        attributedSales,
        attributionRate,
      } = summary
      const margin = marginConfig.rows[0] ?? null

      const costByDate = new Map(costByDay.rows.map((r) => [r.date, parseFloat(r.total)]))
      const revenueByDate = new Map(revenueByDay.rows.map((r) => [r.date, parseFloat(r.total)]))
      const attributedRevenueByDate = new Map(attributedRevenueByDay.rows.map((r) => [r.date, parseFloat(r.total)]))
      const salesByDate = new Map(salesByDay.rows.map((r) => [r.date, parseInt(r.total, 10)]))
      const attributedSalesByDate = new Map(attributedSalesByDay.rows.map((r) => [r.date, parseInt(r.total, 10)]))

      const series = dateList(from, to).map((date) => {
        const dailyCost = costByDate.get(date) ?? 0
        const dailyRevenue = revenueByDate.get(date) ?? 0
        const dailyAttributedRevenue = attributedRevenueByDate.get(date) ?? 0
        const dailySales = salesByDate.get(date) ?? 0
        const dailyAttributedSales = attributedSalesByDate.get(date) ?? 0
        return {
          date,
          cost: dailyCost,
          revenue: dailyRevenue,
          attributedRevenue: dailyAttributedRevenue,
          profit: dailyRevenue - dailyCost,
          trueProfit: computeTrueProfit(margin, dailyRevenue, dailyCost, dailySales).trueProfit,
          trueProfitAttributed: computeTrueProfit(margin, dailyAttributedRevenue, dailyCost, dailySales).trueProfit,
          attributionRate: dailySales > 0 ? (dailyAttributedSales / dailySales) * 100 : 0,
        }
      })

      return reply.send({
        from,
        to,
        cost,
        revenue,
        attributedRevenue,
        profit,
        roas,
        blendedRoas,
        roi,
        trueProfit,
        trueRoi,
        hasMarginConfig: Boolean(margin && (margin.cogs_percent || margin.payment_fee_percent || margin.fulfillment_cost_flat)),
        leads,
        sales,
        attributedSales,
        attributionRate,
        series,
        adSpend,
        mer: adSpend > 0 ? revenue / adSpend : null,
        kadoRevenue: decision.kadoRevenue,
        kadoPurchases: decision.kadoPurchases,
        kadoRoas: adSpend > 0 ? decision.kadoRevenue / adSpend : null,
        metaTimezoneNote: metaTz.note,
      })
    }
  )

  app.get<{ Params: { id: string }; Querystring: LeadsQuery }>(
    '/clients/:id/reports/leads',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)

      const [totalRow, purchasesRow, spendRows, leadsByCampaign] = await Promise.all([
        db.query<{ total: string }>(
          `SELECT COUNT(*) AS total FROM leads WHERE client_id = $1 AND created_at::date BETWEEN $2 AND $3`,
          [clientId, from, to]
        ),
        db.query<{ total: string }>(
          `SELECT COUNT(*) AS total FROM purchases
           WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3 AND NOT refunded`,
          [clientId, from, to]
        ),
        getSpendByCampaign(clientId, from, to),
        getLeadsByCampaign(clientId, from, to),
      ])

      const totalLeads = parseInt(totalRow.rows[0].total, 10)
      // Ecommerce/info-product clients don't think in "leads" — TOF's entry-funnel
      // outcome for them is purchases, not opt-ins. Same totalCost either way.
      const totalPurchases = parseInt(purchasesRow.rows[0].total, 10)
      const totalCost = spendRows.rows.reduce((sum, r) => sum + parseFloat(r.cost), 0)
      const cpl = totalLeads > 0 ? totalCost / totalLeads : null
      const costPerPurchase = totalPurchases > 0 ? totalCost / totalPurchases : null

      interface Row {
        campaign_name: string
        platform: string | null
        cost: number
        leads: number
        matched: boolean
      }

      const rows = new Map<string, Row>()

      for (const r of spendRows.rows) {
        const key = normalizeCampaignName(r.campaign_name)
        rows.set(key, {
          campaign_name: r.campaign_name ?? '(unnamed campaign)',
          platform: r.platform,
          cost: parseFloat(r.cost),
          leads: 0,
          matched: false,
        })
      }

      for (const r of leadsByCampaign.rows) {
        const key = normalizeCampaignName(r.utm_campaign)
        const existing = rows.get(key)
        if (existing) {
          existing.leads = parseInt(r.leads, 10)
          existing.matched = true
        } else {
          rows.set(key, {
            campaign_name: r.utm_campaign ?? '(no utm_campaign)',
            platform: null,
            cost: 0,
            leads: parseInt(r.leads, 10),
            matched: false,
          })
        }
      }

      const campaigns = Array.from(rows.values())
        .map((r) => ({ ...r, cpl: r.leads > 0 ? r.cost / r.leads : null }))
        .sort((a, b) => b.leads - a.leads)

      return reply.send({ from, to, totalLeads, cpl, totalPurchases, costPerPurchase, campaigns })
    }
  )

  app.get<{ Params: { id: string }; Querystring: BofQuery }>(
    '/clients/:id/reports/bof',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)

      const [conversionRow, orderRow, aovBySource, newVsReturningRow, firstClickDaysRow, orderSeriesRow, newVsReturningSeriesRow] =
        await Promise.all([
          // For each lead in range, find their first purchase at or after the lead —
          // gives lead->buyer rate and avg time-to-convert regardless of when the
          // purchase itself landed.
          db.query<{ total_leads: string; converted_leads: string; avg_days: string | null }>(
            `WITH lead_conversions AS (
               SELECT l.id,
                      l.created_at AS lead_at,
                      (SELECT MIN(p.purchased_at) FROM purchases p
                       WHERE p.client_id = l.client_id AND p.email = l.email AND p.purchased_at >= l.created_at
                      ) AS first_purchase_at
               FROM leads l
               WHERE l.client_id = $1 AND l.created_at::date BETWEEN $2 AND $3
             )
             SELECT
               COUNT(*) AS total_leads,
               COUNT(first_purchase_at) AS converted_leads,
               AVG(EXTRACT(EPOCH FROM (first_purchase_at - lead_at)) / 86400)
                 FILTER (WHERE first_purchase_at IS NOT NULL) AS avg_days
             FROM lead_conversions`,
            [clientId, from, to]
          ),
          // 2026-12-08: an order with any refund (full or partial) counts.
          db.query<{ total: string; refunded: string }>(
            `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE refunded OR refunded_amount > 0) AS refunded
             FROM purchases
             WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3`,
            [clientId, from, to]
          ),
          // AOV by source uses each purchase's first-touch session (same acquisition
          // convention as customer_ltv), not the attributions table — under the linear
          // model a purchase can have several attribution rows, which would fragment
          // and double-count order value here.
          db.query<{ utm_source: string | null; aov: string; sales: string }>(
            `SELECT src.utm_source, AVG(${revenueSql('p')}) AS aov, COUNT(*) AS sales
             FROM purchases p
             JOIN identities i ON i.client_id = p.client_id AND i.email = p.email
             JOIN LATERAL (
               SELECT utm_source FROM sessions
               WHERE visitor_id = i.visitor_id AND started_at <= p.purchased_at
               ORDER BY started_at ASC
               LIMIT 1
             ) src ON true
             WHERE p.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3 AND NOT p.refunded
             GROUP BY src.utm_source
             ORDER BY COUNT(*) DESC`,
            [clientId, from, to]
          ),
          // Ecommerce BOF (2026-07-25): "lead -> buyer" doesn't mean anything for a
          // store where the only "lead" is the checkout-identify call itself, near-
          // simultaneous with the purchase it's supposedly predicting. New vs
          // returning is the real bottom-of-funnel ecommerce question - computed
          // live off `purchases` directly (not customer_ltv.purchase_count, which
          // only refreshes on the nightly LTV job and would be stale intraday).
          db.query<{ new_count: string; returning_count: string }>(
            `SELECT
               COUNT(*) FILTER (WHERE NOT EXISTS (
                 SELECT 1 FROM purchases p2
                 WHERE p2.client_id = p.client_id AND p2.email = p.email
                   AND p2.purchased_at < p.purchased_at AND NOT p2.refunded
               )) AS new_count,
               COUNT(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM purchases p2
                 WHERE p2.client_id = p.client_id AND p2.email = p.email
                   AND p2.purchased_at < p.purchased_at AND NOT p2.refunded
               )) AS returning_count
             FROM purchases p
             WHERE p.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3 AND NOT p.refunded`,
            [clientId, from, to]
          ),
          // Ecommerce's equivalent of "avg days to convert" - time from the buyer's
          // actual first tracked touch (not a leads-table row) to their purchase.
          // 2026-12-08: median, not average. Most buyers purchase within the
          // hour, and a few months-long gaps dragged the average to ~11 days.
          db.query<{ avg_days: string | null; median_days: string | null; buyers: string }>(
            `SELECT AVG(EXTRACT(EPOCH FROM (p.purchased_at - first_sess.started_at)) / 86400) AS avg_days,
                    percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (p.purchased_at - first_sess.started_at)) / 86400) AS median_days,
                    COUNT(*) AS buyers
             FROM purchases p
             JOIN identities i ON i.client_id = p.client_id AND i.email = p.email
             JOIN LATERAL (
               SELECT started_at FROM sessions
               WHERE visitor_id = i.visitor_id AND started_at <= p.purchased_at
               ORDER BY started_at ASC LIMIT 1
             ) first_sess ON true
             WHERE p.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3 AND NOT p.refunded`,
            [clientId, from, to]
          ),
          db.query<{ date: string; total: string; refunded: string }>(
            `SELECT purchased_at::date::text AS date, COUNT(*) AS total, COUNT(*) FILTER (WHERE refunded OR refunded_amount > 0) AS refunded
             FROM purchases WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3
             GROUP BY purchased_at::date`,
            [clientId, from, to]
          ),
          db.query<{ date: string; new_count: string; returning_count: string }>(
            `SELECT p.purchased_at::date::text AS date,
               COUNT(*) FILTER (WHERE NOT EXISTS (
                 SELECT 1 FROM purchases p2
                 WHERE p2.client_id = p.client_id AND p2.email = p.email
                   AND p2.purchased_at < p.purchased_at AND NOT p2.refunded
               )) AS new_count,
               COUNT(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM purchases p2
                 WHERE p2.client_id = p.client_id AND p2.email = p.email
                   AND p2.purchased_at < p.purchased_at AND NOT p2.refunded
               )) AS returning_count
             FROM purchases p
             WHERE p.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3 AND NOT p.refunded
             GROUP BY p.purchased_at::date`,
            [clientId, from, to]
          ),
        ])

      const totalLeads = parseInt(conversionRow.rows[0].total_leads, 10)
      const convertedLeads = parseInt(conversionRow.rows[0].converted_leads, 10)
      const leadToBuyerRate = totalLeads > 0 ? (convertedLeads / totalLeads) * 100 : null
      const avgDaysToConvert = conversionRow.rows[0].avg_days !== null ? parseFloat(conversionRow.rows[0].avg_days) : null

      const totalOrders = parseInt(orderRow.rows[0].total, 10)
      const refundedOrders = parseInt(orderRow.rows[0].refunded, 10)
      const refundRate = totalOrders > 0 ? (refundedOrders / totalOrders) * 100 : null

      const newCustomerOrders = parseInt(newVsReturningRow.rows[0].new_count, 10)
      const returningCustomerOrders = parseInt(newVsReturningRow.rows[0].returning_count, 10)
      const repeatPurchaseRate =
        newCustomerOrders + returningCustomerOrders > 0
          ? (returningCustomerOrders / (newCustomerOrders + returningCustomerOrders)) * 100
          : null
      const avgDaysFirstClickToPurchase =
        firstClickDaysRow.rows[0].avg_days !== null ? parseFloat(firstClickDaysRow.rows[0].avg_days) : null
      const medianDaysFirstClickToPurchase =
        firstClickDaysRow.rows[0].median_days !== null ? parseFloat(firstClickDaysRow.rows[0].median_days) : null
      const firstClickBuyers = parseInt(firstClickDaysRow.rows[0].buyers, 10)

      const orderByDate = new Map(orderSeriesRow.rows.map((r) => [r.date, r]))
      const newVsReturningByDate = new Map(newVsReturningSeriesRow.rows.map((r) => [r.date, r]))
      const series = dateList(from, to).map((date) => {
        const orderDay = orderByDate.get(date)
        const nvrDay = newVsReturningByDate.get(date)
        const dayTotal = orderDay ? parseInt(orderDay.total, 10) : 0
        const dayRefunded = orderDay ? parseInt(orderDay.refunded, 10) : 0
        const dayNew = nvrDay ? parseInt(nvrDay.new_count, 10) : 0
        const dayReturning = nvrDay ? parseInt(nvrDay.returning_count, 10) : 0
        return {
          date,
          totalOrders: dayTotal,
          refundRate: dayTotal > 0 ? (dayRefunded / dayTotal) * 100 : 0,
          repeatPurchaseRate: dayNew + dayReturning > 0 ? (dayReturning / (dayNew + dayReturning)) * 100 : 0,
        }
      })

      return reply.send({
        from,
        to,
        totalLeads,
        convertedLeads,
        leadToBuyerRate,
        avgDaysToConvert,
        totalOrders,
        refundedOrders,
        refundRate,
        newCustomerOrders,
        returningCustomerOrders,
        repeatPurchaseRate,
        avgDaysFirstClickToPurchase,
        medianDaysFirstClickToPurchase,
        firstClickBuyers,
        aovBySource: aovBySource.rows.map((r) => ({
          source: r.utm_source ?? '(unknown)',
          aov: parseFloat(r.aov),
          sales: parseInt(r.sales, 10),
        })),
        series,
      })
    }
  )

  // MOF (middle of funnel): engagement between the first click and a lead/purchase —
  // the one funnel stage with no existing report, using pageviews/sessions as the
  // proxy signal since add-to-cart tracking doesn't exist yet (Step 11 backlog).
  app.get<{ Params: { id: string }; Querystring: MofQuery }>(
    '/clients/:id/reports/mof',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)

      // 2026-12-08 accuracy rework:
      // - Visits, not raw sessions: a visitor's sessions that start within 30
      //   minutes of their previous one are the same visit, and suspected bots
      //   are left out.
      // - Product views / add to cart / checkout count PEOPLE (distinct
      //   visitors), so each funnel step is comparable with orders.
      // - Checkout initiated comes from Shopify's checkout webhook when it's
      //   set up; otherwise it's estimated as at least the day's orders (every
      //   order went through checkout; the pixel can't see Shopify's checkout).
      // - Cart abandonment = people who added to cart vs orders. It used to
      //   count every add-to-cart from a visitor Kado couldn't match to an email
      //   as abandoned, which most buyers are.
      const [visitsByDay, pageviewsByDay, cartPeopleByDay, cartPeopleTotal, ordersByDay, ordersTotal, checkoutsByDay, firstCheckout, shopifySessions] =
        await Promise.all([
          db.query<{ date: string; visits: string; engaged: string }>(
            `WITH x AS (
               SELECT id, visitor_id, started_at,
                      CASE WHEN LAG(started_at) OVER w IS NULL OR started_at - LAG(started_at) OVER w >= INTERVAL '30 minutes'
                           THEN 1 ELSE 0 END AS new_visit
               FROM sessions
               WHERE client_id = $1 AND NOT COALESCE(is_suspected_bot, false) AND NOT from_order
                 AND started_at >= ($2::date - 1) AND started_at < ($3::date + 1)
               WINDOW w AS (PARTITION BY visitor_id ORDER BY started_at)
             ), v AS (
               SELECT id, visitor_id, started_at,
                      SUM(new_visit) OVER (PARTITION BY visitor_id ORDER BY started_at ROWS UNBOUNDED PRECEDING) AS visit_no
               FROM x
             ), g AS (
               SELECT v.visitor_id, v.visit_no, MIN(v.started_at) AS start, COUNT(pv.session_id) AS pvs
               FROM v LEFT JOIN pageviews pv ON pv.session_id = v.id
               GROUP BY v.visitor_id, v.visit_no
             )
             SELECT start::date::text AS date, COUNT(*) AS visits, COUNT(*) FILTER (WHERE pvs > 1) AS engaged
             FROM g WHERE start::date BETWEEN $2 AND $3 GROUP BY start::date`,
            [clientId, from, to]
          ),
          db.query<{ date: string; total: string }>(
            `SELECT pv.timestamp::date::text AS date, COUNT(*) AS total
             FROM pageviews pv JOIN sessions s ON s.id = pv.session_id
             WHERE pv.client_id = $1 AND pv.timestamp::date BETWEEN $2 AND $3 AND NOT COALESCE(s.is_suspected_bot, false)
             GROUP BY pv.timestamp::date`,
            [clientId, from, to]
          ),
          db.query<{ date: string; event_type: string; people: string }>(
            `SELECT ce.created_at::date::text AS date, ce.event_type, COUNT(DISTINCT s.visitor_id) AS people
             FROM cart_events ce JOIN sessions s ON s.id = ce.session_id
             WHERE ce.client_id = $1 AND ce.created_at::date BETWEEN $2 AND $3 AND NOT COALESCE(s.is_suspected_bot, false)
             GROUP BY ce.created_at::date, ce.event_type`,
            [clientId, from, to]
          ),
          db.query<{ event_type: string; people: string }>(
            `SELECT ce.event_type, COUNT(DISTINCT s.visitor_id) AS people
             FROM cart_events ce JOIN sessions s ON s.id = ce.session_id
             WHERE ce.client_id = $1 AND ce.created_at::date BETWEEN $2 AND $3 AND NOT COALESCE(s.is_suspected_bot, false)
             GROUP BY ce.event_type`,
            [clientId, from, to]
          ),
          db.query<{ date: string; orders: string }>(
            `SELECT purchased_at::date::text AS date, COUNT(*) AS orders FROM purchases
             WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3 GROUP BY purchased_at::date`,
            [clientId, from, to]
          ),
          db.query<{ orders: string; revenue: string }>(
            `SELECT COUNT(*) AS orders, COALESCE(SUM(${revenueSql()}), 0) AS revenue FROM purchases
             WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3 AND NOT refunded`,
            [clientId, from, to]
          ),
          db.query<{ date: string; total: string }>(
            `SELECT created_at::date::text AS date, COUNT(*) AS total FROM shopify_checkouts
             WHERE client_id = $1 AND created_at::date BETWEEN $2 AND $3 GROUP BY created_at::date`,
            [clientId, from, to]
          ),
          db.query<{ first: string | null }>(
            `SELECT MIN(created_at)::date::text AS first FROM shopify_checkouts WHERE client_id = $1`,
            [clientId]
          ),
          // Shopify's own storefront numbers, when an Admin API token is set.
          db.query<{ date: string; sessions: number; cart_sessions: number | null; checkout_sessions: number | null; completed_sessions: number | null }>(
            `SELECT date::text AS date, sessions, cart_sessions, checkout_sessions, completed_sessions
             FROM shopify_daily_sessions WHERE client_id = $1 AND date BETWEEN $2 AND $3`,
            [clientId, from, to]
          ),
        ])

      const toMap = <T,>(rows: T[], key: (r: T) => string, val: (r: T) => number) => new Map(rows.map((r) => [key(r), val(r)]))
      const visitsByDate = toMap(visitsByDay.rows, (r) => r.date, (r) => parseInt(r.visits, 10))
      const engagedByDate = toMap(visitsByDay.rows, (r) => r.date, (r) => parseInt(r.engaged, 10))
      const pageviewsByDate = toMap(pageviewsByDay.rows, (r) => r.date, (r) => parseInt(r.total, 10))
      const ordersByDate = toMap(ordersByDay.rows, (r) => r.date, (r) => parseInt(r.orders, 10))
      const shopifyCheckoutsByDate = toMap(checkoutsByDay.rows, (r) => r.date, (r) => parseInt(r.total, 10))
      const cartByDate = new Map<string, Record<string, number>>()
      for (const r of cartPeopleByDay.rows) {
        const entry = cartByDate.get(r.date) ?? {}
        entry[r.event_type] = parseInt(r.people, 10)
        cartByDate.set(r.date, entry)
      }
      const firstCheckoutDay = firstCheckout.rows[0]?.first ?? null
      // 2026-12-08: Shopify's own sessions / cart / checkout counts win on any
      // day they're synced (more accurate); Kado's counts fill the other days.
      const shopifyByDate = new Map(shopifySessions.rows.map((r) => [r.date, r]))

      const series = dateList(from, to).map((date) => {
        const kadoVisits = visitsByDate.get(date) ?? 0
        const dayPageviews = pageviewsByDate.get(date) ?? 0
        const dayCart = cartByDate.get(date) ?? {}
        const dayOrders = ordersByDate.get(date) ?? 0
        const sd = shopifyByDate.get(date)
        const fromShopify = firstCheckoutDay !== null && date >= firstCheckoutDay
        const dayCheckouts = sd && sd.checkout_sessions != null
          ? Number(sd.checkout_sessions)
          : fromShopify
            ? Math.max(shopifyCheckoutsByDate.get(date) ?? 0, dayOrders)
            : Math.max(dayCart.begin_checkout ?? 0, dayOrders)
        const addToCart = sd && sd.cart_sessions != null ? Number(sd.cart_sessions) : dayCart.add_to_cart ?? 0
        // Shopify: cart sessions that didn't complete checkout. Kado: people who
        // added to cart minus that day's orders.
        const abandoned = sd && sd.cart_sessions != null && sd.completed_sessions != null
          ? Math.max(0, Number(sd.cart_sessions) - Number(sd.completed_sessions))
          : Math.max(0, (dayCart.add_to_cart ?? 0) - dayOrders)
        return {
          date,
          sessions: sd ? Number(sd.sessions) : kadoVisits,
          kadoVisits,
          source: sd ? ('shopify' as const) : ('kado' as const),
          pageviews: dayPageviews,
          // Pages per visit stays on Kado's own visits (pageviews are Kado's).
          avgPageviewsPerSession: kadoVisits > 0 ? dayPageviews / kadoVisits : 0,
          viewContentCount: dayCart.view_item ?? 0,
          addToCartCount: addToCart,
          abandonedCount: abandoned,
          initiateCheckoutCount: dayCheckouts,
        }
      })

      const sum = (f: (p: (typeof series)[number]) => number) => series.reduce((a, p) => a + f(p), 0)
      const shopifyDays = series.filter((p) => p.source === 'shopify').length
      const sessionSource: 'shopify' | 'kado' | 'mixed' =
        shopifyDays === 0 ? 'kado' : shopifyDays === series.length ? 'shopify' : 'mixed'
      const totalSessions = sum((p) => p.sessions)
      const kadoVisits = sum((p) => p.kadoVisits)
      const totalPageviews = sum((p) => p.pageviews)
      const engagedSessions = [...engagedByDate.values()].reduce((a, b) => a + b, 0)
      const cartPeople = Object.fromEntries(cartPeopleTotal.rows.map((r) => [r.event_type, parseInt(r.people, 10)]))
      const viewContentCount = cartPeople.view_item ?? 0

      const orders = parseInt(ordersTotal.rows[0].orders, 10)
      const revenue = parseFloat(ordersTotal.rows[0].revenue)
      const aov = orders > 0 ? revenue / orders : 0
      // Kado-only ranges keep the distinct-people count across the whole range;
      // once any Shopify day is in, add the per-day figures.
      const addToCartCount = sessionSource === 'kado' ? cartPeople.add_to_cart ?? 0 : sum((p) => p.addToCartCount)
      // Shopify counts an add on Monday + purchase on Wednesday as abandoned;
      // take out the share Kado saw come back and buy within 7 days.
      const [lateBuy, people] = await Promise.all([
        sessionSource === 'kado' ? Promise.resolve(null) : getLateBuyShare(clientId, from, to),
        getPeopleStats(clientId, from, to),
      ])
      const rawAbandoned = sessionSource === 'kado' ? Math.max(0, addToCartCount - orders) : sum((p) => p.abandonedCount)
      const abandonedCartCount = Math.round(rawAbandoned * (1 - (lateBuy?.share ?? 0)))
      const cartAbandonmentRate = addToCartCount > 0 ? (abandonedCartCount / addToCartCount) * 100 : null
      const initiateCheckoutCount = sum((p) => p.initiateCheckoutCount)
      const checkoutSource: 'shopify' | 'estimated' | 'mixed' =
        sessionSource === 'shopify'
          ? 'shopify'
          : firstCheckoutDay === null || firstCheckoutDay > to ? (sessionSource === 'mixed' ? 'mixed' : 'estimated') : firstCheckoutDay <= from ? 'shopify' : 'mixed'

      // Conversion rate: Kado's (orders ÷ Kado visits) and, when synced, Shopify's
      // own (sessions that completed checkout ÷ sessions).
      const kadoConversionRate = kadoVisits > 0 ? (orders / kadoVisits) * 100 : null
      const sh = shopifySessions.rows
      const shSum = (k: 'sessions' | 'cart_sessions' | 'checkout_sessions' | 'completed_sessions') =>
        sh.reduce((a, r) => a + (Number(r[k]) || 0), 0)
      const shopify =
        sh.length > 0
          ? {
              days: sh.length,
              sessions: shSum('sessions'),
              cartSessions: shSum('cart_sessions'),
              checkoutSessions: shSum('checkout_sessions'),
              completedSessions: shSum('completed_sessions'),
              conversionRate: shSum('sessions') > 0 ? (shSum('completed_sessions') / shSum('sessions')) * 100 : null,
            }
          : null

      return reply.send({
        from,
        to,
        totalSessions,
        sessionSource,
        // Unique people (bots excluded), split new vs returning.
        people,
        kadoVisits,
        totalPageviews,
        engagedSessions,
        // Pages per visit and engagement use Kado's own visits: the page
        // views they divide are Kado's.
        avgPageviewsPerSession: kadoVisits > 0 ? totalPageviews / kadoVisits : null,
        engagementRate: kadoVisits > 0 ? (engagedSessions / kadoVisits) * 100 : null,
        viewContentCount,
        addToCartCount,
        initiateCheckoutCount,
        checkoutSource,
        abandonedCartCount,
        // Valued at the store's average order value: what those carts were
        // likely worth, not the sum of every item ever added.
        abandonedCartValue: abandonedCartCount * aov,
        cartAbandonmentRate,
        rawCartAbandonmentRate: lateBuy && addToCartCount > 0 ? (rawAbandoned / addToCartCount) * 100 : null,
        boughtLaterPct: lateBuy?.share != null ? lateBuy.share * 100 : null,
        // Shopify's own figure is the headline whenever it's synced (more
        // accurate session counting); Kado's orders ÷ visits otherwise.
        conversionRate: shopify?.conversionRate ?? kadoConversionRate,
        conversionSource: shopify?.conversionRate != null ? 'shopify' : 'kado',
        kadoConversionRate,
        shopify,
        series,
      })
    }
  )

  // Per-product breakdown of the same cart_events MOF already aggregates by
  // event_type only — every distinct product that was viewed/added/abandoned in
  // the range, not just a top-N slice. Grouped by product_id (the more reliable
  // identifier — the fallback theme-snippet path only ever sends an id, no
  // name), with product_name picked via MAX() since it should be stable per id.
  // Abandonment reuses the exact same per-visitor "no purchase after this add"
  // heuristic as the MOF cartAbandonmentRate above, just grouped by product too.
  app.get<{ Params: { id: string }; Querystring: CartProductsQuery }>(
    '/clients/:id/reports/cart-products',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)

      const [countsRows, abandonedRows] = await Promise.all([
        db.query<{ product_id: string; product_name: string | null; event_type: string; total: string; value: string }>(
          // Counts people (distinct visitors, bots excluded), same as MOF.
          `SELECT COALESCE(ce.product_id, '(no product id)') AS product_id,
                  MAX(ce.product_name) AS product_name,
                  ce.event_type,
                  COUNT(DISTINCT s.visitor_id) AS total,
                  COALESCE(SUM(ce.value), 0) AS value
           FROM cart_events ce JOIN sessions s ON s.id = ce.session_id
           WHERE ce.client_id = $1 AND ce.created_at::date BETWEEN $2 AND $3 AND NOT COALESCE(s.is_suspected_bot, false)
           GROUP BY COALESCE(ce.product_id, '(no product id)'), ce.event_type`,
          [clientId, from, to]
        ),
        // 2026-12-08: abandoned = people who added this product minus orders
        // of it (matched by product name), instead of every add from a visitor
        // Kado couldn't match to an email.
        db.query<{ product_id: string; total: string }>(
          `WITH carts AS (
             SELECT COALESCE(ce.product_id, '(no product id)') AS product_id, MAX(ce.product_name) AS product_name,
                    COUNT(DISTINCT s.visitor_id) AS people
             FROM cart_events ce JOIN sessions s ON s.id = ce.session_id
             WHERE ce.client_id = $1 AND ce.event_type = 'add_to_cart' AND ce.created_at::date BETWEEN $2 AND $3
               AND NOT COALESCE(s.is_suspected_bot, false)
             GROUP BY COALESCE(ce.product_id, '(no product id)')
           )
           SELECT c.product_id,
                  GREATEST(0, c.people - (
                    SELECT COUNT(*) FROM purchases p
                    WHERE p.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3
                      AND c.product_name IS NOT NULL AND lower(p.product) = lower(c.product_name)
                  )) AS total
           FROM carts c`,
          [clientId, from, to]
        ),
      ])

      interface ProductAgg {
        productId: string
        productName: string | null
        viewCount: number
        addToCartCount: number
        initiateCheckoutCount: number
        cartValue: number
        abandonedCount: number
      }
      const byProduct = new Map<string, ProductAgg>()
      const getEntry = (productId: string): ProductAgg => {
        let entry = byProduct.get(productId)
        if (!entry) {
          entry = {
            productId,
            productName: null,
            viewCount: 0,
            addToCartCount: 0,
            initiateCheckoutCount: 0,
            cartValue: 0,
            abandonedCount: 0,
          }
          byProduct.set(productId, entry)
        }
        return entry
      }
      for (const r of countsRows.rows) {
        const entry = getEntry(r.product_id)
        entry.productName = entry.productName ?? r.product_name
        const total = parseInt(r.total, 10)
        if (r.event_type === 'view_item') entry.viewCount = total
        else if (r.event_type === 'add_to_cart') {
          entry.addToCartCount = total
          entry.cartValue = parseFloat(r.value)
        } else if (r.event_type === 'begin_checkout') entry.initiateCheckoutCount = total
      }
      for (const r of abandonedRows.rows) {
        getEntry(r.product_id).abandonedCount = parseInt(r.total, 10)
      }

      const products = Array.from(byProduct.values())
        .filter((p) => p.addToCartCount > 0 || p.viewCount > 0 || p.initiateCheckoutCount > 0)
        .map((p) => ({
          ...p,
          productName: p.productName ?? '(unnamed product)',
          abandonmentRate: p.addToCartCount > 0 ? (p.abandonedCount / p.addToCartCount) * 100 : null,
        }))
        .sort((a, b) => b.addToCartCount - a.addToCartCount)

      return reply.send({ from, to, products })
    }
  )

  // Performance spike flags (lib/spikeFlags.ts): the latest day's stored
  // flags, read only, for the Overview card. Only flags from the last 2 ET
  // days count as active.
  app.get<{ Params: { id: string } }>('/clients/:id/reports/performance-flags', async (req) => {
    const { rows } = await db.query<{
      as_of: string
      metric: string
      kind: string
      window_label: string
      current_value: string
      baseline_value: string
      change_pct: string
      driver: string | null
      tracking_suspect: boolean
      headline: string
      line: string
    }>(
      `SELECT as_of::text AS as_of, metric, kind, window_label, current_value, baseline_value, change_pct, driver, tracking_suspect, headline, line
       FROM performance_flags
       WHERE client_id = $1 AND as_of = (SELECT MAX(as_of) FROM performance_flags WHERE client_id = $1 AND as_of >= $2)
       ORDER BY CASE metric WHEN 'sales' THEN 0 WHEN 'cpa' THEN 1 WHEN 'roas' THEN 2 ELSE 3 END, kind DESC`,
      [req.params.id, addDays(etToday(), -2)]
    )
    return {
      asOf: rows[0]?.as_of ?? null,
      flags: rows.map((r) => ({
        metric: r.metric,
        kind: r.kind,
        windowLabel: r.window_label,
        current: Number(r.current_value),
        normal: Number(r.baseline_value),
        changePct: Number(r.change_pct),
        driver: r.driver,
        trackingSuspect: r.tracking_suspect,
        headline: r.headline,
        line: r.line,
      })),
    }
  })

  // Step 43 — budget pacing. Always the CURRENT calendar month (not the report's
  // usual date-range presets) — pacing is inherently "this month so far," a custom
  // range wouldn't mean anything for it. Timezone: uses server-local calendar days
  // via plain Date, matching how the rest of this app buckets spend by date already.
  app.get<{ Params: { id: string } }>('/clients/:id/reports/budget-pacing', async (req, reply) => {
    const clientId = req.params.id
    const { rows: clientRows } = await db.query<{ monthly_budget_target: string | null }>(
      `SELECT monthly_budget_target FROM clients WHERE id = $1`,
      [clientId]
    )
    if (clientRows.length === 0) return reply.code(404).send({ error: 'Not found' })
    const target = clientRows[0].monthly_budget_target === null ? null : parseFloat(clientRows[0].monthly_budget_target)

    // ET month (2026-12-14). Custom costs are not ad spend for ROAS, but the
    // monthly budget covers both, so pacing keeps them in.
    const today = etToday()
    const daysInMonth = Number(etMonthEnd(today).slice(8, 10))
    const dayOfMonth = Number(today.slice(8, 10))

    const { rows: spendRows } = await db.query<{ total: string }>(
      `SELECT
         (SELECT COALESCE(SUM(spend), 0) FROM ad_costs WHERE client_id = $1 AND date >= $2 AND date <= $3) +
         (SELECT COALESCE(SUM(spend), 0) FROM custom_costs WHERE client_id = $1 AND date >= $2 AND date <= $3)
         AS total`,
      [clientId, etMonthStart(today), today]
    )
    const spendToDate = parseFloat(spendRows[0].total)
    const expectedSpendToDate = target === null ? null : (target / daysInMonth) * dayOfMonth
    const projectedMonthEndSpend = dayOfMonth > 0 ? (spendToDate / dayOfMonth) * daysInMonth : spendToDate
    const paceStatus =
      target === null
        ? null
        : projectedMonthEndSpend > target * 1.05
          ? 'over'
          : projectedMonthEndSpend < target * 0.95
            ? 'under'
            : 'on_track'

    return reply.send({
      month: today.slice(0, 7),
      daysInMonth,
      dayOfMonth,
      target,
      spendToDate,
      expectedSpendToDate,
      projectedMonthEndSpend,
      paceStatus,
    })
  })

  // Step 46 — email/SMS marketing attribution. Klaviyo's own campaign reporting
  // (opens/clicks/revenue per campaign), previously nowhere in this app — the
  // existing 'klaviyo' integration (Step 12) only ever added a person to a list,
  // no visibility into campaign performance existed at all.
  // 2026-12-14: daily rows only (basis = 'daily'), summed over the date range.
  // The old rows were 30-day totals stamped on each sync date; summing them
  // counted the same sends many times.
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>('/clients/:id/reports/email-sms', async (req, reply) => {
    const { from, to } = defaultRange(req.query.from, req.query.to)
    const { rows } = await db.query<{
      campaign_id: string
      campaign_name: string | null
      channel: string
      recipients: string
      opens: string
      clicks: string
      revenue: string
      orders: string
    }>(
      `SELECT campaign_id, campaign_name, channel,
              SUM(recipients) AS recipients, SUM(opens) AS opens, SUM(clicks) AS clicks,
              SUM(revenue) AS revenue, SUM(orders) AS orders
       FROM email_campaign_stats WHERE client_id = $1 AND basis = 'daily' AND date BETWEEN $2 AND $3
       GROUP BY campaign_id, campaign_name, channel
       ORDER BY SUM(revenue) DESC`,
      [req.params.id, from, to]
    )

    const campaigns = rows.map((r) => {
      const recipients = parseInt(r.recipients, 10)
      const opens = parseInt(r.opens, 10)
      const clicks = parseInt(r.clicks, 10)
      const revenue = parseFloat(r.revenue)
      const orders = parseInt(r.orders, 10)
      return {
        campaignId: r.campaign_id,
        campaignName: r.campaign_name ?? '(unnamed campaign)',
        channel: r.channel as 'email' | 'sms',
        recipients,
        opens,
        clicks,
        revenue,
        orders,
        openRate: recipients > 0 ? (opens / recipients) * 100 : null,
        clickRate: recipients > 0 ? (clicks / recipients) * 100 : null,
        revenuePerRecipient: recipients > 0 ? revenue / recipients : null,
      }
    })

    const totals = campaigns.reduce(
      (acc, c) => ({
        recipients: acc.recipients + c.recipients,
        revenue: acc.revenue + c.revenue,
        orders: acc.orders + c.orders,
      }),
      { recipients: 0, revenue: 0, orders: 0 }
    )

    return reply.send({ campaigns, totals })
  })

  // Step 49 — revenue/ROAS/CAC forecasting via a simple linear trend (see
  // lib/forecasting.ts) over the trailing 60 days, projected 7 and 30 days
  // forward. Always the trailing 60 days, not the report's date-range presets —
  // a forecast needs a fixed, sufficiently long lookback to fit a trend against.
  app.get<{ Params: { id: string } }>('/clients/:id/reports/forecast', async (req, reply) => {
    const clientId = req.params.id
    const LOOKBACK_DAYS = 60
    const untilStr = etToday()
    const sinceStr = addDays(untilStr, -(LOOKBACK_DAYS - 1))
    const until = new Date(`${untilStr}T00:00:00Z`)
    const since = new Date(`${sinceStr}T00:00:00Z`)

    const [costByDay, revenueByDay, customersByDay] = await Promise.all([
      db.query<{ date: string; total: string }>(
        `SELECT date::text, SUM(spend) AS total FROM (
           SELECT date, spend FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3
           UNION ALL
           SELECT date, spend FROM custom_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3
         ) combined GROUP BY date`,
        [clientId, sinceStr, untilStr]
      ),
      db.query<{ date: string; total: string }>(
        `SELECT p.purchased_at::date::text AS date, SUM(a.attributed_revenue) AS total
         FROM attributions a JOIN purchases p ON p.id = a.purchase_id
         WHERE a.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3
         GROUP BY p.purchased_at::date`,
        [clientId, sinceStr, untilStr]
      ),
      db.query<{ date: string; total: string }>(
        `SELECT first_purchase_date::date::text AS date, COUNT(*) AS total
         FROM customer_ltv WHERE client_id = $1 AND first_purchase_date::date BETWEEN $2 AND $3
         GROUP BY first_purchase_date::date`,
        [clientId, sinceStr, untilStr]
      ),
    ])

    const costMap = new Map(costByDay.rows.map((r) => [r.date, parseFloat(r.total)]))
    const revenueMap = new Map(revenueByDay.rows.map((r) => [r.date, parseFloat(r.total)]))
    const customersMap = new Map(customersByDay.rows.map((r) => [r.date, parseInt(r.total, 10)]))

    const dailyCost: number[] = []
    const dailyRevenue: number[] = []
    const dailyCustomers: number[] = []
    for (let d = new Date(since); d <= until; d.setUTCDate(d.getUTCDate() + 1)) {
      const key = d.toISOString().slice(0, 10)
      dailyCost.push(costMap.get(key) ?? 0)
      dailyRevenue.push(revenueMap.get(key) ?? 0)
      dailyCustomers.push(customersMap.get(key) ?? 0)
    }

    const buildForecast = (daysAhead: number) => {
      const cost = projectSum(dailyCost, daysAhead)
      const revenue = projectSum(dailyRevenue, daysAhead)
      const newCustomers = projectSum(dailyCustomers, daysAhead)
      return {
        days: daysAhead,
        projectedRevenue: revenue,
        projectedCost: cost,
        projectedRoas: cost > 0 ? revenue / cost : null,
        projectedNewCustomers: Math.round(newCustomers),
        projectedCac: newCustomers > 0 ? cost / newCustomers : null,
      }
    }

    return reply.send({
      lookbackDays: LOOKBACK_DAYS,
      from: sinceStr,
      to: untilStr,
      forecast7d: buildForecast(7),
      forecast30d: buildForecast(30),
    })
  })

  // Step 52 — Media Mix Modeling. See lib/mmm.ts for the full methodology
  // disclosure (a straightforward multiple linear regression, not Northbeam-style
  // Bayesian MMM+ with adstock/saturation curves).
  app.get<{ Params: { id: string } }>('/clients/:id/reports/mmm', async (req, reply) => {
    return reply.send(await computeMMM(req.params.id))
  })

  // Saturation-curve budget scenario simulator — see lib/mmmScenario.ts for the
  // full methodology. A POST (not GET) because the proposed reallocation is a
  // real request body, not a cacheable report query.
  app.post<{ Params: { id: string }; Body: { adjustments: ScenarioAdjustment[] } }>(
    '/clients/:id/reports/mmm-scenario',
    async (req, reply) => {
      const adjustments = Array.isArray(req.body?.adjustments) ? req.body.adjustments : []
      return reply.send(await computeMmmScenario(req.params.id, adjustments))
    }
  )

  // Named, curated "best path" callouts (Rockerbox's Marketing Paths pattern) for
  // the Leads page - see lib/bestPaths.ts for the full methodology.
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>(
    '/clients/:id/reports/best-paths',
    async (req, reply) => {
      const { from, to } = defaultRange(req.query.from, req.query.to)
      return reply.send(await computeBestPaths(req.params.id, from, to))
    }
  )

  // Phase 2 (2026-07-28), generalized to every niche in Phase 3: the
  // "Customer Buying Journey" tab and its per-niche equivalents (Leads,
  // Subscribers, Booked Calls, Customers). Avg days/sessions to convert, top
  // converting creatives, and the per-person table. See lib/buyingJourney.ts
  // for the full methodology — which event type counts as "a conversion" is
  // driven entirely by the client's niche, not hardcoded to purchases.
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>(
    '/clients/:id/reports/buying-journey',
    async (req, reply) => {
      const { from, to } = defaultRange(req.query.from, req.query.to)
      const { rows } = await db.query<{ niche: string }>('SELECT niche FROM clients WHERE id = $1', [req.params.id])
      const niche = rows[0]?.niche ?? 'other'
      return reply.send(await computeBuyingJourneySummary(req.params.id, niche, from, to))
    }
  )

  // First-touch vs last-touch revenue, side by side, per campaign — the
  // account-wide `attribution_model` setting only ever lets a report reflect
  // one model at a time; this recomputes both directly from raw session data
  // (see lib/attributionComparison.ts) so they can be compared without
  // switching that setting back and forth.
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>(
    '/clients/:id/reports/attribution-comparison',
    async (req, reply) => {
      const { from, to } = defaultRange(req.query.from, req.query.to)
      return reply.send({ campaigns: await computeAttributionComparison(req.params.id, from, to) })
    }
  )

  // U-Shaped vs Time-Decay comparison for the lead-driven niches (see
  // attributionDefaults.ts) - the equivalent of attribution-comparison above,
  // but for niches whose conversion event (lead/qualified call/subscription)
  // never has rows in the purchase-only `attributions` table at all.
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>(
    '/clients/:id/reports/attribution-model-comparison',
    async (req, reply) => {
      const { from, to } = defaultRange(req.query.from, req.query.to)
      const { rows } = await db.query<{ niche: string }>('SELECT niche FROM clients WHERE id = $1', [req.params.id])
      const niche = rows[0]?.niche ?? 'other'
      return reply.send({ campaigns: await computeAttributionModelComparison(req.params.id, niche, from, to) })
    }
  )

  // Customer Journey / Ad Role breakdown - every creative that appears in a
  // converting journey, tagged by whether it was the opener (first touch),
  // the closer (last touch), or an assist (a middle touch), so a cold-traffic
  // opener doesn't get judged - and cut - purely on last-click revenue. See
  // lib/creativeRoles.ts for the full methodology.
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>(
    '/clients/:id/reports/creative-roles',
    async (req, reply) => {
      const { from, to } = defaultRange(req.query.from, req.query.to)
      const { rows } = await db.query<{ niche: string }>('SELECT niche FROM clients WHERE id = $1', [req.params.id])
      const niche = rows[0]?.niche ?? 'other'
      return reply.send({ creatives: await computeCreativeRoles(req.params.id, niche, from, to) })
    }
  )

  // Customer Journey path clustering - "N% of buyers touched only this one
  // campaign/creative before buying." See lib/journeyPaths.ts for the full
  // methodology, including why consecutive-repeat collapsing was essential
  // once this was prototyped against real data.
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>(
    '/clients/:id/reports/journey-paths',
    async (req, reply) => {
      const { from, to } = defaultRange(req.query.from, req.query.to)
      const { rows } = await db.query<{ niche: string }>('SELECT niche FROM clients WHERE id = $1', [req.params.id])
      const niche = rows[0]?.niche ?? 'other'
      return reply.send(await computeJourneyPaths(req.params.id, niche, from, to))
    }
  )

  // Step 59 — data-driven ("algorithmic") attribution via a Markov chain
  // removal-effect model. See lib/markovAttribution.ts for the full methodology
  // disclosure — this is a channel-level comparison view computed over the
  // account's aggregate history, deliberately separate from whichever rule-based
  // model (Steps 6/30) actually drives the revenue numbers shown everywhere else.
  app.get<{ Params: { id: string }; Querystring: OverviewQuery }>(
    '/clients/:id/reports/markov-attribution',
    async (req, reply) => {
      const { from, to } = defaultRange(req.query.from, req.query.to)
      return reply.send(await computeMarkovAttribution(req.params.id, from, to))
    }
  )

  // Step 56 — invalid-traffic visibility. Advisory only, same "flag, don't
  // silently act" pattern as pause candidates/creative fatigue — nothing here
  // excludes anything from other reports automatically. Note honestly disclosed
  // in the response: this app's ad_costs (spend/clicks/impressions) come from
  // each ad platform's own reported numbers, not this pixel, so invalid traffic
  // here mainly corrupts funnel/engagement metrics, not ad spend efficiency.
  app.get<{ Params: { id: string }; Querystring: OverviewQuery }>(
    '/clients/:id/reports/invalid-traffic',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)

      const [totalRow, botRow, reasonRows] = await Promise.all([
        db.query<{ total: string }>(
          `SELECT COUNT(*) AS total FROM sessions WHERE client_id = $1 AND started_at::date BETWEEN $2 AND $3 AND NOT from_order`,
          [clientId, from, to]
        ),
        db.query<{ total: string }>(
          `SELECT COUNT(*) AS total FROM sessions WHERE client_id = $1 AND started_at::date BETWEEN $2 AND $3 AND is_suspected_bot`,
          [clientId, from, to]
        ),
        db.query<{ bot_reason: string; count: string }>(
          `SELECT bot_reason, COUNT(*) AS count FROM sessions
           WHERE client_id = $1 AND started_at::date BETWEEN $2 AND $3 AND is_suspected_bot
           GROUP BY bot_reason ORDER BY COUNT(*) DESC LIMIT 20`,
          [clientId, from, to]
        ),
      ])

      const totalSessions = parseInt(totalRow.rows[0].total, 10)
      const suspectedBotSessions = parseInt(botRow.rows[0].total, 10)

      return reply.send({
        from,
        to,
        totalSessions,
        suspectedBotSessions,
        suspectedBotRate: totalSessions > 0 ? (suspectedBotSessions / totalSessions) * 100 : null,
        topReasons: reasonRows.rows.map((r) => ({ reason: r.bot_reason, count: parseInt(r.count, 10) })),
      })
    }
  )

  app.get<{ Params: { id: string }; Querystring: LtvQuery }>(
    '/clients/:id/reports/ltv',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)

      // customer_ltv already carries acquisition_campaign (set at first-purchase time
      // by recordPurchase) and revenue_30d/60d/90d/180d/lifetime (kept current by the
      // nightly refresh:ltv job — Step 10). 2026-08-06: acquisition_campaign is a raw
      // copy of the first-touch session's utm_campaign, so it carries the same
      // dynamic-{{campaign.id}}-token problem the funnel breakdown route already
      // works around — a numeric campaign_id shows up as its own "(unknown)"-adjacent
      // cohort instead of folding into that campaign's real named cohort. Resolved via
      // a LATERAL join against ad_costs (gated by a numeric-looking regex so it never
      // runs for a real text campaign name), then GROUP BY the resolved name so a
      // numeric-id cohort and its real-named counterpart merge into one row.
      const { rows } = await db.query<{
        acquisition_campaign: string | null
        customers: string
        avg_30d: string
        avg_60d: string
        avg_90d: string
        avg_180d: string
        avg_lifetime: string
        total_lifetime: string
      }>(
        `SELECT
           resolved.campaign_name AS acquisition_campaign,
           COUNT(*) AS customers,
           AVG(resolved.revenue_30d) AS avg_30d,
           AVG(resolved.revenue_60d) AS avg_60d,
           AVG(resolved.revenue_90d) AS avg_90d,
           AVG(resolved.revenue_180d) AS avg_180d,
           AVG(resolved.revenue_lifetime) AS avg_lifetime,
           SUM(resolved.revenue_lifetime) AS total_lifetime
         FROM (
           SELECT COALESCE(ac.campaign_name, cl.acquisition_campaign) AS campaign_name,
                  cl.revenue_30d, cl.revenue_60d, cl.revenue_90d, cl.revenue_180d, cl.revenue_lifetime
           FROM customer_ltv cl
           LEFT JOIN LATERAL (
             SELECT campaign_name FROM ad_costs
             WHERE ad_costs.client_id = cl.client_id AND ad_costs.campaign_id = cl.acquisition_campaign
               AND ad_costs.campaign_name IS NOT NULL
             LIMIT 1
           ) ac ON cl.acquisition_campaign ~ '^\\d{10,20}$'
           WHERE cl.client_id = $1 AND cl.first_purchase_date::date BETWEEN $2 AND $3
         ) resolved
         GROUP BY resolved.campaign_name
         ORDER BY SUM(resolved.revenue_lifetime) DESC`,
        [clientId, from, to]
      )

      // Predictive LTV (Step 37) — cohort-curve extrapolation from this client's own
      // matured customers (see lib/predictiveLtv.ts), not a trained model. The curve
      // itself is computed from the client's WHOLE history, not just this date range,
      // for the largest sample; per-customer predictions are then averaged per campaign.
      const curve = await computeMaturityCurve(clientId)
      const { rows: customerRows } = await db.query<{
        acquisition_campaign: string | null
        revenue_30d: string
        revenue_180d: string
        revenue_lifetime: string
        first_purchase_date: string
      }>(
        `SELECT COALESCE(ac.campaign_name, cl.acquisition_campaign) AS acquisition_campaign,
                cl.revenue_30d, cl.revenue_180d, cl.revenue_lifetime, cl.first_purchase_date
         FROM customer_ltv cl
         LEFT JOIN LATERAL (
           SELECT campaign_name FROM ad_costs
           WHERE ad_costs.client_id = cl.client_id AND ad_costs.campaign_id = cl.acquisition_campaign
             AND ad_costs.campaign_name IS NOT NULL
           LIMIT 1
         ) ac ON cl.acquisition_campaign ~ '^\\d{10,20}$'
         WHERE cl.client_id = $1 AND cl.first_purchase_date::date BETWEEN $2 AND $3`,
        [clientId, from, to]
      )
      const predictedByCampaign = new Map<string, number[]>()
      for (const c of customerRows) {
        const key = c.acquisition_campaign ?? '(unknown)'
        const predicted = predictLifetimeValue(curve, {
          revenue_30d: parseFloat(c.revenue_30d),
          revenue_180d: parseFloat(c.revenue_180d),
          revenue_lifetime: parseFloat(c.revenue_lifetime),
          first_purchase_date: c.first_purchase_date,
        })
        if (predicted === null) continue
        if (!predictedByCampaign.has(key)) predictedByCampaign.set(key, [])
        predictedByCampaign.get(key)!.push(predicted)
      }
      const avgPredicted = (key: string): number | null => {
        const values = predictedByCampaign.get(key)
        if (!values || values.length === 0) return null
        return values.reduce((a, b) => a + b, 0) / values.length
      }

      return reply.send({
        from,
        to,
        predictiveLtvAvailable: curve.multiplier180From30 !== null && curve.multiplierLifetimeFrom180 !== null,
        campaigns: rows.map((r) => {
          const key = r.acquisition_campaign ?? '(unknown)'
          return {
            campaign_name: key,
            customers: parseInt(r.customers, 10),
            avgLtv30d: parseFloat(r.avg_30d),
            avgLtv60d: parseFloat(r.avg_60d),
            avgLtv90d: parseFloat(r.avg_90d),
            avgLtv180d: parseFloat(r.avg_180d),
            avgLtvLifetime: parseFloat(r.avg_lifetime),
            totalLtvLifetime: parseFloat(r.total_lifetime),
            predictedAvgLtv: avgPredicted(key),
          }
        }),
      })
    }
  )

  // Cohorts (Step 30): customer_ltv already carries every revenue-window snapshot
  // needed here — this is pure re-aggregation by acquisition month, no new data
  // collection. Deliberately not using defaultRange()/from-to like other reports:
  // a 30-day default window would show at most one partial cohort, which defeats
  // the point of a month-over-month cohort comparison — `months` controls how many
  // acquisition months back to include instead.
  app.get<{ Params: { id: string }; Querystring: CohortsQuery }>(
    '/clients/:id/reports/cohorts',
    async (req, reply) => {
      const clientId = req.params.id
      const months = Math.max(1, parseInt(req.query.months ?? '12', 10) || 12)

      const { rows } = await db.query<{
        cohort_month: string
        customers: string
        avg_30d: string
        avg_60d: string
        avg_90d: string
        avg_180d: string
        avg_lifetime: string
        total_lifetime: string
      }>(
        `SELECT
           DATE_TRUNC('month', first_purchase_date)::date::text AS cohort_month,
           COUNT(*) AS customers,
           AVG(revenue_30d) AS avg_30d,
           AVG(revenue_60d) AS avg_60d,
           AVG(revenue_90d) AS avg_90d,
           AVG(revenue_180d) AS avg_180d,
           AVG(revenue_lifetime) AS avg_lifetime,
           SUM(revenue_lifetime) AS total_lifetime
         FROM customer_ltv
         WHERE client_id = $1
           AND first_purchase_date IS NOT NULL
           AND first_purchase_date >= DATE_TRUNC('month', NOW()) - ($2 || ' months')::interval
         GROUP BY cohort_month
         ORDER BY cohort_month DESC`,
        [clientId, months]
      )

      return reply.send({
        months,
        cohorts: rows.map((r) => ({
          cohortMonth: r.cohort_month,
          customers: parseInt(r.customers, 10),
          avgLtv30d: parseFloat(r.avg_30d),
          avgLtv60d: parseFloat(r.avg_60d),
          avgLtv90d: parseFloat(r.avg_90d),
          avgLtv180d: parseFloat(r.avg_180d),
          avgLtvLifetime: parseFloat(r.avg_lifetime),
          totalLtvLifetime: parseFloat(r.total_lifetime),
        })),
      })
    }
  )

  // Subscriptions (Step 22) — MRR/churn/trial-conversion reporting for the SaaS
  // vertical (niche='saas'). Current MRR is a live snapshot (not date-scoped);
  // new/churned MRR and trial conversion are scoped to [from, to] via
  // subscription_events. The trend series is a running-total reconstruction —
  // MRR isn't a per-day metric like ad spend, it's cumulative, so every delta
  // up to and including the display range gets summed, then forward-filled across
  // days with no events (same "carry the last known value" as any balance-style metric).
  app.get<{ Params: { id: string }; Querystring: SubscriptionsQuery }>(
    '/clients/:id/reports/subscriptions',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)

      const [currentMrrRow, rangeStatsRow, deltaRows] = await Promise.all([
        db.query<{ current_mrr: string; active_count: string }>(
          `SELECT COALESCE(SUM(mrr_amount), 0) AS current_mrr, COUNT(*) AS active_count
           FROM subscriptions WHERE client_id = $1 AND status = 'active'`,
          [clientId]
        ),
        db.query<{
          trials_started: string
          trials_converted: string
          canceled_count: string
          new_mrr: string
          churned_mrr: string
          expansion_mrr: string
          contraction_mrr: string
        }>(
          `SELECT
             COUNT(*) FILTER (WHERE event_type = 'trial_started') AS trials_started,
             COUNT(*) FILTER (WHERE event_type = 'trial_converted') AS trials_converted,
             COUNT(*) FILTER (WHERE event_type = 'canceled') AS canceled_count,
             COALESCE(SUM(mrr_delta) FILTER (WHERE event_type IN ('created', 'trial_converted', 'reactivated')), 0) AS new_mrr,
             COALESCE(SUM(mrr_delta) FILTER (WHERE event_type = 'canceled'), 0) AS churned_mrr,
             COALESCE(SUM(mrr_delta) FILTER (WHERE event_type = 'plan_changed' AND mrr_delta > 0), 0) AS expansion_mrr,
             COALESCE(SUM(mrr_delta) FILTER (WHERE event_type = 'plan_changed' AND mrr_delta < 0), 0) AS contraction_mrr
           FROM subscription_events
           WHERE client_id = $1 AND occurred_at::date BETWEEN $2 AND $3`,
          [clientId, from, to]
        ),
        db.query<{ date: string; delta: string }>(
          `SELECT occurred_at::date::text AS date, SUM(mrr_delta) AS delta
           FROM subscription_events
           WHERE client_id = $1 AND occurred_at::date <= $2
           GROUP BY occurred_at::date
           ORDER BY occurred_at::date`,
          [clientId, to]
        ),
      ])

      const deltaByDate = new Map(deltaRows.rows.map((r) => [r.date, parseFloat(r.delta)]))
      const allDates = Array.from(deltaByDate.keys()).sort()
      let running = 0
      let dateIdx = 0
      const cumulativeByDate = new Map<string, number>()
      for (const date of allDates) {
        running += deltaByDate.get(date) ?? 0
        cumulativeByDate.set(date, running)
      }

      let lastKnown = 0
      const series = dateList(from, to).map((date) => {
        while (dateIdx < allDates.length && allDates[dateIdx] <= date) {
          lastKnown = cumulativeByDate.get(allDates[dateIdx])!
          dateIdx++
        }
        return { date, mrr: lastKnown }
      })

      // Starting MRR for Net Revenue Retention — the running total as of the last
      // event strictly before `from` (0 if this client has no subscription history
      // that far back). allDates/cumulativeByDate already cover every event up to
      // `to` with no lower bound, so this is the same reconstruction the trend
      // series above already does, just read at one specific point instead of
      // forward-filled across the whole range.
      let startingMrr = 0
      for (const date of allDates) {
        if (date >= from) break
        startingMrr = cumulativeByDate.get(date)!
      }

      const trialsStarted = parseInt(rangeStatsRow.rows[0].trials_started, 10)
      const trialsConverted = parseInt(rangeStatsRow.rows[0].trials_converted, 10)
      const canceledCount = parseInt(rangeStatsRow.rows[0].canceled_count, 10)
      const currentMrr = parseFloat(currentMrrRow.rows[0].current_mrr)
      const activeCount = parseInt(currentMrrRow.rows[0].active_count, 10)
      const expansionMrr = parseFloat(rangeStatsRow.rows[0].expansion_mrr)
      const contractionMrr = parseFloat(rangeStatsRow.rows[0].contraction_mrr)
      const churnedMrr = parseFloat(rangeStatsRow.rows[0].churned_mrr)
      // Logo churn rate: canceled-in-range / (currently active + canceled-in-range) —
      // an approximation of "active at the start of the period" without needing a
      // point-in-time historical snapshot, same simplicity as the BOF report's
      // refund-rate math elsewhere in this file.
      const churnBase = activeCount + canceledCount
      // Net Revenue Retention: what happened to the STARTING cohort's revenue
      // over the range — expansion/contraction/churn only, new-customer MRR
      // deliberately excluded (NRR measures retention of who was already there,
      // not new growth). Simple standard approximation, not cohort-exact: a
      // customer who both signed up AND churned within the same range still
      // counts its churned_mrr against the starting base here, same "simple
      // method, clearly disclosed" tradeoff as this app's forecast/predictive-LTV.
      const nrr = startingMrr > 0 ? ((startingMrr + expansionMrr + contractionMrr + churnedMrr) / startingMrr) * 100 : null

      return reply.send({
        from,
        to,
        currentMrr,
        arr: currentMrr * 12,
        activeCount,
        newMrr: parseFloat(rangeStatsRow.rows[0].new_mrr),
        expansionMrr,
        contractionMrr,
        churnedMrr,
        nrr,
        trialsStarted,
        trialsConverted,
        trialConversionRate: trialsStarted > 0 ? (trialsConverted / trialsStarted) * 100 : null,
        canceledCount,
        churnRate: churnBase > 0 ? (canceledCount / churnBase) * 100 : null,
        series,
      })
    }
  )

  app.get<{ Params: { id: string }; Querystring: FunnelQuery }>(
    '/clients/:id/reports/funnel',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)
      const breakdown =
        req.query.breakdown === 'source'
          ? 'source'
          : req.query.breakdown === 'keyword'
            ? 'keyword'
            : req.query.breakdown === 'creative'
              ? 'creative'
              : 'campaign'

      const marginConfigRow = await db.query<MarginConfig>(
        `SELECT cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE id = $1`,
        [clientId]
      )
      const marginConfig = marginConfigRow.rows[0] ?? null

      const [spendRows, leadRows, revenueRows] =
        breakdown === 'source'
          ? await Promise.all([
              getSpendBySource(clientId, from, to),
              getLeadsBySource(clientId, from, to),
              getRevenueBySource(clientId, from, to),
            ])
          : breakdown === 'keyword'
            ? await Promise.all([
                Promise.resolve({ rows: [] as SpendRow[] }),
                getLeadsByKeyword(clientId, from, to),
                getRevenueByKeyword(clientId, from, to),
              ])
            : breakdown === 'creative'
              ? await Promise.all([
                  getSpendByCreative(clientId, from, to),
                  getLeadsByCreative(clientId, from, to),
                  getRevenueByCreative(clientId, from, to),
                ])
              : await Promise.all([
                  getSpendByCampaign(clientId, from, to),
                  getLeadsByCampaign(clientId, from, to),
                  getRevenueByCampaign(clientId, from, to),
                ])

      const normalize =
        breakdown === 'source'
          ? normalizeSource
          : breakdown === 'keyword'
            ? normalizeKeyword
            : breakdown === 'creative'
              ? normalizeCreative
              : normalizeCampaignName

      // Campaign and creative names are frequently reused across ad platforms (e.g.
      // "Summer Sale" on both Facebook and Google) — keying on the name alone made
      // those platforms silently overwrite each other's cost/leads/revenue in one
      // blended row. For these two breakdowns the key also folds in the platform
      // (ad_costs.platform on the spend side, utm_source on the lead/revenue side,
      // both run through normalizeSource so "facebook_ads" and "facebook" compare
      // equal) so same-named campaigns/creatives on different platforms land in
      // separate rows. Source breakdown already keys on platform alone (the name IS
      // the platform), and keyword breakdown never carries ad_costs/platform data,
      // so neither needs this.
      const keyIncludesPlatform = breakdown === 'campaign' || breakdown === 'creative'
      const buildKey = (name: string | null, platformValue: string | null): string => {
        const base = normalize(name)
        if (!keyIncludesPlatform) return base
        return `${base}::${platformValue ? normalizeSource(platformValue) : ''}`
      }

      interface Row {
        name: string
        platform: string | null
        // Only ever set for the creative breakdown, from the matching ad_costs row —
        // the campaign a specific ad belongs to, so the dashboard can link straight to
        // that ad's detail page. A creative row with no spend backing it (unmatched,
        // leads/revenue only) has no campaign to point at, stays null.
        campaignName: string | null
        cost: number
        impressions: number
        clicks: number
        leads: number
        sales: number
        revenue: number
        // The ad platform's own reported purchases / value (null = platform
        // doesn't report it, e.g. custom costs or non-Meta platforms today).
        platformPurchases: number | null
        platformRevenue: number | null
      }

      const rows = new Map<string, Row>()
      // Lookup-only index from an ad platform's raw numeric campaign_id/ad_id to the
      // same Row objects as `rows` above — never iterated directly (only `rows` is,
      // at the end), just a second way to find a row. Exists because a client's ad
      // URLs can carry Meta's dynamic {{campaign.id}}/{{ad.id}} token instead of
      // {{campaign.name}}/{{ad.name}} in utm_campaign/utm_content - when that
      // happens, matching by name alone always misses (a session's utm_campaign is
      // a raw id like "120245194137140253", ad_costs.campaign_name is real text),
      // and the purchase lands in its own unmatched row labeled with that raw id
      // instead of merging into the real campaign/creative. ad_costs already has
      // the id from the Marketing API sync either way, so this needs no change to
      // how the client tags their ads.
      const idIndex = new Map<string, Row>()
      const findRow = (key: string): Row | undefined => rows.get(key) ?? idIndex.get(key)

      const getOrCreate = (key: string, fallbackName: string): Row => {
        let row = rows.get(key)
        if (!row) {
          row = {
            name: fallbackName,
            platform: null,
            campaignName: null,
            cost: 0,
            impressions: 0,
            clicks: 0,
            leads: 0,
            sales: 0,
            revenue: 0,
            platformPurchases: null,
            platformRevenue: null,
          }
          rows.set(key, row)
        }
        return row
      }

      for (const r of spendRows.rows) {
        const name =
          breakdown === 'source'
            ? (r as { platform: string }).platform
            : breakdown === 'creative'
              ? (r as unknown as { ad_name: string | null }).ad_name
              : (r as SpendRow).campaign_name
        const idValue =
          breakdown === 'campaign'
            ? (r as SpendRow).campaign_id
            : breakdown === 'creative'
              ? (r as unknown as { ad_id: string | null }).ad_id
              : null
        const platform = breakdown === 'source' ? (r as { platform: string }).platform : (r as SpendRow).platform
        const key = buildKey(name, platform)
        const row = getOrCreate(key, name ?? (breakdown === 'creative' ? '(unnamed creative)' : '(unnamed campaign)'))
        row.platform = platform
        if (breakdown === 'creative') row.campaignName = (r as unknown as { campaign_name: string | null }).campaign_name
        row.cost = parseFloat(r.cost)
        row.impressions = parseInt((r as { impressions: string }).impressions ?? '0', 10)
        row.clicks = parseInt((r as { clicks: string }).clicks ?? '0', 10)
        const pr = r as { platform_purchases?: string | null; platform_value?: string | null }
        // Assigned like cost above (same row-per-key rule), so the two always line up.
        row.platformPurchases = pr.platform_purchases != null ? parseInt(pr.platform_purchases, 10) : null
        row.platformRevenue = pr.platform_value != null ? parseFloat(pr.platform_value) : null
        if (idValue) {
          const idKey = buildKey(idValue, platform)
          if (idKey !== key) idIndex.set(idKey, row)
        }
      }

      const fieldFor = (r: unknown): string | null =>
        breakdown === 'source'
          ? (r as { utm_source: string | null }).utm_source
          : breakdown === 'keyword'
            ? (r as { utm_term: string | null }).utm_term
            : breakdown === 'creative'
              ? (r as { utm_content: string | null }).utm_content
              : (r as { utm_campaign: string | null }).utm_campaign
      const fallbackFor = () =>
        breakdown === 'source'
          ? '(no utm_source)'
          : breakdown === 'keyword'
            ? '(no utm_term)'
            : breakdown === 'creative'
              ? '(no utm_content)'
              : '(no utm_campaign)'

      // Only campaign/creative rows carry a separate utm_source column (added
      // alongside utm_campaign/utm_content specifically so this key can be built) —
      // source breakdown's own utm_source IS fieldFor(r) already, and keyword rows
      // never had one to begin with.
      const sourceFieldFor = (r: unknown): string | null =>
        keyIncludesPlatform ? (r as { utm_source: string | null }).utm_source : null

      for (const r of leadRows.rows) {
        const name = fieldFor(r)
        const source = sourceFieldFor(r)
        const key = buildKey(name, source)
        const row = findRow(key) ?? getOrCreate(key, name ?? fallbackFor())
        // Rows with no matching ad_costs (never hit the spend loop above) would
        // otherwise show no platform badge at all, even though the raw utm_source
        // tells us what platform the lead actually came from.
        if (row.platform === null && source) row.platform = source
        row.leads = parseInt(r.leads, 10)
      }

      for (const r of revenueRows.rows) {
        const name = fieldFor(r)
        const source = sourceFieldFor(r)
        const key = buildKey(name, source)
        const row = findRow(key) ?? getOrCreate(key, name ?? fallbackFor())
        if (row.platform === null && source) row.platform = source
        row.revenue = parseFloat(r.revenue)
        row.sales = parseInt(r.sales, 10)
      }

      // ad-object-fallback (docs/ISSUE_LOG.md "Proposed enhancements"): an unmatched
      // creative row with no ad_costs backing shows its raw utm_content as `name` —
      // for a client using Meta's dynamic {{ad.id}} URL token, that raw value IS the
      // ad's real id. Try recovering the real name/campaign for those specifically
      // (skips anything not shaped like a Facebook ad id, and anything Meta itself
      // reports as truly deleted) so the table shows a real ad name instead of a
      // bare numeric id, same fix as the campaign-detail drill-down page.
      if (breakdown === 'creative') {
        const unmatched = Array.from(rows.values()).filter((r) => r.cost === 0 && /^\d{10,20}$/.test(r.name))
        for (const row of unmatched) {
          await resolveAdObjectFallback(clientId, row.name)
        }
        if (unmatched.length > 0) {
          const { rows: recovered } = await db.query<{ ad_id: string; ad_name: string | null; campaign_name: string | null }>(
            `SELECT ad_id, ad_name, campaign_name FROM ad_costs
             WHERE client_id = $1 AND ad_id = ANY($2::text[]) AND ad_name IS NOT NULL`,
            [clientId, unmatched.map((r) => r.name)]
          )
          const byAdId = new Map(recovered.map((r) => [r.ad_id, r]))
          for (const row of unmatched) {
            const found = byAdId.get(row.name)
            if (found?.ad_name) {
              row.name = found.ad_name
              row.campaignName = found.campaign_name
            }
          }
        }
      }

      // 2026-08-06: same underlying problem as the creative fallback above, one
      // level up — a client using Meta's dynamic {{campaign.id}} URL token (instead
      // of {{campaign.name}}) tags purchases with a raw numeric campaign_id as their
      // utm_campaign. The idIndex lookup above already merges that into the real
      // campaign's row WHEN a spend row for that campaign_id exists in the current
      // date range — this only fires for the leftover case: a purchase whose
      // click predates the selected window (or the campaign spent on a different
      // day than it converted), so no idIndex entry was ever built and the
      // purchase lands in its own $0-spend row labeled with the bare id. Unlike the
      // creative fallback, no live API call is needed - ad_costs already carries
      // campaign_id -> campaign_name from every past sync, unscoped by date. If a
      // row for the real name already exists (spend present, just not merged),
      // fold this row's revenue/sales/leads into it instead of just renaming in
      // place, so the table doesn't show the same campaign twice.
      if (breakdown === 'campaign') {
        const unmatched = Array.from(rows.entries()).filter(([, r]) => r.cost === 0 && /^\d{10,20}$/.test(r.name))
        if (unmatched.length > 0) {
          const { rows: recovered } = await db.query<{ campaign_id: string; campaign_name: string }>(
            `SELECT DISTINCT ON (campaign_id) campaign_id, campaign_name FROM ad_costs
             WHERE client_id = $1 AND campaign_id = ANY($2::text[]) AND campaign_name IS NOT NULL`,
            [clientId, unmatched.map(([, r]) => r.name)]
          )
          const nameByCampaignId = new Map(recovered.map((r) => [r.campaign_id, r.campaign_name]))
          for (const [key, row] of unmatched) {
            const realName = nameByCampaignId.get(row.name)
            if (!realName) continue
            const targetKey = buildKey(realName, row.platform)
            const target = targetKey !== key ? rows.get(targetKey) : undefined
            if (target) {
              target.revenue += row.revenue
              target.sales += row.sales
              target.leads += row.leads
              rows.delete(key)
            } else {
              row.name = realName
            }
          }
        }
      }

      // "matched" means real ad-platform spend backs this row — the anchor dimension
      // here is spend, so a row assembled only from leads/revenue with no cost is the
      // UTM-tagging-mismatch signal worth flagging rather than hiding. CTR/CPC surface
      // here for every breakdown (not creative-only) since ad_costs already carries
      // impressions/clicks for campaign/source too — just never exposed before.
      const rowsOut = Array.from(rows.values())
        .map((r) => ({
          ...r,
          cpl: r.leads > 0 ? r.cost / r.leads : null,
          costPerPurchase: r.sales > 0 ? r.cost / r.sales : null,
          aov: r.sales > 0 ? r.revenue / r.sales : null,
          profit: r.revenue - r.cost,
          roas: r.cost > 0 ? r.revenue / r.cost : null,
          platformRoas: r.cost > 0 && r.platformRevenue != null ? r.platformRevenue / r.cost : null,
          ctr: r.impressions > 0 ? (r.clicks / r.impressions) * 100 : null,
          cpc: r.clicks > 0 ? r.cost / r.clicks : null,
          matched: r.cost > 0,
          trueProfit: computeTrueProfit(marginConfig, r.revenue, r.cost, r.sales).trueProfit,
        }))
        .sort((a, b) => b.revenue - a.revenue)

      return reply.send({ from, to, breakdown, campaigns: rowsOut })
    }
  )

  app.get<{ Querystring: AgencyOverviewQuery }>('/reports/agency-overview', async (req, reply) => {
    const { from, to } = defaultRange(req.query.from, req.query.to)
    const { prevFrom, prevTo } = previousPeriod(from, to)

    const { rows } = await db.query<{
      id: string
      name: string
      cost: string
      revenue: string
      prev_revenue: string
      sales: string
      cogs_percent: string | null
      payment_fee_percent: string | null
      fulfillment_cost_flat: string | null
    }>(
      `SELECT
         c.id,
         c.name,
         c.cogs_percent,
         c.payment_fee_percent,
         c.fulfillment_cost_flat,
         COALESCE(spend.total, 0) AS cost,
         COALESCE(rev.total, 0) AS revenue,
         COALESCE(rev.sales, 0) AS sales,
         COALESCE(prev_rev.total, 0) AS prev_revenue
       FROM clients c
       LEFT JOIN (
         SELECT client_id, SUM(spend) AS total FROM ad_costs
         WHERE date BETWEEN $1 AND $2 GROUP BY client_id
       ) spend ON spend.client_id = c.id
       -- Total revenue from every non-refunded purchase, attributed or not — same
       -- "trust the store's real revenue over Meta/Google's own attribution" basis
       -- getOverviewSummary uses for a single client's headline Revenue tile.
       -- Gating this on attributions.attributed_revenue (as before) silently
       -- dropped organic/direct/unmatched sales, understating revenue below what
       -- the store actually recognizes - worse than an ad platform's own
       -- under-tracking, not a fix for it.
       LEFT JOIN (
         SELECT client_id, SUM(${revenueSql()}) AS total, COUNT(*) AS sales
         FROM purchases
         WHERE purchased_at::date BETWEEN $1 AND $2 AND NOT refunded
         GROUP BY client_id
       ) rev ON rev.client_id = c.id
       LEFT JOIN (
         SELECT client_id, SUM(${revenueSql()}) AS total
         FROM purchases
         WHERE purchased_at::date BETWEEN $3 AND $4 AND NOT refunded
         GROUP BY client_id
       ) prev_rev ON prev_rev.client_id = c.id
       LEFT JOIN user_client_order uco ON uco.user_id = $5 AND uco.client_id = c.id
       WHERE ${accessibleClientsWhere('$5')}
       ORDER BY uco.position NULLS LAST, c.name`,
      [from, to, prevFrom, prevTo, req.userId]
    )

    const clients = rows.map((r) => {
      const cost = parseFloat(r.cost)
      const revenue = parseFloat(r.revenue)
      const prevRevenue = parseFloat(r.prev_revenue)
      const sales = parseInt(r.sales, 10)
      const profit = revenue - cost
      const { trueProfit, trueRoi } = computeTrueProfit(r, revenue, cost, sales)
      return {
        id: r.id,
        name: r.name,
        cost,
        revenue,
        profit,
        roas: cost > 0 ? revenue / cost : null,
        roi: cost > 0 ? (profit / cost) * 100 : null,
        trueProfit,
        trueRoi,
        revenueChangePct: prevRevenue > 0 ? ((revenue - prevRevenue) / prevRevenue) * 100 : null,
      }
    })

    const totals = clients.reduce(
      (acc, c) => ({
        cost: acc.cost + c.cost,
        revenue: acc.revenue + c.revenue,
        profit: acc.profit + c.profit,
        trueProfit: acc.trueProfit + c.trueProfit,
      }),
      { cost: 0, revenue: 0, profit: 0, trueProfit: 0 }
    )

    // Revenue since GCG (2026-12-10): all-time, not the date picker. Each
    // client counts only from their GCG start date, so sales from before they
    // signed never inflate the number. Stays on gross (Shopify gross_sales, or
    // Kado's total_price revenue as the fallback) whatever METRICS_REVENUE_BASIS
    // says (2026-12-14, decided with Jayden). Internal brands (the user's own
    // company, clients.internal_brand) are never GCG revenue (fix/costs-2).
    const { rows: sinceRows } = await db.query<{ id: string; name: string; gcg_start_date: string | null; revenue: string; orders: string }>(
      `SELECT c.id, c.name, to_char(c.gcg_start_date, 'YYYY-MM-DD') AS gcg_start_date,
              COALESCE(SUM(p.revenue), 0) AS revenue, COUNT(p.id) AS orders
       FROM clients c
       LEFT JOIN purchases p ON p.client_id = c.id AND NOT p.refunded
         AND c.gcg_start_date IS NOT NULL AND p.purchased_at::date >= c.gcg_start_date
       WHERE ${accessibleClientsWhere('$1')} AND NOT c.internal_brand
       GROUP BY c.id, c.name, c.gcg_start_date
       ORDER BY c.name`,
      [req.userId]
    )
    // Shopify's own gross sales first (covers orders from before the store was
    // connected to Kado); Kado's recorded orders only for stores without the
    // Kado Shopify app, or when Shopify can't be reached.
    const sinceClients = await Promise.all(
      sinceRows.map(async (r) => {
        const base = { id: r.id, name: r.name, startDate: r.gcg_start_date }
        if (!r.gcg_start_date) return { ...base, revenue: null, orders: null, source: null as 'shopify' | 'kado' | null }
        try {
          const shop = await getShopifyGrossSalesSince(r.id, r.gcg_start_date)
          if (shop) return { ...base, revenue: shop.grossSales, orders: shop.orders ?? parseInt(r.orders, 10), source: 'shopify' as const }
        } catch (err) {
          req.log.warn({ err, clientId: r.id }, 'Shopify gross sales unavailable; using Kado orders')
        }
        return { ...base, revenue: parseFloat(r.revenue), orders: parseInt(r.orders, 10), source: 'kado' as const }
      })
    )
    // Ad spend over the same windows, for the total ROAS. Meta's own account
    // spend first (Kado's ad_costs start when the account was connected, which
    // for older clients is after their GCG start); Kado's Meta rows as the
    // fallback, plus any other platform from Kado.
    const startedIds = sinceRows.filter((r) => r.gcg_start_date).map((r) => r.id)
    const { rows: spendRows } = startedIds.length
      ? await db.query<{ client_id: string; meta: string; other: string; token: string | null; account: string | null }>(
          `SELECT c.id AS client_id,
                  COALESCE(SUM(a.spend) FILTER (WHERE a.platform = 'facebook_ads'), 0) AS meta,
                  COALESCE(SUM(a.spend) FILTER (WHERE a.platform <> 'facebook_ads'), 0) AS other,
                  MAX(i.config->>'access_token') AS token, MAX(i.config->>'ad_account_id') AS account
           FROM clients c
           LEFT JOIN ad_costs a ON a.client_id = c.id AND a.date >= c.gcg_start_date
           LEFT JOIN client_integrations i ON i.client_id = c.id AND i.platform = 'facebook_ads'
           WHERE c.id = ANY($1::uuid[])
           GROUP BY c.id`,
          [startedIds]
        )
      : { rows: [] }
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())
    const spends = await Promise.all(
      spendRows.map(async (r) => {
        const start = sinceRows.find((x) => x.id === r.client_id)?.gcg_start_date
        if (!start || start > today) return 0
        let meta = parseFloat(r.meta)
        if (r.token && r.account) {
          try {
            meta = await metaSpendSince(r.client_id, r.token, r.account, start, today)
          } catch (err) {
            req.log.warn({ err, clientId: r.client_id }, 'Meta spend unavailable; using Kado ad costs')
          }
        }
        return meta + parseFloat(r.other)
      })
    )
    const sinceSpend = spends.reduce((n, x) => n + x, 0)
    const sinceRevenue = sinceClients.reduce((n, c) => n + (c.revenue ?? 0), 0)

    const sinceGcg = {
      revenue: sinceRevenue,
      spend: sinceSpend,
      roas: sinceSpend > 0 ? sinceRevenue / sinceSpend : null,
      orders: sinceClients.reduce((n, c) => n + (c.orders ?? 0), 0),
      clientsCounted: sinceClients.filter((c) => c.startDate).length,
      clientsMissingStartDate: sinceClients.filter((c) => !c.startDate).map((c) => ({ id: c.id, name: c.name })),
      clients: sinceClients.filter((c) => c.startDate),
      sources: { shopify: sinceClients.filter((c) => c.source === 'shopify').length, kado: sinceClients.filter((c) => c.source === 'kado').length },
    }

    return reply.send({ from, to, clients, totals, sinceGcg })
  })

  app.get<{ Params: { id: string }; Querystring: CallsQuery }>(
    '/clients/:id/reports/calls',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)

      const [totalsRow, campaignRows, dispositionRows] = await Promise.all([
        db.query<{ total: string; qualified: string; avg_duration: string | null; avg_score: string | null }>(
          `SELECT COUNT(*) AS total,
                  COUNT(*) FILTER (WHERE qualified) AS qualified,
                  AVG(duration_seconds) AS avg_duration,
                  AVG(qualification_score) AS avg_score
           FROM calls WHERE client_id = $1 AND started_at::date BETWEEN $2 AND $3`,
          [clientId, from, to]
        ),
        db.query<{ utm_campaign: string | null; calls: string }>(
          `SELECT s.utm_campaign, COUNT(*) AS calls
           FROM calls c
           JOIN sessions s ON s.id = c.session_id
           WHERE c.client_id = $1 AND c.started_at::date BETWEEN $2 AND $3
           GROUP BY s.utm_campaign
           ORDER BY COUNT(*) DESC`,
          [clientId, from, to]
        ),
        // Step 23 — disposition breakdown. NULL disposition (calls never manually
        // tagged) surfaces as '(untagged)' rather than being silently dropped.
        db.query<{ disposition: string | null; calls: string }>(
          `SELECT disposition, COUNT(*) AS calls
           FROM calls WHERE client_id = $1 AND started_at::date BETWEEN $2 AND $3
           GROUP BY disposition
           ORDER BY COUNT(*) DESC`,
          [clientId, from, to]
        ),
      ])

      const totalCalls = parseInt(totalsRow.rows[0].total, 10)
      const qualifiedCalls = parseInt(totalsRow.rows[0].qualified, 10)

      return reply.send({
        from,
        to,
        totalCalls,
        qualifiedCalls,
        qualifiedRate: totalCalls > 0 ? (qualifiedCalls / totalCalls) * 100 : null,
        avgDurationSeconds:
          totalsRow.rows[0].avg_duration !== null ? parseFloat(totalsRow.rows[0].avg_duration) : null,
        avgQualificationScore:
          totalsRow.rows[0].avg_score !== null ? parseFloat(totalsRow.rows[0].avg_score) : null,
        byCampaign: campaignRows.rows.map((r) => ({
          campaign_name: r.utm_campaign ?? '(untracked)',
          calls: parseInt(r.calls, 10),
        })),
        byDisposition: dispositionRows.rows.map((r) => ({
          disposition: r.disposition ?? '(untagged)',
          calls: parseInt(r.calls, 10),
        })),
      })
    }
  )

  // Ad Breakdown tab (2026-08-04) — Meta-attributed purchase counts by age,
  // gender, or placement, at campaign or ad grain. Deliberately not folded
  // into the funnel/campaigns breakdown route above: this reads from
  // ad_breakdowns (Facebook-only, purchases-only), a completely separate table
  // from ad_costs/purchases/attributions, with no spend/revenue/ROAS to show —
  // Meta's own pixel-attributed count, not this app's session-based
  // attribution (Facebook's click URL carries no age/placement info, so there
  // is no way to tie Kado's own revenue to either dimension).
  app.get<{ Params: { id: string }; Querystring: AdBreakdownQuery }>(
    '/clients/:id/reports/ad-breakdown',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)
      const level = req.query.level === 'ad' ? 'ad' : 'campaign'
      const type =
        req.query.type === 'gender' ? 'gender' : req.query.type === 'placement' ? 'placement' : 'age'

      const groupCol = level === 'ad' ? 'ad_id' : 'campaign_id'
      const nameCol = level === 'ad' ? 'ad_name' : 'campaign_name'

      const { rows } = await db.query<{
        group_id: string | null
        name: string | null
        breakdown_value: string
        purchases: string
      }>(
        `SELECT ${groupCol} AS group_id, ${nameCol} AS name, breakdown_value, SUM(purchases) AS purchases
         FROM ad_breakdowns
         WHERE client_id = $1 AND date BETWEEN $2 AND $3 AND breakdown_type = $4
         GROUP BY ${groupCol}, ${nameCol}, breakdown_value
         ORDER BY ${nameCol}, breakdown_value`,
        [clientId, from, to, type]
      )

      return reply.send({
        from,
        to,
        level,
        type,
        rows: rows.map((r) => ({
          id: r.group_id,
          name: r.name ?? `(unnamed ${level})`,
          breakdownValue: r.breakdown_value,
          purchases: parseInt(r.purchases, 10),
        })),
      })
    }
  )

  // Full Report page (2026-08-06) — order-level list, the one piece that page
  // needed that no existing report exposes: every other report in this file is
  // pre-aggregated, nothing returns individual purchases scoped to a date
  // range. First-touch campaign/source via the same LATERAL-join pattern
  // aovBySource (BOF route, above) already uses — one session per purchase,
  // not every attribution row, so a linear-model purchase with several
  // attributed touches still shows as one order here, not fragmented into
  // several. LEFT JOINs (not INNER) so an order with no matched identity/
  // session still shows up with null campaign/source rather than silently
  // disappearing — same "surface mismatches, don't hide them" convention as
  // `matched` elsewhere in this file. Capped at 500, most-recent-first — a
  // deep-dive page, not a paginated order manager.
  app.get<{ Params: { id: string }; Querystring: OrdersQuery }>(
    '/clients/:id/reports/orders',
    async (req, reply) => {
      const clientId = req.params.id
      const { from, to } = defaultRange(req.query.from, req.query.to)
      const ORDER_LIMIT = 500

      const [ordersResult, totalResult] = await Promise.all([
        db.query<{
          id: string
          order_id: string | null
          purchased_at: string
          email: string
          revenue: string
          refunded: boolean
          product: string | null
          utm_campaign: string | null
          utm_source: string | null
        }>(
          `SELECT p.id, p.order_id, p.purchased_at, p.email, p.revenue, p.refunded, p.product,
                  COALESCE(ac.campaign_name, src.utm_campaign) AS utm_campaign, src.utm_source
           FROM purchases p
           LEFT JOIN identities i ON i.client_id = p.client_id AND i.email = p.email
           LEFT JOIN LATERAL (
             SELECT utm_source, utm_campaign FROM sessions
             WHERE visitor_id = i.visitor_id AND started_at <= p.purchased_at
             ORDER BY started_at ASC
             LIMIT 1
           ) src ON true
           -- Same dynamic-{{campaign.id}}-token problem as the funnel/LTV routes
           -- above: resolves a numeric campaign_id-shaped utm_campaign to the
           -- real campaign name via ad_costs, gated so it never runs for an
           -- already-readable name.
           LEFT JOIN LATERAL (
             SELECT campaign_name FROM ad_costs
             WHERE ad_costs.client_id = p.client_id AND ad_costs.campaign_id = src.utm_campaign
               AND ad_costs.campaign_name IS NOT NULL
             LIMIT 1
           ) ac ON src.utm_campaign ~ '^\\d{10,20}$'
           WHERE p.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3
           ORDER BY p.purchased_at DESC
           LIMIT ${ORDER_LIMIT}`,
          [clientId, from, to]
        ),
        db.query<{ total: string }>(
          `SELECT COUNT(*) AS total FROM purchases WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3`,
          [clientId, from, to]
        ),
      ])

      const total = parseInt(totalResult.rows[0].total, 10)

      return reply.send({
        from,
        to,
        total,
        truncated: total > ORDER_LIMIT,
        orders: ordersResult.rows.map((r) => ({
          id: r.id,
          orderId: r.order_id,
          purchasedAt: r.purchased_at,
          email: r.email,
          revenue: parseFloat(r.revenue),
          refunded: r.refunded,
          product: r.product,
          campaign: r.utm_campaign,
          source: r.utm_source,
          matched: r.utm_source !== null || r.utm_campaign !== null,
        })),
      })
    }
  )
}
