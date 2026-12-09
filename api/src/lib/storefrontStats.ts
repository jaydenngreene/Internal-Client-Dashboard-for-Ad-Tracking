import { db } from '../db'
import { getShopifyVisitors } from '../jobs/shopifyAnalytics/run'

// 2026-12-08: unique people who visited, split new vs returning. The total
// comes from Shopify (bots excluded) when connected; Shopify doesn't report
// new vs returning, so the split uses Kado's share: a visitor whose first
// tracked visit ever falls inside the range is new.
export interface PeopleStats {
  source: 'shopify' | 'kado'
  people: number
  newPeople: number
  returningPeople: number
}

export async function getPeopleStats(clientId: string, from: string, to: string): Promise<PeopleStats> {
  const [kado, shopifyPeople] = await Promise.all([
    db.query<{ people: number; new_people: number }>(
      `WITH v AS (
         SELECT DISTINCT visitor_id FROM sessions
         WHERE client_id = $1 AND NOT COALESCE(is_suspected_bot, false) AND NOT from_order AND started_at::date BETWEEN $2 AND $3
       )
       SELECT COUNT(*)::int AS people,
              COUNT(*) FILTER (WHERE NOT EXISTS (
                SELECT 1 FROM sessions s WHERE s.client_id = $1 AND s.visitor_id = v.visitor_id AND s.started_at::date < $2
              ))::int AS new_people
       FROM v`,
      [clientId, from, to]
    ),
    getShopifyVisitors(clientId, from, to),
  ])
  const k = kado.rows[0]
  const newShare = k.people > 0 ? k.new_people / k.people : 0
  if (shopifyPeople !== null) {
    const newPeople = Math.round(shopifyPeople * newShare)
    return { source: 'shopify', people: shopifyPeople, newPeople, returningPeople: shopifyPeople - newPeople }
  }
  return { source: 'kado', people: k.people, newPeople: k.new_people, returningPeople: k.people - k.new_people }
}

// 2026-12-08: shared storefront numbers for the dashboard and Slack.
//
// Shopify counts an abandoned cart per SESSION, so someone who adds on Monday
// and buys on Wednesday is "abandoned" on Monday. Kado can see a share of
// those come-backs: of the cart sessions Kado tracked that didn't buy in the
// same visit (2 hours), how many bought within 7 days (same visitor, linked by
// the email on the order). That share is applied to Shopify's abandoned
// sessions. It's a floor: a comeback on another device isn't visible.
export interface LateBuy {
  carts: number
  sameVisit: number
  later: number
  never: number
  // later ÷ (later + never), 0-1; null when there are no tracked carts.
  share: number | null
}

export async function getLateBuyShare(clientId: string, from: string, to: string): Promise<LateBuy> {
  const { rows } = await db.query<{ carts: number; same_visit: number; later: number; never: number }>(
    `WITH carts AS (
       SELECT s.visitor_id, MIN(ce.created_at) AS added
       FROM cart_events ce JOIN sessions s ON s.id = ce.session_id
       WHERE ce.client_id = $1 AND ce.event_type = 'add_to_cart' AND NOT COALESCE(s.is_suspected_bot, false)
         AND ce.created_at::date BETWEEN $2 AND $3
       GROUP BY s.id, s.visitor_id
     ), linked AS (
       SELECT c.added,
              (SELECT MIN(p.purchased_at) FROM purchases p
                 JOIN identities i ON i.client_id = p.client_id AND i.email = p.email
               WHERE p.client_id = $1 AND i.visitor_id = c.visitor_id
                 AND p.purchased_at >= c.added AND p.purchased_at < c.added + INTERVAL '7 days') AS bought
       FROM carts c
     )
     SELECT COUNT(*)::int AS carts,
            COUNT(*) FILTER (WHERE bought < added + INTERVAL '2 hours')::int AS same_visit,
            COUNT(*) FILTER (WHERE bought >= added + INTERVAL '2 hours')::int AS later,
            COUNT(*) FILTER (WHERE bought IS NULL)::int AS never
     FROM linked`,
    [clientId, from, to]
  )
  const r = rows[0]
  const base = r.later + r.never
  return { carts: r.carts, sameVisit: r.same_visit, later: r.later, never: r.never, share: base > 0 ? r.later / base : null }
}

