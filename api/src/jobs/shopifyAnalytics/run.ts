import { db } from '../../db'

// 2026-12-08: pulls Shopify's own storefront sessions and conversion rate
// (ShopifyQL `FROM sessions`) for every store that has an Admin API token.
// The token comes from a custom app the store owner creates in Shopify admin
// with the read_reports scope. Day boundaries are the store's own time zone.

const API_VERSION = '2025-10'
// First sync backfills a year; after that the last 35 days are refreshed.
const query = (since: string) =>
  'FROM sessions SHOW sessions, online_store_visitors, sessions_with_cart_additions, ' +
  'sessions_that_reached_checkout, sessions_that_completed_checkout, conversion_rate ' +
  // Bots excluded (Shopify flags them per session).
  `WHERE human_or_bot_session = 'human' TIMESERIES day SINCE ${since} UNTIL today ORDER BY day ASC`

export function normalizeShopDomain(raw: string | null | undefined): string | null {
  if (!raw) return null
  const host = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  return host.endsWith('.myshopify.com') ? host : null
}

interface TableData {
  columns: { name: string; dataType: string }[]
  rows: Record<string, string | number | null>[] | (string | number | null)[][]
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : parseFloat(String(v))
  return Number.isFinite(n) ? n : null
}

// Apps made in Shopify's Dev Dashboard give a client ID + secret instead of a
// permanent token; the client credentials grant swaps them for a token that
// lasts 24 hours. Cached per store, refreshed an hour before it expires.
const tokenCache = new Map<string, { token: string; expiresAt: number }>()

/** Drop cached tokens for a store, so the next call gets a fresh one (new scopes show up only in a new token). */
export function forgetShopifyToken(domain: string): void {
  for (const k of [...tokenCache.keys()]) if (k.startsWith(`${domain}:`)) tokenCache.delete(k)
}

async function clientCredentialsToken(domain: string, clientId: string, clientSecret: string): Promise<string> {
  const key = `${domain}:${clientId}`
  const cached = tokenCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.token
  const res = await fetch(`https://${domain}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Kado/1.0' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }).toString(),
  })
  const text = await res.text()
  let body: { access_token?: string; expires_in?: number; error?: string; error_description?: string } = {}
  try {
    body = JSON.parse(text)
  } catch {
    // Shopify answers token errors with an HTML page; pull out "Oauth error ...".
    const m = /Oauth error [^<]*/i.exec(text)
    if (m) body.error_description = m[0].trim()
  }
  if (!res.ok || !body.access_token) {
    throw new Error(
      `Shopify ${domain} didn't give an access token (${res.status}${body.error_description ? `: ${body.error_description}` : body.error ? `: ${body.error}` : ''}). ` +
        'Check the client ID/secret, that the app is installed on this store, and that the store is in the same Shopify organization as the app.'
    )
  }
  const ttl = Math.max(60, (body.expires_in ?? 86399) - 3600) * 1000
  tokenCache.set(key, { token: body.access_token, expiresAt: Date.now() + ttl })
  return body.access_token
}

// The store's .myshopify.com address and a working Admin API token, or null
// when the client hasn't connected the Kado app.
export async function shopifyAuth(clientId: string): Promise<{ domain: string; token: string } | null> {
  const { rows } = await db.query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'shopify'`,
    [clientId]
  )
  const cfg = rows[0]?.config ?? {}
  const domain = normalizeShopDomain(cfg.myshopify_domain) ?? normalizeShopDomain(cfg.shop_domain)
  if (!domain) return null
  const token =
    cfg.admin_api_token ||
    (cfg.app_client_id && cfg.app_client_secret
      ? await clientCredentialsToken(domain, cfg.app_client_id, cfg.app_client_secret)
      : null)
  return token ? { domain, token } : null
}

export async function runShopifyQL(domain: string, token: string, q: string): Promise<Record<string, unknown>[] | null> {
  const res = await fetch(`https://${domain}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({
      query: `query($q: String!) { shopifyqlQuery(query: $q) { tableData { columns { name dataType } rows } parseErrors } }`,
      variables: { q },
    }),
  })
  if (!res.ok) throw new Error(`Shopify ${domain} responded ${res.status}`)
  const body = (await res.json()) as {
    data?: { shopifyqlQuery?: { tableData: TableData | null; parseErrors: string[] } }
    errors?: { message: string }[]
  }
  if (body.errors?.length) throw new Error(`Shopify ${domain}: ${body.errors.map((e) => e.message).join('; ')}`)
  const result = body.data?.shopifyqlQuery
  if (!result) throw new Error(`Shopify ${domain}: empty response`)
  if (result.parseErrors?.length) throw new Error(`Shopify ${domain}: ${result.parseErrors.join('; ')}`)
  const table = result.tableData
  if (!table) return null
  // Rows may come back as objects keyed by column name or as positional arrays.
  const names = table.columns.map((c) => c.name)
  return (table.rows as unknown[]).map((r) =>
    Array.isArray(r) ? Object.fromEntries(names.map((n, i) => [n, r[i]])) : (r as Record<string, unknown>)
  )
}

