import { db } from '../db'
import { addDays, etDayRangeUtc, etToday } from './metrics/etDate'

// Decision attribution (2026-12-14, migration 126). The one answer to "which
// ad sold this order?" that pause, scale and winner decisions read
// (lib/metrics/adStats). Dashboard attribution models are separate and
// untouched.
//
// Rule: the LAST PAID click within 7 days before the purchase. Paid = a click
// id (fbclid, gclid, msclkid, ttclid) or a paid utm_medium. A direct or
// organic visit after the paid click never steals the credit; a paid click
// older than 7 days gets none.
//
// The click is tied to an ad in this order: ad id (utm_content={{ad.id}}),
// ad name inside its campaign, ad set (utm_term), campaign (utm_campaign, id
// or name), else 'unmatched_paid' (counted for the account, not any ad).

export const DECISION_WINDOW_DAYS = 7
export const RECOMPUTE_DAYS = 10

// What the data actually holds (read-only audit 2026-12-14): Meta templates
// send utm_medium=cpc (BlackB4U, IKO, NBB) or paid (DW Appeal).
export const PAID_MEDIUMS = new Set(['paid', 'cpc', 'ppc', 'paid_social', 'paidsocial', 'paid-social', 'cpm', 'social_paid'])

export interface ClickSession {
  id: string
  visitor_id?: string | null
  utm_source: string | null
  utm_medium: string | null
  utm_campaign: string | null
  utm_term: string | null
  utm_content: string | null
  fbclid: string | null
  gclid: string | null
  msclkid: string | null
  ttclid: string | null
  started_at: Date | string
}

export function isPaidClick(s: ClickSession): boolean {
  if (s.fbclid || s.gclid || s.msclkid || s.ttclid) return true
  return PAID_MEDIUMS.has((s.utm_medium ?? '').trim().toLowerCase())
}

const META_SOURCES = /^(facebook|fb|ig|instagram|meta|an|msg|messenger|threads)$/
export function clickPlatform(s: ClickSession): string {
  const src = (s.utm_source ?? '').trim().toLowerCase().replace(/_ads$/, '').replace(/\.com$/, '')
  if (META_SOURCES.test(src)) return 'facebook_ads'
  if (src === 'google' || src === 'youtube') return 'google_ads'
  if (src === 'bing' || src === 'microsoft') return 'bing_ads'
  if (src === 'tiktok') return 'tiktok_ads'
  if (['snapchat', 'pinterest', 'linkedin', 'reddit'].includes(src)) return `${src}_ads`
  if (s.fbclid) return 'facebook_ads'
  if (s.gclid) return 'google_ads'
  if (s.msclkid) return 'bing_ads'
  if (s.ttclid) return 'tiktok_ads'
  return src || 'unknown'
}

/** The last paid click in the 7 days up to the purchase, or null. Ties go to the later row. */
export function pickDecisionClick(sessions: ClickSession[], purchaseTime: Date): ClickSession | null {
  const earliest = purchaseTime.getTime() - DECISION_WINDOW_DAYS * 86_400_000
  let best: ClickSession | null = null
  let bestT = -Infinity
  for (const s of sessions) {
    const t = new Date(s.started_at).getTime()
    if (Number.isNaN(t) || t > purchaseTime.getTime() || t < earliest || !isPaidClick(s)) continue
    if (t >= bestT) {
      best = s
      bestT = t
    }
  }
  return best
}

export interface AdIndexRow {
  platform: string
  campaign_id: string | null
  campaign_name: string | null
  adset_id: string | null
  adset_name: string | null
  ad_id: string | null
  ad_name: string | null
}

export interface DecisionMatch {
  platform: string
  matchLevel: 'ad_id' | 'ad_name' | 'adset' | 'campaign' | 'unmatched_paid'
  campaignId: string | null
  adsetId: string | null
  adId: string | null
}

const norm = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase()
const uniq = <T>(xs: T[]): T[] => [...new Set(xs)]

