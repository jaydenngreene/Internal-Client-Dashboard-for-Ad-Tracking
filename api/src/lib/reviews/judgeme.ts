import { db } from '../../db'

// Judge.me reviews (2026-12-16). Read-only: Kado never writes to Judge.me.
// API: https://judge.me/api/docs (spec at /api/docs.yaml). A private API token
// goes in the X-Api-Token header with shop_domain (the *.myshopify.com domain).

const API = 'https://judge.me/api/v1'
const PER_PAGE = 100
const MAX_PAGES = 100 // 10,000 reviews; a bigger store is pulled newest-first up to this

export interface JudgemeConfig {
  shop_domain?: string
  api_token?: string
}

export interface JudgemeReview {
  id: number | string
  title?: string | null
  body?: string | null
  rating: number
  product_external_id?: number | string | null
  product_title?: string | null
  product_handle?: string | null
  reviewer?: { name?: string | null } | null
  curated?: 'ok' | 'spam' | 'not-yet' | string
  hidden?: boolean
  verified?: string
  verified_buyer?: boolean
  imported?: boolean
  has_published_pictures?: boolean
  created_at: string
}

export interface ReviewRow {
  external_id: string
  rating: number
  title: string | null
  body: string | null
  product_title: string | null
  product_handle: string | null
  product_external_id: string | null
  reviewer: string | null
  verified_buyer: boolean
  imported: boolean
  published: boolean
  has_pictures: boolean
  reviewed_at: string
}

const VERIFIED = new Set(['confirmed-buyer', 'buyer', 'verified-purchase', 'semi-verified-purchase', 'admin'])

