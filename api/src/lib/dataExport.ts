import AdmZip from 'adm-zip'
import { revenueSql } from './metrics/storeRevenue'
import { createHash } from 'crypto'
import { db } from '../db'
import { getWindowPerformance, EntityPerf, revenueOf, salesOf, roasOf, cpaOf } from './recommendations/performance'
import { getClientTarget } from './recommendations/targets'
import { computeTrueProfit, MarginConfig } from './margin'
import { getPaceReport, paceSummaryLines, PaceMode } from './pace'

// Data Export (2026-12-04) — replaces Gojo (AI chat/insights, removed so the
// app needs no Anthropic API credits). Everything Kado knows about one client
// for one date range, as a zip of CSVs plus a README explaining every file and
// column, built to be uploaded into a Claude project for that client so
// questions get asked there instead.
//
// Privacy: no customer emails or phone numbers anywhere. Repeat customers are
// linkable through customer_id, a one-way hash scoped to this client.

type Cell = string | number | boolean | null | undefined | Date

function csvCell(v: Cell): string {
  if (v === null || v === undefined) return ''
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'number') return Number.isFinite(v) ? String(Math.round(v * 10000) / 10000) : ''
  const s = String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function toCsv(headers: string[], rows: Cell[][]): string {
  return [headers.join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n') + '\n'
}

const n = (v: string | number | null | undefined): number => (v === null || v === undefined ? 0 : typeof v === 'number' ? v : parseFloat(v) || 0)
const r2 = (v: number | null): number | null => (v === null ? null : Math.round(v * 100) / 100)

// Domain + path only: query strings carry tracking tokens (Klaviyo's _kx
// identifies a subscriber, ad-click ids, etc.) that are both noise for
// analysis and quasi-identifying.
function stripUrl(u: string | null | undefined): string | null {
  if (!u) return null
  try {
    const url = new URL(u)
    return `${url.host}${url.pathname}`
  } catch {
    return u.split(/[?#]/)[0]
  }
}

function customerId(clientId: string, key: string | null): string | null {
  if (!key) return null
  return createHash('sha256').update(`${clientId}:${key.trim().toLowerCase()}`).digest('hex').slice(0, 12)
}

function entityRows(entities: Iterable<EntityPerf>, level: 'campaign' | 'adset' | 'ad', margin: MarginConfig | null): Cell[][] {
  return [...entities]
    .sort((a, b) => b.spend - a.spend)
    .map((e) => {
      const rev = revenueOf(e)
      const sales = salesOf(e)
      const base: Cell[] = [e.platform, e.campaignId, e.campaignName]
      if (level !== 'campaign') base.push(e.adsetId, e.adsetName)
      if (level === 'ad') base.push(e.adId, e.adName)
      return [
        ...base,
        r2(e.spend),
        e.impressions,
        e.clicks,
        e.impressions > 0 ? r2((e.clicks / e.impressions) * 100) : null,
        e.clicks > 0 ? r2(e.spend / e.clicks) : null,
        e.impressions > 0 ? r2((e.spend / e.impressions) * 1000) : null,
        e.avgFrequency !== null ? r2(e.avgFrequency) : null,
        r2(e.tracedRevenue),
        r2(e.tracedSales),
        e.blendedRevenue !== null ? r2(e.blendedRevenue) : null,
        e.blendedSales !== null ? r2(e.blendedSales) : null,
        r2(roasOf(e)),
        r2(cpaOf(e)),
        r2(computeTrueProfit(margin, rev, e.spend, Math.round(sales)).trueProfit),
      ]
    })
}

const METRIC_HEADERS = [
  'spend', 'impressions', 'clicks', 'ctr_pct', 'cpc', 'cpm', 'avg_frequency',
  'traced_revenue', 'traced_sales', 'blended_revenue', 'blended_sales', 'blended_roas', 'blended_cpa', 'blended_profit',
]

export async function buildClientExport(
  clientId: string,
  from: string,
  to: string,
  paceMode: PaceMode = 'days'
): Promise<{ filename: string; buffer: Buffer }> {
  const { rows: clientRows } = await db.query<{
    name: string
    niche: string
    currency: string | null
    attribution_model: string
    cogs_percent: string | null
    payment_fee_percent: string | null
    fulfillment_cost_flat: string | null
  }>(
    `SELECT name, niche, currency, attribution_model, cogs_percent, payment_fee_percent, fulfillment_cost_flat
     FROM clients WHERE id = $1`,
    [clientId]
  )
  const client = clientRows[0]
  if (!client) throw new Error('Client not found')
  const margin: MarginConfig = client

  const [perf, target, pace, daily, adDaily, orders, traffic, products, breakdowns, email, customCosts, pauseRecs, budgetRecs, fatigue] = await Promise.all([
    getWindowPerformance(clientId, from, to),
    getClientTarget(clientId),
    getPaceReport(clientId, from, to, paceMode),
    db.query(
      `WITH days AS (SELECT generate_series($2::date, $3::date, '1 day')::date AS date),
       spend AS (SELECT date, SUM(spend) s, SUM(impressions) i, SUM(clicks) c FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3 GROUP BY date),
       store AS (SELECT purchased_at::date d, SUM(${revenueSql()}) FILTER (WHERE NOT COALESCE(refunded,false)) rev,
                        COUNT(*) FILTER (WHERE NOT COALESCE(refunded,false)) o, COUNT(*) FILTER (WHERE refunded) ref
                 FROM purchases WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3 GROUP BY 1),
       traced AS (SELECT p.purchased_at::date d, SUM(a.attributed_revenue) rev, SUM(a.credit_fraction) s
                  FROM attributions a JOIN purchases p ON p.id = a.purchase_id
                  WHERE a.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3 AND NOT COALESCE(p.refunded,false) GROUP BY 1),
       leads AS (SELECT created_at::date d, COUNT(*) n FROM leads WHERE client_id = $1 AND created_at::date BETWEEN $2 AND $3 GROUP BY 1),
       sess AS (SELECT started_at::date d, COUNT(*) n, COUNT(DISTINCT visitor_id) v FROM sessions WHERE client_id = $1 AND started_at::date BETWEEN $2 AND $3 AND NOT COALESCE(is_suspected_bot, false) GROUP BY 1)
       SELECT days.date::text AS date, COALESCE(spend.s,0) spend, COALESCE(spend.i,0) impressions, COALESCE(spend.c,0) clicks,
              COALESCE(store.rev,0) store_revenue, COALESCE(store.o,0) store_orders, COALESCE(store.ref,0) refunded_orders,
              COALESCE(traced.rev,0) traced_revenue, COALESCE(traced.s,0) traced_sales,
              COALESCE(leads.n,0) leads, COALESCE(sess.n,0) sessions, COALESCE(sess.v,0) visitors
       FROM days LEFT JOIN spend ON spend.date = days.date LEFT JOIN store ON store.d = days.date
       LEFT JOIN traced ON traced.d = days.date LEFT JOIN leads ON leads.d = days.date LEFT JOIN sess ON sess.d = days.date
       ORDER BY days.date`,
      [clientId, from, to]
    ),
    db.query(
      `SELECT date::text AS date, platform, campaign_id, campaign_name, adset_id, adset_name, ad_id, ad_name,
              spend, impressions, clicks, frequency, video_plays, video_p25_watched, video_p50_watched, video_p75_watched, video_p100_watched
       FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3
       ORDER BY date, platform, campaign_name, adset_name, ad_name`,
      [clientId, from, to]
    ),
    db.query(
      `WITH firsts AS (
         SELECT COALESCE(NULLIF(email, ''), phone) AS ckey, MIN(purchased_at) AS first_at
         FROM purchases WHERE client_id = $1 AND NOT COALESCE(refunded, false) GROUP BY 1
       ),
       top_touch AS (
         SELECT DISTINCT ON (a.purchase_id) a.purchase_id, a.credit_fraction, s.utm_source, s.utm_medium, s.utm_campaign,
                s.utm_term, s.utm_content, s.landing_page, s.started_at
         FROM attributions a JOIN sessions s ON s.id = a.session_id
         WHERE a.client_id = $1
         ORDER BY a.purchase_id, a.credit_fraction DESC, s.started_at
       ),
       touches AS (SELECT purchase_id, COUNT(*) n FROM attributions WHERE client_id = $1 GROUP BY 1)
       SELECT p.purchased_at, p.order_id, p.revenue, p.product, p.processor, COALESCE(p.refunded, false) AS refunded,
              p.source_name, p.referring_site, COALESCE(NULLIF(p.email, ''), p.phone) AS ckey,
              (f.first_at = p.purchased_at) AS first_order,
              t.utm_source, t.utm_medium, t.utm_campaign, t.utm_term, t.utm_content, t.landing_page, t.started_at AS touch_at,
              COALESCE(tc.n, 0) AS credited_touches
       FROM purchases p
       LEFT JOIN firsts f ON f.ckey = COALESCE(NULLIF(p.email, ''), p.phone)
       LEFT JOIN top_touch t ON t.purchase_id = p.id
       LEFT JOIN touches tc ON tc.purchase_id = p.id
       WHERE p.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3
       ORDER BY p.purchased_at`,
      [clientId, from, to]
    ),
    db.query(
      `SELECT started_at::date::text AS date, COALESCE(utm_source, '(direct/none)') AS utm_source, utm_medium, utm_campaign,
              COUNT(*) AS sessions, COUNT(DISTINCT visitor_id) AS visitors
       FROM sessions WHERE client_id = $1 AND started_at::date BETWEEN $2 AND $3
       GROUP BY 1, 2, 3, 4 ORDER BY 1, sessions DESC`,
      [clientId, from, to]
    ),
    db.query(
      `SELECT COALESCE(product, '(unknown)') AS product, COUNT(*) FILTER (WHERE NOT COALESCE(refunded,false)) AS orders,
              COALESCE(SUM(${revenueSql()}) FILTER (WHERE NOT COALESCE(refunded,false)), 0) AS revenue,
              COUNT(*) FILTER (WHERE refunded) AS refunded_orders
       FROM purchases WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3
       GROUP BY 1 ORDER BY revenue DESC`,
      [clientId, from, to]
    ),
    db.query(
      `SELECT platform, campaign_name, ad_name, breakdown_type, breakdown_value, SUM(purchases) AS platform_reported_purchases
       FROM ad_breakdowns WHERE client_id = $1 AND date BETWEEN $2 AND $3
       GROUP BY 1, 2, 3, 4, 5 ORDER BY breakdown_type, platform_reported_purchases DESC`,
      [clientId, from, to]
    ),
    db.query(
      `SELECT date::text AS date, channel, campaign_id, campaign_name, SUM(recipients) AS recipients, SUM(opens) AS opens,
              SUM(clicks) AS clicks, SUM(revenue) AS revenue, SUM(orders) AS orders
       FROM email_campaign_stats WHERE client_id = $1 AND basis = 'daily' AND date BETWEEN $2 AND $3
       GROUP BY date, channel, campaign_id, campaign_name ORDER BY date, channel`,
      [clientId, from, to]
    ),
    db.query(
      `SELECT date::text AS date, platform_label, spend, notes FROM custom_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3 ORDER BY date`,
      [clientId, from, to]
    ),
    db.query(
      `SELECT pc.created_at, pc.status, pc.platform, pc.campaign_name, pc.adset_name, pc.ad_name, pc.reason, pc.confidence,
              pc.spend, pc.roas, pc.target_roas, o.verdict, o.pre_profit, o.post_profit
       FROM pause_candidates pc LEFT JOIN recommendation_outcomes o ON o.rec_type = 'pause' AND o.rec_id = pc.id
       WHERE pc.client_id = $1 AND (pc.created_at::date BETWEEN $2 AND $3 OR pc.status = 'pending')
       ORDER BY pc.created_at`,
      [clientId, from, to]
    ),
    db.query(
      `SELECT b.created_at, b.status, b.platform, b.kind, b.level, COALESCE(b.to_campaign_name, b.from_campaign_name) AS name,
              COALESCE(b.to_parent_name, b.from_parent_name) AS parent, b.reasoning, b.confidence, b.current_daily_budget,
              b.suggested_daily_budget, o.verdict, o.pre_profit, o.post_profit
       FROM budget_reallocation_suggestions b LEFT JOIN recommendation_outcomes o ON o.rec_type = 'budget' AND o.rec_id = b.id
       WHERE b.client_id = $1 AND (b.created_at::date BETWEEN $2 AND $3 OR b.status = 'pending')
       ORDER BY b.created_at`,
      [clientId, from, to]
    ),
    db.query(
      `SELECT created_at, status, platform, campaign_name, ad_name, primary_metric, decline_pct, days_live, confidence
       FROM creative_fatigue_signals WHERE client_id = $1 AND (created_at::date BETWEEN $2 AND $3 OR status = 'active')
       ORDER BY created_at`,
      [clientId, from, to]
    ),
  ])

  // Creative details per ad (latest non-null values in range).
  const { rows: creativeRows } = await db.query<{
    platform: string
    ad_id: string
    creative_type: string | null
    creative_headline: string | null
    creative_primary_text: string | null
    creative_landing_page_url: string | null
  }>(
    `SELECT platform, ad_id, MAX(creative_type) creative_type, MAX(creative_headline) creative_headline,
            MAX(creative_primary_text) creative_primary_text, MAX(creative_landing_page_url) creative_landing_page_url
     FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3 AND ad_id IS NOT NULL GROUP BY platform, ad_id`,
    [clientId, from, to]
  )
  const creativeByAd = new Map(creativeRows.map((c) => [`${c.platform}::${c.ad_id}`, c]))

  // Totals.
  const totalSpend = daily.rows.reduce((s, d) => s + n(d.spend), 0)
  const totalRevenue = perf.storeRevenue
  const totalOrders = perf.storeOrders
  const otherCosts = customCosts.rows.reduce((s, c) => s + n(c.spend), 0)
  const profit = computeTrueProfit(margin, totalRevenue, totalSpend, totalOrders).trueProfit
  const newCustomerOrders = orders.rows.filter((o) => !o.refunded && o.first_order).length

  const zip = new AdmZip()
  const add = (name: string, content: string) => zip.addFile(name, Buffer.from(content, 'utf8'))

  add(
    'daily.csv',
    toCsv(
      ['date', 'ad_spend', 'impressions', 'clicks', 'store_revenue', 'store_orders', 'refunded_orders', 'traced_revenue', 'traced_sales', 'blended_roas', 'leads', 'sessions', 'visitors'],
      daily.rows.map((d) => [
        d.date, r2(n(d.spend)), n(d.impressions), n(d.clicks), r2(n(d.store_revenue)), n(d.store_orders), n(d.refunded_orders),
        r2(n(d.traced_revenue)), r2(n(d.traced_sales)), n(d.spend) > 0 ? r2(n(d.store_revenue) / n(d.spend)) : null,
        n(d.leads), n(d.sessions), n(d.visitors),
      ])
    )
  )
  add('campaigns.csv', toCsv(['platform', 'campaign_id', 'campaign_name', ...METRIC_HEADERS], entityRows(perf.campaigns.values(), 'campaign', margin)))
  add('adsets.csv', toCsv(['platform', 'campaign_id', 'campaign_name', 'adset_id', 'adset_name', ...METRIC_HEADERS], entityRows(perf.adsets.values(), 'adset', margin)))
  const adEntities = [...perf.ads.values()].sort((a, b) => b.spend - a.spend)
  add(
    'ads.csv',
    toCsv(
      ['platform', 'campaign_id', 'campaign_name', 'adset_id', 'adset_name', 'ad_id', 'ad_name', ...METRIC_HEADERS, 'creative_type', 'headline', 'primary_text', 'landing_page'],
      entityRows(adEntities, 'ad', margin).map((row, i) => {
        const e = adEntities[i]
        const c = e.adId ? creativeByAd.get(`${e.platform}::${e.adId}`) : undefined
        return [...row, c?.creative_type, c?.creative_headline, c?.creative_primary_text, stripUrl(c?.creative_landing_page_url)]
      })
    )
  )
  add(
    'ad_daily.csv',
    toCsv(
      ['date', 'platform', 'campaign_id', 'campaign_name', 'adset_id', 'adset_name', 'ad_id', 'ad_name', 'spend', 'impressions', 'clicks', 'frequency', 'video_plays', 'video_p25', 'video_p50', 'video_p75', 'video_p100'],
      adDaily.rows.map((r) => [
        r.date, r.platform, r.campaign_id, r.campaign_name, r.adset_id, r.adset_name, r.ad_id, r.ad_name, r2(n(r.spend)), n(r.impressions), n(r.clicks),
        r.frequency === null ? null : n(r.frequency), r.video_plays, r.video_p25_watched, r.video_p50_watched, r.video_p75_watched, r.video_p100_watched,
      ])
    )
  )
  add(
    'orders.csv',
    toCsv(
      ['purchased_at', 'order_id', 'revenue', 'refunded', 'product', 'processor', 'store_source', 'referring_site', 'customer_id', 'first_order_for_customer',
        'attributed_source', 'attributed_medium', 'attributed_campaign', 'attributed_adset', 'attributed_ad', 'attributed_landing_page', 'attributed_click_at',
        'days_click_to_purchase', 'credited_touches'],
      orders.rows.map((o) => [
        o.purchased_at, o.order_id, r2(n(o.revenue)), o.refunded, o.product, o.processor, o.source_name, stripUrl(o.referring_site), customerId(clientId, o.ckey), o.first_order,
        o.utm_source, o.utm_medium, o.utm_campaign, o.utm_term, o.utm_content, stripUrl(o.landing_page), o.touch_at,
        o.touch_at ? r2((new Date(o.purchased_at).getTime() - new Date(o.touch_at).getTime()) / 86400000) : null,
        n(o.credited_touches),
      ])
    )
  )
  add('products.csv', toCsv(['product', 'orders', 'revenue', 'refunded_orders'], products.rows.map((p) => [p.product, n(p.orders), r2(n(p.revenue)), n(p.refunded_orders)])))
  add('traffic.csv', toCsv(['date', 'utm_source', 'utm_medium', 'utm_campaign', 'sessions', 'visitors'], traffic.rows.map((t) => [t.date, t.utm_source, t.utm_medium, t.utm_campaign, n(t.sessions), n(t.visitors)])))
  if (breakdowns.rows.length > 0) {
    add('meta_breakdowns.csv', toCsv(['platform', 'campaign_name', 'ad_name', 'breakdown_type', 'breakdown_value', 'platform_reported_purchases'], breakdowns.rows.map((b) => [b.platform, b.campaign_name, b.ad_name, b.breakdown_type, b.breakdown_value, n(b.platform_reported_purchases)])))
  }
  if (email.rows.length > 0) {
    add('email_sms.csv', toCsv(['date', 'channel', 'campaign_id', 'campaign_name', 'recipients', 'opens', 'clicks', 'revenue', 'orders'], email.rows.map((e) => [e.date, e.channel, e.campaign_id, e.campaign_name, n(e.recipients), n(e.opens), n(e.clicks), r2(n(e.revenue)), n(e.orders)])))
  }
  if (customCosts.rows.length > 0) {
    add('other_costs.csv', toCsv(['date', 'label', 'spend', 'notes'], customCosts.rows.map((c) => [c.date, c.platform_label, r2(n(c.spend)), c.notes])))
  }
  const recRows: Cell[][] = [
    ...pauseRecs.rows.map((p) => ['pause', p.created_at, p.status, p.platform, p.campaign_name, p.adset_name, p.ad_name, p.reason, p.confidence, null, null, p.verdict, p.pre_profit === null ? null : n(p.pre_profit), p.post_profit === null ? null : n(p.post_profit)] as Cell[]),
    ...budgetRecs.rows.map((b) => [`budget_${b.kind}`, b.created_at, b.status, b.platform, b.level === 'adset' ? b.parent : b.name, b.level === 'adset' ? b.name : null, null, b.reasoning, b.confidence, b.current_daily_budget === null ? null : n(b.current_daily_budget), b.suggested_daily_budget === null ? null : n(b.suggested_daily_budget), b.verdict, b.pre_profit === null ? null : n(b.pre_profit), b.post_profit === null ? null : n(b.post_profit)] as Cell[]),
    ...fatigue.rows.map((f) => ['creative_fatigue', f.created_at, f.status, f.platform, f.campaign_name, null, f.ad_name, `${f.primary_metric ?? 'ctr'} down ${n(f.decline_pct).toFixed(0)}%`, f.confidence, null, null, null, null, null] as Cell[]),
  ]
  add('recommendations.csv', toCsv(['type', 'created_at', 'status', 'platform', 'campaign', 'adset', 'ad', 'reason', 'confidence', 'current_daily_budget', 'suggested_daily_budget', 'outcome', 'profit_7d_before', 'profit_7d_after'], recRows))

  const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

  // Trend & pace: this range next to earlier periods of the same length (or
  // calendar months), same engine as the Overview revenue trend card.
  const perDay = (v: number | undefined) => (v === undefined ? null : r2(v))
  add(
    'periods.csv',
    toCsv(
      ['period_from', 'period_to', 'days', 'complete_days', 'in_progress', 'revenue', 'profit', 'orders', 'new_customers', 'returning_customers', 'total_spend', 'blended_roas',
        'revenue_per_day', 'profit_per_day', 'orders_per_day', 'new_customers_per_day', 'returning_customers_per_day', 'spend_per_day',
        'projected_revenue', 'projected_profit', 'projected_orders', 'projected_new_customers', 'projected_spend', 'projected_blended_roas', 'revenue_goal'],
      pace.periods.map((p) => [
        p.from, p.to, p.days, p.completeDays, p.partial, r2(p.totals.revenue), r2(p.totals.profit), p.totals.orders, p.totals.newCustomers, p.totals.returningCustomers, r2(p.totals.spend),
        p.blendedRoas !== null ? r2(p.blendedRoas) : null,
        perDay(p.perDay?.revenue), perDay(p.perDay?.profit), perDay(p.perDay?.orders), perDay(p.perDay?.newCustomers), perDay(p.perDay?.returningCustomers), perDay(p.perDay?.spend),
        p.projected ? r2(p.projected.revenue) : null, p.projected ? r2(p.projected.profit) : null, p.projected ? r2(p.projected.orders) : null,
        p.projected ? r2(p.projected.newCustomers) : null, p.projected ? r2(p.projected.spend) : null,
        p.projectedBlendedRoas !== null ? r2(p.projectedBlendedRoas) : null, p.revenueGoal !== null ? r2(p.revenueGoal) : null,
      ])
    )
  )
  const paceSection = paceSummaryLines(pace, money).map((l) => `- ${l}`).join('\n')
  const marginLine =
    client.cogs_percent || client.payment_fee_percent || client.fulfillment_cost_flat
      ? `COGS ${client.cogs_percent ?? 0}% of revenue, payment fees ${client.payment_fee_percent ?? 0}%, fulfillment $${client.fulfillment_cost_flat ?? 0}/order`
      : 'not set (profit = revenue - ad spend only)'
  const readme = `# ${client.name}: Kado data export

Date range: **${from} to ${to}** (inclusive). Generated ${new Date().toISOString()}.
Niche: ${client.niche}. Currency: ${client.currency ?? 'USD'}. Timezone: America/New_York (every Kado date is a New York day). Attribution model: ${client.attribution_model}.

## Headline numbers for this range

| Metric | Value |
|---|---|
| Ad spend | ${money(totalSpend)} |
| Store revenue (non-refunded) | ${money(totalRevenue)} |
| Store orders (non-refunded) | ${totalOrders} |
| Orders from first-time customers | ${newCustomerOrders} |
| Blended ROAS (store revenue / ad spend) | ${totalSpend > 0 ? (totalRevenue / totalSpend).toFixed(2) + 'x' : 'n/a'} |
| AOV | ${totalOrders > 0 ? money(totalRevenue / totalOrders) : 'n/a'} |
| Click-traced revenue / sales | ${money(perf.paidRevenue)} / ${perf.paidSales.toFixed(1)} |
| Blend factor (store revenue / traced revenue) | ${perf.revenueFactor !== null ? perf.revenueFactor.toFixed(2) : 'n/a'} |
| Profit after margins and ad spend | ${money(profit)} |
| Other (non-ad) costs logged | ${money(otherCosts)} |

Margins: ${marginLine}.
Recommendation target (what Kado judges ads against): ${target.label}.${target.breakEvenRoas !== null ? ` Break-even ROAS: ${target.breakEvenRoas.toFixed(2)}x.` : ''}${target.baselineMonthlyRevenue !== null ? ` Revenue baseline: ${money(target.baselineMonthlyRevenue)}/month; current pace ${target.revenuePace30d !== null ? money(target.revenuePace30d) : 'n/a'}/month (both as of today, not this range).` : ''}

## Trend and pace

This range compared with the ${pace.periods.length - 1} ${pace.mode === 'months' ? 'months' : 'periods of the same length'} before it (full table in periods.csv). Changes compare values **per complete day**, so a period that is still in progress, or a shorter month, isn't counted as a drop. "On pace for" = per-day average so far x the period's full length.

${paceSection}

## Key definitions

- **Traced** revenue/sales: orders Kado matched to an ad click through UTM parameters (platform + campaign + ad set + ad). Undercounts real results, since not every buyer's click can be tracked.
- **Blended** revenue/sales: total store revenue spread across campaigns/ad sets/ads by each one's share of traced sales, using one store-wide factor (the blend factor above). Blended rows add back up to real store totals. This is the main number Kado uses.
- **Blended ROAS** = blended revenue / spend. **Blended CPA** = spend / blended sales.
- **Blended profit** = blended revenue - spend - COGS - payment fees - fulfillment (using the margins above).
- Sales are counted as attribution credit, so a multi-touch sale can show as fractions across several ads.
- Refunded orders are excluded from all revenue figures (they're listed in orders.csv with refunded=true).
- **customer_id** is an anonymous hash: same customer = same id. No emails or phone numbers are included.

## Files

- **daily.csv**: one row per day: spend, impressions, clicks, store revenue/orders, refunds, traced revenue/sales, blended ROAS, leads, sessions, visitors.
- **campaigns.csv / adsets.csv / ads.csv**: totals for the range per campaign, ad set and ad (traced + blended). ads.csv also has creative type, headline, primary text and landing page where the platform provides them.
- **ad_daily.csv**: raw daily spend/impressions/clicks/frequency/video views per ad, for trends over time.
- **orders.csv**: every order in the range with product, refund status, whether it was the customer's first order ever, and the ad touch credited most (source, campaign, ad set in attributed_adset, ad in attributed_ad), plus days from that click to purchase.
- **products.csv**: orders and revenue per product (from the order's main product).
- **traffic.csv**: sessions and unique visitors per day by traffic source/medium/campaign.
${breakdowns.rows.length > 0 ? "- **meta_breakdowns.csv**: Meta's own reported purchases by age, gender and placement (Meta's numbers, not Kado's).\n" : ''}${email.rows.length > 0 ? '- **email_sms.csv**: Klaviyo email/SMS campaign stats per day.\n' : ''}${customCosts.rows.length > 0 ? '- **other_costs.csv**: non-ad costs logged in Kado.\n' : ''}- **periods.csv**: this range and the earlier periods before it: revenue, profit, orders, new and returning customers, total spend (ads + other costs), blended ROAS, per-day averages, and for a period in progress the projected (on pace) totals. revenue_goal appears only if a monthly revenue goal is set.
- **recommendations.csv**: Kado's pause, budget and creative-fatigue recommendations created in this range (plus any still open), with status and, for confirmed ones, profit 7 days before vs after.

## Notes for analysis

- ROAS names: **MER** = all store revenue / all ad spend (custom costs not included). **Kado ROAS** = revenue Kado traced to an ad (last paid click within 7 days) / its spend. **Meta ROAS** = Meta's own purchase value (7-day click, 1-day view) / spend. Account totals in this export are MER.
- A **new customer** is an order that was that customer's first ever non-refunded order (matched by email/phone, never exported).

- Platform-reported numbers (e.g. Meta's own purchase counts) usually exceed Kado's traced numbers; store totals in daily.csv are the ground truth.
- Recent days can still gain traced sales as delayed purchases attribute back to earlier clicks.
`
  add('README.md', readme)

  const safe = client.name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase()
  return { filename: `kado-${safe}-${from}_to_${to}.zip`, buffer: zip.toBuffer() }
}
