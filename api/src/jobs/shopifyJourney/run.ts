import { db } from '../../db'
import { creditTouches, META_CHANNEL_CAMPAIGN, type TouchSession } from '../../lib/attribution'
import { parseAdParamsFromLandingSite } from '../../lib/session'
import { resolveVisitor } from '../../lib/visitorResolution'
import { forgetShopifyToken, shopifyAuth } from '../shopifyAnalytics/run'

// 2026-12-08: Shopify records each order's first and last visit (UTMs,
// landing page) itself, independent of Kado's pixel. For orders Kado couldn't
// credit to an ad (no tracked ad visit: other device, blocked pixel, cookie
// lost), use that journey instead. Needs the read_orders scope on the store's
// Kado app; without it this does nothing.
// 2026-12-11: also orders credited to Meta with no specific ad (a Facebook
// click id but no ad id in the link): if Shopify's visit history names the
// ad, the order moves to that ad. Otherwise the existing credit stays.

// An ad touch that points at one specific ad (Meta ad ids are long numbers).
const AD_ID_RE = '^[0-9]{10,}$'

const API_VERSION = '2025-10'
const LOOKBACK_DAYS = 90
const BATCH = 50

interface Visit {
  occurredAt: string
  source: string | null
  landingPage: string | null
  referrerUrl: string | null
  utmParameters: { campaign: string | null; content: string | null; medium: string | null; source: string | null; term: string | null } | null
}
interface Journey {
  ready: boolean
  daysToConversion: number | null
  firstVisit: Visit | null
  lastVisit: Visit | null
}

export interface JourneyResult {
  status: 'ok' | 'not_connected' | 'no_permission'
  checked: number
  credited: number
}

function touchFromVisit(v: Visit) {
  const fromUrl = parseAdParamsFromLandingSite(v.landingPage)
  const u = v.utmParameters
  const t = {
    utm_source: u?.source || fromUrl?.utm_source || null,
    utm_medium: u?.medium || fromUrl?.utm_medium || null,
    utm_campaign: u?.campaign || fromUrl?.utm_campaign || null,
    utm_content: u?.content || fromUrl?.utm_content || null,
    utm_term: u?.term || fromUrl?.utm_term || null,
    fbclid: fromUrl?.fbclid ?? null,
    gclid: fromUrl?.gclid ?? null,
    ttclid: fromUrl?.ttclid ?? null,
    msclkid: fromUrl?.msclkid ?? null,
    landing_page: v.landingPage,
    referrer: v.referrerUrl,
    started_at: v.occurredAt,
  }
  const isAd = Boolean(t.utm_source || t.utm_campaign || t.fbclid || t.gclid || t.ttclid || t.msclkid)
  return { ...t, isAd }
}