export interface StorefrontStats {
  source: 'shopify' | 'kado'
  sessions: number
  conversionRate: number | null
  addToCarts: number
  checkouts: number | null
  abandoned: number
  abandonRate: number | null
  // Abandonment before the "bought later" adjustment (Shopify only).
  rawAbandonRate: number | null
  boughtLaterPct: number | null
  people: PeopleStats
}

// Shopify's numbers when the whole window is synced, else Kado's own.
export async function getStorefrontStats(clientId: string, from: string, to: string): Promise<StorefrontStats> {
  const span = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1
  const [sh, late, people] = await Promise.all([
    db.query<{ days: number; sessions: number; cart: number | null; checkout: number | null; done: number | null }>(
      `SELECT COUNT(*)::int AS days, COALESCE(SUM(sessions), 0)::int AS sessions, SUM(cart_sessions)::int AS cart,
              SUM(checkout_sessions)::int AS checkout, SUM(completed_sessions)::int AS done
       FROM shopify_daily_sessions WHERE client_id = $1 AND date BETWEEN $2 AND $3`,
      [clientId, from, to]
    ),
    getLateBuyShare(clientId, from, to),
    getPeopleStats(clientId, from, to),
  ])
  const s = sh.rows[0]
  if (s.days >= span && s.cart != null) {
    const raw = Math.max(0, s.cart - (s.done ?? 0))
    const abandoned = Math.round(raw * (1 - (late.share ?? 0)))
    return {
      source: 'shopify',
      sessions: s.sessions,
      conversionRate: s.sessions > 0 ? ((s.done ?? 0) / s.sessions) * 100 : null,
      addToCarts: s.cart,
      checkouts: s.checkout,
      abandoned,
      abandonRate: s.cart > 0 ? (abandoned / s.cart) * 100 : null,
      rawAbandonRate: s.cart > 0 ? (raw / s.cart) * 100 : null,
      boughtLaterPct: late.share !== null ? late.share * 100 : null,
      people,
    }
  }

  const [carts, orders, sessions] = await Promise.all([
    db.query<{ people: string }>(
      `SELECT COUNT(DISTINCT s.visitor_id) AS people FROM cart_events ce JOIN sessions s ON s.id = ce.session_id
       WHERE ce.client_id = $1 AND ce.event_type = 'add_to_cart' AND ce.created_at::date BETWEEN $2 AND $3
         AND NOT COALESCE(s.is_suspected_bot, false)`,
      [clientId, from, to]
    ),
    db.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM purchases WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3 AND NOT refunded`,
      [clientId, from, to]
    ),
    db.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM sessions WHERE client_id = $1 AND started_at::date BETWEEN $2 AND $3 AND NOT from_order
         AND NOT COALESCE(is_suspected_bot, false)`,
      [clientId, from, to]
    ),
  ])
  const addToCarts = Number(carts.rows[0].people)
  const nOrders = Number(orders.rows[0].n)
  const nSessions = Number(sessions.rows[0].n)
  const abandoned = Math.max(0, addToCarts - nOrders)
  return {
    source: 'kado',
    sessions: nSessions,
    // Too few tracked sessions (pixel missing or new) gives a meaningless rate.
    conversionRate: nSessions >= 50 && nOrders <= nSessions ? (nOrders / nSessions) * 100 : null,
    addToCarts,
    checkouts: null,
    abandoned,
    abandonRate: addToCarts > 0 ? (abandoned / addToCarts) * 100 : null,
    rawAbandonRate: null,
    boughtLaterPct: null,
    people,
  }
}
