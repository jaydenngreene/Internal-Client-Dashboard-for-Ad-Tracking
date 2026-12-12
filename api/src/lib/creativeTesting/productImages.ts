import { db } from '../../db'

// Product photos for creative tests (2026-12-11, Jayden's rules, all clients):
// - only photos from the product's own page (PDP), in the page's order;
// - never a photo with a person in it (no one wearing or holding it);
// - the front before the back: an ad uses a front-facing, product-only photo.
// The creative agent looks at each photo once and Kado keeps the answer in
// product_image_checks (no API key needed: the agent does the looking). The ad
// is then built from that real photo; the product itself is never generated.

export interface ImageCheck {
  image_url: string
  position: number
  view: 'front' | 'back' | 'side' | 'detail' | 'other'
  has_person: boolean
  product_only: boolean
  plain_background: boolean
  note: string | null
}

/** Store and product handle from a product page link. */
export function parseProductUrl(url: string): { origin: string; handle: string } | null {
  try {
    const u = new URL(url)
    const m = /\/products\/([^/?#]+)/.exec(u.pathname)
    return m ? { origin: u.origin, handle: decodeURIComponent(m[1]) } : null
  } catch {
    return null
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** The product page's photos, in the order the page shows them. */
export async function fetchPdpImages(productUrl: string): Promise<{ handle: string; title: string; images: string[] }> {
  const p = parseProductUrl(productUrl)
  if (!p) throw new Error(`Not a product page link: ${productUrl}`)
  // Shopify's public storefront rate-limits bursts; wait and retry a few times.
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(`${p.origin}/products/${encodeURIComponent(p.handle)}.js`, { headers: { Accept: 'application/json' } })
    if (res.ok) {
      const j = (await res.json()) as { title?: string; images?: string[] }
      const images = (j.images ?? []).map((src) => (src.startsWith('//') ? `https:${src}` : src))
      return { handle: p.handle, title: j.title ?? p.handle, images }
    }
    if (res.status === 404) throw new Error(`Product page not found: ${productUrl}`)
    if (res.status !== 429 && res.status < 500) throw new Error(`Product page returned ${res.status}: ${productUrl}`)
    await sleep(10000 * (attempt + 1)) // BlackB4U's store needed ~80s on 2026-12-11
  }
  throw new Error(`The store kept rate-limiting Kado for ${productUrl}; try again in a few minutes.`)
}

const VIEWS = ['front', 'back', 'side', 'detail', 'other'] as const

/** Every photo on the product page with what's known about it, and the ones nobody has looked at yet. */
export async function checkProductImages(productUrl: string): Promise<{ handle: string; title: string; checks: ImageCheck[]; unchecked: string[] }> {
  const pdp = await fetchPdpImages(productUrl)
  if (!pdp.images.length) return { handle: pdp.handle, title: pdp.title, checks: [], unchecked: [] }
  const { rows } = await db.query<ImageCheck>(
    `SELECT image_url, position, view, has_person, product_only, plain_background, note FROM product_image_checks WHERE image_url = ANY($1)`,
    [pdp.images]
  )
  const known = new Map(rows.map((r) => [r.image_url, r]))
  return {
    handle: pdp.handle,
    title: pdp.title,
    checks: pdp.images.flatMap((u, i) => (known.has(u) ? [{ ...known.get(u)!, position: i }] : [])),
    unchecked: pdp.images.filter((u) => !known.has(u)),
  }
}

/** Saves what the agent saw in a page's photos. Only photos really on that page count, and an unsure answer is the strict one. */
export async function saveImageChecks(productUrl: string, seen: unknown): Promise<{ errors: string[] }> {
  if (!Array.isArray(seen) || !seen.length) return { errors: ['checks: a list with one entry per photo you looked at'] }
  const pdp = await fetchPdpImages(productUrl)
  const errors: string[] = []
  const ok: Omit<ImageCheck, 'position'>[] = []
  for (const c of seen as Partial<ImageCheck>[]) {
    const at = String(c?.image_url ?? 'missing image_url')
    if (!pdp.images.includes(at)) { errors.push(`${at}: not a photo on this product page`); continue }
    if (!VIEWS.includes(c.view as never)) errors.push(`${at}: view must be one of ${VIEWS.join(', ')}`)
    for (const k of ['has_person', 'product_only', 'plain_background'] as const) if (typeof c[k] !== 'boolean') errors.push(`${at}: ${k} must be true or false`)
    ok.push({ image_url: at, view: c.view!, has_person: c.has_person !== false, product_only: c.product_only === true, plain_background: c.plain_background === true, note: typeof c.note === 'string' ? c.note.slice(0, 200) : null })
  }
  if (errors.length) return { errors }
  for (const c of ok) {
    await db.query(
      `INSERT INTO product_image_checks (image_url, product_handle, position, view, has_person, product_only, plain_background, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (image_url) DO NOTHING`,
      [c.image_url, pdp.handle, pdp.images.indexOf(c.image_url), c.view, c.has_person, c.product_only, c.plain_background, c.note]
    )
  }
  return { errors }
}

/** Can this photo go in an ad? Front, product only, no person. */
export const usable = (c: Pick<ImageCheck, 'view' | 'has_person' | 'product_only'>) => c.view === 'front' && c.product_only && !c.has_person

/** The photo an ad should use: the first usable one in page order, plain background preferred. */
export function pickProductImage(checks: ImageCheck[]): ImageCheck | null {
  const ok = checks.filter(usable)
  return ok.find((c) => c.plain_background) ?? ok[0] ?? null
}

/** Was this exact photo checked and approved for ads? (The composer refuses anything else.) */
export async function isApprovedProductImage(url: string): Promise<boolean> {
  const { rows } = await db.query<ImageCheck>(`SELECT view, has_person, product_only FROM product_image_checks WHERE image_url = $1`, [url])
  return !!rows[0] && usable(rows[0])
}

// ---------- the words Nano Banana put on the ad ----------

/** Text compared loosely: case, curly quotes, spacing and trailing punctuation don't matter; words and spelling do. */
export const normText = (t: string) =>
  t.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[^a-z0-9'&$%#]+/g, ' ').trim()

/** Every expected line must appear exactly, and nothing else may be written on the ad. */
export function compareAdText(expected: string[], found: string[]): string[] {
  const want = normText(expected.join(' '))
  const got = normText(found.join(' '))
  if (want === got) return []
  const problems: string[] = []
  for (const line of expected) if (!got.includes(normText(line))) problems.push(`missing or misspelled: "${line}"`)
  const extra = got.split(' ').filter((w) => w && !want.split(' ').includes(w))
  if (extra.length) problems.push(`words on the ad that weren't approved: ${[...new Set(extra)].join(', ')}`)
  if (!problems.length) problems.push(`the words are in a different order than approved (read: "${found.join(' / ')}")`)
  return problems
}