/** Tie a paid click to an ad, ad set or campaign this client has spent on. */
export function matchClick(click: ClickSession, ads: AdIndexRow[]): DecisionMatch {
  const platform = clickPlatform(click)
  const onPlatform = ads.filter((a) => a.platform === platform)
  const content = (click.utm_content ?? '').trim()
  const term = (click.utm_term ?? '').trim()
  const camp = (click.utm_campaign ?? '').trim()
  const none: DecisionMatch = { platform, matchLevel: 'unmatched_paid', campaignId: null, adsetId: null, adId: null }

  // 1. Ad id.
  if (content) {
    const hit = onPlatform.find((a) => a.ad_id === content)
    if (hit) return { platform, matchLevel: 'ad_id', campaignId: hit.campaign_id, adsetId: hit.adset_id, adId: hit.ad_id }
  }

  const inCampaign = camp ? onPlatform.filter((a) => a.campaign_id === camp || norm(a.campaign_name) === norm(camp)) : []
  const campaignIds = uniq(inCampaign.map((a) => a.campaign_id).filter((x): x is string => !!x))
  const adsetFilter = (a: AdIndexRow) => !term || a.adset_id === term || norm(a.adset_name) === norm(term)

  // 2. Ad name inside its campaign (narrowed by ad set when utm_term has it).
  if (content && inCampaign.length > 0) {
    let named = inCampaign.filter((a) => norm(a.ad_name) === norm(content))
    if (uniq(named.map((a) => a.ad_id)).length > 1) named = named.filter(adsetFilter)
    const ids = uniq(named.map((a) => a.ad_id))
    if (ids.length === 1 && ids[0]) {
      const a = named[0]
      return { platform, matchLevel: 'ad_name', campaignId: a.campaign_id, adsetId: a.adset_id, adId: a.ad_id }
    }
  }

  // 3. Ad set (id or name), inside the campaign when we know it.
  if (term) {
    const pool = inCampaign.length > 0 ? inCampaign : onPlatform
    const sets = uniq(pool.filter((a) => a.adset_id === term || norm(a.adset_name) === norm(term)).map((a) => a.adset_id))
    if (sets.length === 1 && sets[0]) {
      const a = pool.find((x) => x.adset_id === sets[0])!
      return { platform, matchLevel: 'adset', campaignId: a.campaign_id, adsetId: a.adset_id, adId: null }
    }
  }

  // 4. Campaign.
  if (campaignIds.length === 1) return { platform, matchLevel: 'campaign', campaignId: campaignIds[0], adsetId: null, adId: null }

  return none
}

// ---------------------------------------------------------------- DB

const SESSION_COLS = `s.id, s.visitor_id, s.utm_source, s.utm_medium, s.utm_campaign, s.utm_term, s.utm_content,
  s.fbclid, s.gclid, s.msclkid, s.ttclid, s.started_at`

/**
 * Every visit that could be this buyer's in the 7 days before the purchase:
 * the visitor(s) the email or phone identified as, plus any session the
 * dashboard attribution already linked (Shopify landing-site and journey
 * visits). Two visitors (phone and laptop) are both searched.
 */
async function candidateSessions(clientId: string, purchaseId: string, email: string, phone: string | null, at: Date): Promise<ClickSession[]> {
  const { rows } = await db.query<ClickSession>(
    `SELECT DISTINCT ${SESSION_COLS}
     FROM sessions s
     WHERE s.client_id = $1
       AND s.started_at <= $4::timestamptz AND s.started_at >= $4::timestamptz - INTERVAL '${DECISION_WINDOW_DAYS} days'
       AND (
         s.visitor_id IN (SELECT visitor_id FROM identities WHERE client_id = $1 AND (email = $2 OR ($3::text IS NOT NULL AND phone = $3)))
         OR s.id IN (SELECT session_id FROM attributions WHERE purchase_id = $5)
       )`,
    [clientId, email, phone, at, purchaseId]
  )
  return rows
}

async function adIndex(clientId: string): Promise<AdIndexRow[]> {
  const { rows } = await db.query<AdIndexRow>(
    `SELECT DISTINCT ON (platform, ad_id) platform, campaign_id, campaign_name, adset_id, adset_name, ad_id, ad_name
     FROM ad_costs WHERE client_id = $1 AND date >= CURRENT_DATE - 400
     ORDER BY platform, ad_id, date DESC`,
    [clientId]
  )
  return rows
}

export interface DecisionResult {
  purchaseId: string
  match: DecisionMatch | null
  clickSessionId: string | null
}