// Unique people (bots excluded) for an exact date range. Daily visitor counts
// can't be added up (someone visiting on 3 days is 1 person), so this asks
// Shopify for the range itself. Cached 15 minutes.
const visitorCache = new Map<string, { value: number | null; at: number }>()
export async function getShopifyVisitors(clientId: string, from: string, to: string): Promise<number | null> {
  const key = `${clientId}:${from}:${to}`
  const hit = visitorCache.get(key)
  if (hit && Date.now() - hit.at < 15 * 60 * 1000) return hit.value
  let value: number | null = null
  try {
    const auth = await shopifyAuth(clientId)
    if (auth) {
      const rows = await runShopifyQL(
        auth.domain,
        auth.token,
        `FROM sessions SHOW online_store_visitors WHERE human_or_bot_session = 'human' SINCE ${from} UNTIL ${to}`
      )
      value = num(rows?.[0]?.online_store_visitors)
    }
  } catch (err) {
    console.error('[shopify visitors]', (err as Error).message)
  }
  visitorCache.set(key, { value, at: Date.now() })
  return value
}

export async function syncShopifyAnalyticsFor(clientId: string): Promise<{ days: number }> {
  const auth = await shopifyAuth(clientId)
  if (!auth) return { days: 0 }
  const { domain, token } = auth
  const { rows: have } = await db.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM shopify_daily_sessions WHERE client_id = $1`,
    [clientId]
  )
  const since = have[0].n < 60 ? '-365d' : '-35d'

  const records = await runShopifyQL(domain, token, query(since))
  if (!records) return { days: 0 }
  let days = 0
  for (const r of records) {
    const date = String(r.day ?? '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
    // Conversion rate as a 0-100 percent, computed from the counts so a
    // sub-1% day can't be mistaken for a 0-1 fraction.
    const s = num(r.sessions) ?? 0
    const done = num(r.sessions_that_completed_checkout)
    const rate = s > 0 && done !== null ? (done / s) * 100 : num(r.conversion_rate)
    await db.query(
      `INSERT INTO shopify_daily_sessions (client_id, date, sessions, visitors, cart_sessions, checkout_sessions, completed_sessions, conversion_rate, synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
       ON CONFLICT (client_id, date) DO UPDATE SET sessions = EXCLUDED.sessions, visitors = EXCLUDED.visitors,
         cart_sessions = EXCLUDED.cart_sessions, checkout_sessions = EXCLUDED.checkout_sessions,
         completed_sessions = EXCLUDED.completed_sessions, conversion_rate = EXCLUDED.conversion_rate, synced_at = NOW()`,
      [
        clientId,
        date,
        num(r.sessions) ?? 0,
        num(r.online_store_visitors),
        num(r.sessions_with_cart_additions),
        num(r.sessions_that_reached_checkout),
        num(r.sessions_that_completed_checkout),
        rate,
      ]
    )
    days++
  }
  return { days }
}

export async function runShopifyAnalyticsSync(): Promise<void> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT client_id FROM client_integrations WHERE platform = 'shopify' AND (config ? 'admin_api_token' OR config ? 'app_client_secret')`
  )
  const failures: string[] = []
  for (const r of rows) {
    try {
      await syncShopifyAnalyticsFor(r.client_id)
    } catch (err) {
      failures.push((err as Error).message)
    }
  }
  if (failures.length) throw new Error(failures.join(' | '))
}

// Shopify's own gross sales and order count from a date to today, for the
// agency's "revenue since GCG" (switched from net to gross 2026-12-10 at
// Jayden's request). Comes straight from Shopify's sales report, so it
// includes orders from before the store was connected to Kado, and matches
// Shopify Analytics' "Gross sales": product sales before discounts and
// returns, without shipping or tax. Null when the store has no Kado app token.
// Cached an hour.
const grossSalesCache = new Map<string, { value: { grossSales: number; orders: number | null } | null; at: number }>()
export async function getShopifyGrossSalesSince(
  clientId: string,
  since: string
): Promise<{ grossSales: number; orders: number | null } | null> {
  // A start date still ahead (a brand that hasn't launched) has nothing to
  // count yet, and ShopifyQL rejects SINCE after UNTIL today.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())
  if (since > today) return { grossSales: 0, orders: 0 }
  const key = `${clientId}:${since}`
  const hit = grossSalesCache.get(key)
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.value
  const auth = await shopifyAuth(clientId)
  if (!auth) return null
  let rows: Record<string, unknown>[] | null
  try {
    rows = await runShopifyQL(auth.domain, auth.token, `FROM sales SHOW gross_sales, orders SINCE ${since} UNTIL today`)
  } catch (err) {
    // Older report versions don't have `orders` on sales; gross sales alone is enough.
    if (!/orders/i.test((err as Error).message)) throw err
    rows = await runShopifyQL(auth.domain, auth.token, `FROM sales SHOW gross_sales SINCE ${since} UNTIL today`)
  }
  const grossSales = num(rows?.[0]?.gross_sales)
  const value = grossSales === null ? null : { grossSales, orders: num(rows?.[0]?.orders) }
  grossSalesCache.set(key, { value, at: Date.now() })
  return value
}