export async function syncShopifyJourneysFor(clientId: string): Promise<JourneyResult> {
  const auth = await shopifyAuth(clientId)
  if (!auth) return { status: 'not_connected', checked: 0, credited: 0 }

  // Orders with no ad credit yet (none at all, or only non-ad visits).
  const { rows: pending } = await db.query<{
    id: string
    order_id: string
    email: string
    revenue: string
    purchased_at: string
    has_attr: boolean
    has_ad_credit: boolean
  }>(
    `SELECT p.id, p.order_id, p.email, p.revenue, p.purchased_at,
            EXISTS (SELECT 1 FROM attributions a WHERE a.purchase_id = p.id) AS has_attr,
            EXISTS (
              SELECT 1 FROM attributions a JOIN sessions s ON s.id = a.session_id
              WHERE a.purchase_id = p.id AND s.utm_campaign IS DISTINCT FROM '${META_CHANNEL_CAMPAIGN}'
                AND (s.utm_source IS NOT NULL OR s.utm_campaign IS NOT NULL
                  OR s.fbclid IS NOT NULL OR s.gclid IS NOT NULL OR s.ttclid IS NOT NULL OR s.msclkid IS NOT NULL)
            ) AS has_ad_credit
     FROM purchases p
     WHERE p.client_id = $1 AND p.shopify_journey_checked_at IS NULL AND NOT p.refunded
       AND p.order_id ~ '^[0-9]+$' AND p.purchased_at > NOW() - make_interval(days => $2)
       -- Skip only orders already credited to one specific ad.
       AND NOT EXISTS (
         SELECT 1 FROM attributions a JOIN sessions s ON s.id = a.session_id
         WHERE a.purchase_id = p.id AND s.utm_content ~ '${AD_ID_RE}'
       )
     ORDER BY p.purchased_at DESC LIMIT 500`,
    [clientId, LOOKBACK_DAYS]
  )

  let checked = 0
  let credited = 0
  for (let i = 0; i < pending.length; i += BATCH) {
    const batch = pending.slice(i, i + BATCH)
    const res = await fetch(`https://${auth.domain}/admin/api/${API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': auth.token },
      body: JSON.stringify({
        query: `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Order { id customerJourneySummary { ready daysToConversion
          firstVisit { occurredAt source landingPage referrerUrl utmParameters { campaign content medium source term } }
          lastVisit { occurredAt source landingPage referrerUrl utmParameters { campaign content medium source term } } } } } }`,
        variables: { ids: batch.map((p) => `gid://shopify/Order/${p.order_id}`) },
      }),
    })
    if (!res.ok) throw new Error(`Shopify ${auth.domain} responded ${res.status}`)
    const body = (await res.json()) as {
      data?: { nodes: ({ id: string; customerJourneySummary: Journey | null } | null)[] }
      errors?: { message: string; extensions?: { code?: string } }[]
    }
    if (body.errors?.some((e) => e.extensions?.code === 'ACCESS_DENIED')) {
      // A scope added in Shopify only shows up in a new token: get one next run.
      forgetShopifyToken(auth.domain)
      return { status: 'no_permission', checked, credited }
    }
    if (body.errors?.length && !body.data) throw new Error(`Shopify ${auth.domain}: ${body.errors[0].message}`)

    const byOrder = new Map((body.data?.nodes ?? []).filter(Boolean).map((n) => [n!.id.split('/').pop()!, n!.customerJourneySummary]))
    for (const p of batch) {
      const journey = byOrder.get(p.order_id)
      const ageHours = (Date.now() - new Date(p.purchased_at).getTime()) / 3600000
      // Shopify fills the journey in shortly after the order; try again later.
      if (journey && !journey.ready && ageHours < 24) continue

      checked++
      const touches = [journey?.firstVisit, journey?.lastVisit]
        .filter((v): v is Visit => Boolean(v))
        .filter((v, idx, all) => idx === 0 || v.occurredAt !== all[0].occurredAt)
        .map(touchFromVisit)
      const adTouches = touches.filter((t) => t.isAd)
      let creditedToAd = false
      // Already credited to an ad (just not a specific one): only switch if
      // Shopify's history names the exact ad.
      const upgrade = !p.has_ad_credit || adTouches.some((t) => t.utm_content !== null && new RegExp(AD_ID_RE).test(t.utm_content))

      if (adTouches.length > 0 && upgrade) {
        const visitorId = await resolveVisitor({
          clientId,
          anonymousId: `shopify-journey:${p.order_id}`,
          ip: null,
          userAgent: null,
        })
        const sessions: TouchSession[] = []
        for (const t of touches) {
          const { rows } = await db.query<TouchSession>(
            `INSERT INTO sessions
               (client_id, visitor_id, fbclid, gclid, ttclid, msclkid, utm_source, utm_medium, utm_campaign, utm_content, utm_term, landing_page, referrer, started_at, from_order)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, true)
             RETURNING id, utm_campaign, utm_content, utm_source, fbclid, gclid, msclkid, started_at`,
            [clientId, visitorId, t.fbclid, t.gclid, t.ttclid, t.msclkid, t.utm_source, t.utm_medium, t.utm_campaign, t.utm_content, t.utm_term, t.landing_page, t.referrer, t.started_at]
          )
          sessions.push(rows[0])
        }
        // Replace any non-ad credit (e.g. a direct visit) with the journey.
        await db.query(`DELETE FROM attributions WHERE purchase_id = $1`, [p.id])
        await creditTouches(clientId, p.id, p.email, parseFloat(p.revenue), new Date(p.purchased_at), sessions, {
          ltvAlreadyCounted: p.has_attr,
        })
        // The client's model decides which visit gets the credit (last click can
        // land on a later direct/Google visit); only count it if an ad got credit.
        const { rows: adCredit } = await db.query<{ n: number }>(
          `SELECT COUNT(*)::int AS n FROM attributions a JOIN sessions s ON s.id = a.session_id
           WHERE a.purchase_id = $1 AND (s.utm_source IS NOT NULL OR s.utm_campaign IS NOT NULL
             OR s.fbclid IS NOT NULL OR s.gclid IS NOT NULL OR s.ttclid IS NOT NULL OR s.msclkid IS NOT NULL)`,
          [p.id]
        )
        creditedToAd = adCredit[0].n > 0
        if (creditedToAd) credited++
      }
      await db.query(
        `UPDATE purchases SET shopify_journey = $2, shopify_journey_checked_at = NOW(), journey_credited = $3 WHERE id = $1`,
        [p.id, journey ? JSON.stringify(journey) : null, creditedToAd]
      )
    }
  }
  return { status: 'ok', checked, credited }
}