/** "store.myshopify.com" from anything a person might paste; null if it isn't a myshopify domain. */
export function normalizeShopDomain(input: string | undefined | null): string | null {
  const d = String(input ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(d) ? d : null
}

/** First name and last initial only ("Sam T."); never the full name. */
export function reviewerDisplay(name: string | null | undefined): string | null {
  const parts = String(name ?? '').trim().split(/\s+/).filter(Boolean)
  if (!parts.length || parts[0].includes('@')) return null
  const first = parts[0].charAt(0).toUpperCase() + parts[0].slice(1)
  const last = parts.length > 1 ? parts[parts.length - 1].replace(/[^\p{L}]/gu, '').charAt(0).toUpperCase() : ''
  return last ? `${first} ${last}.` : first
}

const clean = (s: string | null | undefined) => {
  const t = String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ').trim()
  return t || null
}

export function toReviewRow(r: JudgemeReview): ReviewRow | null {
  const rating = Math.round(Number(r.rating))
  if (!r.id || !(rating >= 1 && rating <= 5) || !r.created_at) return null
  return {
    external_id: String(r.id),
    rating,
    title: clean(r.title),
    body: clean(r.body),
    product_title: clean(r.product_title),
    product_handle: r.product_handle || null,
    product_external_id: r.product_external_id != null ? String(r.product_external_id) : null,
    reviewer: reviewerDisplay(r.reviewer?.name),
    verified_buyer: r.verified_buyer ?? VERIFIED.has(String(r.verified ?? '')),
    imported: !!r.imported,
    published: r.curated === 'ok' && !r.hidden,
    has_pictures: !!r.has_published_pictures,
    reviewed_at: r.created_at,
  }
}

type Fetch = typeof fetch

async function getJson(path: string, cfg: { shop: string; token: string }, params: Record<string, string>, f: Fetch) {
  const qs = new URLSearchParams({ shop_domain: cfg.shop, ...params })
  const res = await f(`${API}${path}?${qs}`, { headers: { 'X-Api-Token': cfg.token, Accept: 'application/json' } })
  if (res.status === 401 || res.status === 403) throw new Error('Judge.me refused the API token or shop domain. Check both in Settings.')
  if (!res.ok) throw new Error(`Judge.me returned ${res.status}`)
  return res.json() as Promise<any>
}

function credentials(cfg: JudgemeConfig) {
  const shop = normalizeShopDomain(cfg.shop_domain)
  if (!shop) throw new Error('The shop domain must be the store\'s .myshopify.com domain.')
  if (!cfg.api_token) throw new Error('No Judge.me API token saved.')
  return { shop, token: cfg.api_token }
}

/** Checks the token and domain with one small read. Throws a plain-English error if Judge.me refuses. */
export async function checkJudgeme(cfg: JudgemeConfig, f: Fetch = fetch): Promise<void> {
  await getJson('/reviews', credentials(cfg), { per_page: '1', page: '1' }, f)
}

export async function fetchAllReviews(cfg: JudgemeConfig, f: Fetch = fetch): Promise<{ rows: ReviewRow[]; complete: boolean }> {
  const c = credentials(cfg)
  const rows: ReviewRow[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await getJson('/reviews', c, { per_page: String(PER_PAGE), page: String(page) }, f)
    const list: JudgemeReview[] = Array.isArray(body?.reviews) ? body.reviews : []
    for (const r of list) {
      const row = toReviewRow(r)
      if (row) rows.push(row)
    }
    if (list.length < PER_PAGE) return { rows, complete: true }
  }
  return { rows, complete: false }
}

/** Pulls every review and replaces the client's stored copy. Returns the counts. */
export async function syncJudgeme(clientId: string, cfg: JudgemeConfig, f: Fetch = fetch) {
  const { rows, complete } = await fetchAllReviews(cfg, f)
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200)
      await client.query(
        `INSERT INTO customer_reviews (client_id, source, external_id, rating, title, body, product_title, product_handle, product_external_id,
                                       reviewer, verified_buyer, imported, published, has_pictures, reviewed_at, synced_at)
         SELECT $1, 'judgeme', r.external_id, r.rating, r.title, r.body, r.product_title, r.product_handle, r.product_external_id,
                r.reviewer, r.verified_buyer, r.imported, r.published, r.has_pictures, r.reviewed_at, now()
           FROM jsonb_to_recordset($2::jsonb) AS r(external_id text, rating smallint, title text, body text, product_title text, product_handle text,
                product_external_id text, reviewer text, verified_buyer boolean, imported boolean, published boolean, has_pictures boolean, reviewed_at timestamptz)
         ON CONFLICT (client_id, source, external_id) DO UPDATE SET
           rating = EXCLUDED.rating, title = EXCLUDED.title, body = EXCLUDED.body, product_title = EXCLUDED.product_title,
           product_handle = EXCLUDED.product_handle, product_external_id = EXCLUDED.product_external_id, reviewer = EXCLUDED.reviewer,
           verified_buyer = EXCLUDED.verified_buyer, imported = EXCLUDED.imported, published = EXCLUDED.published,
           has_pictures = EXCLUDED.has_pictures, reviewed_at = EXCLUDED.reviewed_at, synced_at = now()`,
        [clientId, JSON.stringify(chunk)]
      )
    }
    // Reviews deleted in Judge.me: only after a full pull, so a cut-off pull never drops real ones.
    let removed = 0
    if (complete) {
      const r = await client.query(
        `DELETE FROM customer_reviews WHERE client_id = $1 AND source = 'judgeme' AND NOT (external_id = ANY($2::text[]))`,
        [clientId, rows.map((x) => x.external_id)]
      )
      removed = r.rowCount ?? 0
    }
    await client.query('COMMIT')
    return { pulled: rows.length, published: rows.filter((r) => r.published).length, removed, complete }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export async function runJudgemeSync(): Promise<number> {
  const { rows } = await db.query<{ client_id: string; config: JudgemeConfig }>(
    `SELECT client_id, config FROM client_integrations WHERE platform = 'judgeme'`
  )
  let synced = 0
  for (const i of rows) {
    try {
      const r = await syncJudgeme(i.client_id, i.config ?? {})
      console.log(`[judgeme-sync] client=${i.client_id}: ${r.pulled} review(s), ${r.published} published, ${r.removed} removed${r.complete ? '' : ' (stopped at the page cap)'}`)
      synced++
    } catch (err) {
      console.error(`[judgeme-sync] client=${i.client_id} failed:`, (err as Error).message)
    }
  }
  return synced
}
