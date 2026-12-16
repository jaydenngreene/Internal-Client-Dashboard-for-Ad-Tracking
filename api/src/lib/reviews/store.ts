import { db } from '../../db'

// Reviews for the agents (GET /api/v1/agents/clients/:id/reviews). Published
// reviews only (what shoppers can see on the store). Reviewer is first name
// and last initial; dates are ET.

export interface ReviewFilters {
  minRating?: number
  maxRating?: number
  product?: string // handle, or words in the product title
  q?: string // words in the title or body
  since?: string // YYYY-MM-DD, ET
  verifiedOnly?: boolean
  limit?: number
}

export function parseFilters(q: Record<string, string | undefined>): { filters: ReviewFilters } | { error: string } {
  const num = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number(v))
  const f: ReviewFilters = {
    minRating: num(q.min_rating),
    maxRating: num(q.max_rating),
    product: q.product?.trim() || undefined,
    q: q.q?.trim() || undefined,
    since: q.since?.trim() || undefined,
    verifiedOnly: q.verified === 'true',
    limit: num(q.limit) ?? 50,
  }
  for (const [k, v] of [['min_rating', f.minRating], ['max_rating', f.maxRating]] as const) {
    if (v !== undefined && !(Number.isInteger(v) && v >= 1 && v <= 5)) return { error: `${k} must be a whole number from 1 to 5` }
  }
  if (f.since && !/^\d{4}-\d{2}-\d{2}$/.test(f.since)) return { error: 'since must be YYYY-MM-DD' }
  if (!(Number.isInteger(f.limit) && f.limit! >= 1 && f.limit! <= 200)) return { error: 'limit must be 1 to 200' }
  return { filters: f }
}

/** WHERE clause and its arguments ($1 is the client id). Exported for tests. */
export function reviewWhere(clientId: string, f: ReviewFilters): { sql: string; args: unknown[] } {
  const where = ['client_id = $1', 'published']
  const args: unknown[] = [clientId]
  const p = (v: unknown) => {
    args.push(v)
    return `$${args.length}`
  }
  if (f.minRating) where.push(`rating >= ${p(f.minRating)}`)
  if (f.maxRating) where.push(`rating <= ${p(f.maxRating)}`)
  if (f.product) {
    const x = p(f.product)
    where.push(`(product_handle = ${x} OR product_title ILIKE '%' || ${x} || '%')`)
  }
  if (f.q) {
    const x = p(f.q)
    where.push(`(title ILIKE '%' || ${x} || '%' OR body ILIKE '%' || ${x} || '%')`)
  }
  if (f.since) where.push(`(reviewed_at AT TIME ZONE 'America/New_York')::date >= ${p(f.since)}::date`)
  if (f.verifiedOnly) where.push('verified_buyer')
  return { sql: where.join(' AND '), args }
}

export async function listReviews(clientId: string, f: ReviewFilters) {
  const {
    rows: [conn],
  } = await db.query<{ connected: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM client_integrations WHERE client_id = $1 AND platform = 'judgeme') AS connected`,
    [clientId]
  )
  const { sql, args } = reviewWhere(clientId, f)
  const {
    rows: [s],
  } = await db.query(
    `SELECT COUNT(*)::int AS total, ROUND(AVG(rating)::numeric, 2)::float AS average_rating,
            COUNT(*) FILTER (WHERE rating = 5)::int AS r5, COUNT(*) FILTER (WHERE rating = 4)::int AS r4,
            COUNT(*) FILTER (WHERE rating = 3)::int AS r3, COUNT(*) FILTER (WHERE rating = 2)::int AS r2,
            COUNT(*) FILTER (WHERE rating = 1)::int AS r1,
            to_char(MAX(synced_at) AT TIME ZONE 'America/New_York', 'Mon DD, YYYY HH12:MI AM') || ' ET' AS last_synced
       FROM customer_reviews WHERE ${sql}`,
    args
  )
  const { rows: reviews } = await db.query(
    `SELECT external_id AS id, rating, title, body, product_title, product_handle, reviewer, verified_buyer, imported, has_pictures,
            to_char(reviewed_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS date
       FROM customer_reviews WHERE ${sql}
      ORDER BY reviewed_at DESC LIMIT $${args.length + 1}`,
    [...args, f.limit ?? 50]
  )
  return {
    connected: conn.connected,
    source: 'judgeme',
    last_synced: s.last_synced,
    total: s.total,
    average_rating: s.average_rating,
    by_rating: { 5: s.r5, 4: s.r4, 3: s.r3, 2: s.r2, 1: s.r1 },
    reviews,
  }
}