// Orders placed through the Facebook & Instagram sales channel (Shopify app
// 2329312, Meta's in-app checkout) never touch the website, so no visit can
// explain them unless Shopify recorded one. Any such order with no ad credit
// is credited to Meta as a channel (utm_source facebook, campaign
// META_CHANNEL_CAMPAIGN, no ad). If Shopify's visit history later shows the
// real ad, the journey sync above replaces this.
const META_CHANNEL_SOURCE_NAME = '2329312'

export async function creditMetaChannelOrders(clientId: string): Promise<number> {
  const { rows } = await db.query<{ id: string; order_id: string | null; email: string; revenue: string; purchased_at: string; has_attr: boolean }>(
    `SELECT p.id, p.order_id, p.email, p.revenue, p.purchased_at,
            EXISTS (SELECT 1 FROM attributions a WHERE a.purchase_id = p.id) AS has_attr
     FROM purchases p
     WHERE p.client_id = $1 AND p.source_name = $2 AND NOT p.refunded
       AND NOT EXISTS (
         SELECT 1 FROM attributions a JOIN sessions s ON s.id = a.session_id
         WHERE a.purchase_id = p.id AND (s.utm_source IS NOT NULL OR s.utm_campaign IS NOT NULL
           OR s.fbclid IS NOT NULL OR s.gclid IS NOT NULL OR s.ttclid IS NOT NULL OR s.msclkid IS NOT NULL)
       )`,
    [clientId, META_CHANNEL_SOURCE_NAME]
  )
  for (const p of rows) {
    const visitorId = await resolveVisitor({
      clientId,
      anonymousId: `shopify-channel:${p.order_id ?? p.id}`,
      ip: null,
      userAgent: null,
    })
    const { rows: s } = await db.query<TouchSession>(
      `INSERT INTO sessions (client_id, visitor_id, utm_source, utm_medium, utm_campaign, started_at, from_order)
       VALUES ($1, $2, 'facebook', 'meta_checkout', $3, $4, true)
       RETURNING id, utm_campaign, utm_content, utm_source, fbclid, gclid, msclkid, started_at`,
      [clientId, visitorId, META_CHANNEL_CAMPAIGN, p.purchased_at]
    )
    await db.query(`DELETE FROM attributions WHERE purchase_id = $1`, [p.id])
    await creditTouches(clientId, p.id, p.email, parseFloat(p.revenue), new Date(p.purchased_at), s, {
      ltvAlreadyCounted: p.has_attr,
    })
  }
  return rows.length
}

export async function runShopifyJourneySync(): Promise<void> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT client_id FROM client_integrations WHERE platform = 'shopify' AND (config ? 'admin_api_token' OR config ? 'app_client_secret')`
  )
  const failures: string[] = []
  for (const r of rows) {
    let status = 'error'
    let detail: string | null = null
    try {
      const res = await syncShopifyJourneysFor(r.client_id)
      const meta = await creditMetaChannelOrders(r.client_id)
      status = res.status
      detail = `${res.checked} checked, ${res.credited} credited, ${meta} Facebook & Instagram checkout orders credited to Meta`
    } catch (err) {
      detail = (err as Error).message
      failures.push(detail)
    }
    await db.query(
      `INSERT INTO shopify_sync_status (client_id, kind, status, detail) VALUES ($1, 'journey', $2, $3)
       ON CONFLICT (client_id, kind) DO UPDATE SET status = EXCLUDED.status, detail = EXCLUDED.detail, updated_at = NOW()`,
      [r.client_id, status, detail]
    )
  }
  if (failures.length) throw new Error(failures.join(' | '))
}