/** Compute (and unless dryRun, store) one purchase's decision attribution. */
export async function computeDecisionAttribution(
  clientId: string,
  purchaseId: string,
  opts: { dryRun?: boolean; ads?: AdIndexRow[] } = {}
): Promise<DecisionResult> {
  const { rows } = await db.query<{ email: string; phone: string | null; purchased_at: Date }>(
    `SELECT email, phone, purchased_at FROM purchases WHERE id = $1 AND client_id = $2`,
    [purchaseId, clientId]
  )
  const p = rows[0]
  if (!p) return { purchaseId, match: null, clickSessionId: null }
  const at = new Date(p.purchased_at)
  const click = pickDecisionClick(await candidateSessions(clientId, purchaseId, p.email, p.phone, at), at)
  const match = click ? matchClick(click, opts.ads ?? (await adIndex(clientId))) : null
  if (!opts.dryRun) {
    if (!click || !match) {
      await db.query(`DELETE FROM decision_attributions WHERE purchase_id = $1`, [purchaseId])
    } else {
      await db.query(
        `INSERT INTO decision_attributions (purchase_id, client_id, session_id, platform, match_level, campaign_id, adset_id, ad_id, click_at, purchased_at, computed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
         ON CONFLICT (purchase_id) DO UPDATE SET
           session_id = EXCLUDED.session_id, platform = EXCLUDED.platform, match_level = EXCLUDED.match_level,
           campaign_id = EXCLUDED.campaign_id, adset_id = EXCLUDED.adset_id, ad_id = EXCLUDED.ad_id,
           click_at = EXCLUDED.click_at, purchased_at = EXCLUDED.purchased_at, computed_at = NOW()`,
        [purchaseId, clientId, click.id, match.platform, match.matchLevel, match.campaignId, match.adsetId, match.adId, new Date(click.started_at), at]
      )
    }
  }
  return { purchaseId, match, clickSessionId: click?.id ?? null }
}

/** Never blocks a purchase: errors are logged. Called from recordPurchase and retroactive attribution. */
export async function recordDecisionAttribution(clientId: string, purchaseId: string): Promise<void> {
  try {
    await computeDecisionAttribution(clientId, purchaseId)
  } catch (err) {
    console.error(`[decision-attribution] purchase=${purchaseId} failed:`, err instanceof Error ? err.message : err)
  }
}

export interface RecomputeSummary {
  clients: number
  purchases: number
  byLevel: Record<string, number>
}

/**
 * Recompute every purchase from `days` ET days ago through now (late
 * identifies and journey imports change answers). The nightly job uses 10
 * days; the backfill script uses 180 with dryRun on by default.
 */
export async function recomputeDecisionAttribution(
  opts: { days?: number; dryRun?: boolean; clientId?: string; now?: Date } = {}
): Promise<RecomputeSummary> {
  const days = opts.days ?? RECOMPUTE_DAYS
  const from = addDays(etToday(opts.now), -(days - 1))
  const { start } = etDayRangeUtc(from, from)
  const { rows: clients } = await db.query<{ id: string }>(
    `SELECT DISTINCT client_id AS id FROM purchases WHERE purchased_at >= $1 AND ($2::uuid IS NULL OR client_id = $2)`,
    [start, opts.clientId ?? null]
  )
  const summary: RecomputeSummary = { clients: clients.length, purchases: 0, byLevel: {} }
  for (const c of clients) {
    const ads = await adIndex(c.id)
    const { rows: purchases } = await db.query<{ id: string }>(
      `SELECT id FROM purchases WHERE client_id = $1 AND purchased_at >= $2 ORDER BY purchased_at`,
      [c.id, start]
    )
    for (const p of purchases) {
      const r = await computeDecisionAttribution(c.id, p.id, { dryRun: opts.dryRun, ads })
      const key = r.match?.matchLevel ?? 'no_paid_click'
      summary.byLevel[key] = (summary.byLevel[key] ?? 0) + 1
      summary.purchases++
    }
  }
  return summary
}

export async function runDecisionAttributionRecompute(): Promise<RecomputeSummary> {
  const s = await recomputeDecisionAttribution({ days: RECOMPUTE_DAYS })
  console.log(`[decision-attribution] recomputed ${s.purchases} purchase(s) for ${s.clients} client(s)`, s.byLevel)
  return s
}
