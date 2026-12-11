import Anthropic from '@anthropic-ai/sdk'
import { db } from '../../db'

// Product photos for creative tests (2026-12-11, Jayden's rules, all clients):
// - only photos from the product's own page (PDP), in the page's order;
// - never a photo with a person in it (no one wearing or holding it);
// - the front before the back: an ad uses a front-facing, product-only photo.
// Kado looks at each photo once with Claude (vision) and keeps the answer in
// product_image_checks. The ad is then built from that real photo; the
// product itself is never generated.

const MODEL = 'claude-sonnet-5-5'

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

const PROMPT = `This is one photo from an online store's product page. Answer ONLY with JSON:
{"view":"front|back|side|detail|other","has_person":true|false,"product_only":true|false,"plain_background":true|false,"note":"under 12 words"}
- view: which side of the product faces the camera. "front" = the main/front face (for clothing: the chest side; for a hat: the front panel with the logo). "detail" = a close-up of part of it. "other" = size chart, packaging only, lifestyle scene, graphic.
- has_person: true if ANY part of a person is visible (face, hands, body, a model wearing or holding it).
- product_only: true if the photo shows just the product (one item or a set), nothing else important.
- plain_background: true if the background is plain (white, solid color, or simple studio backdrop).`

async function classify(client: Anthropic, url: string): Promise<Omit<ImageCheck, 'image_url' | 'position'>> {
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: 150,
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url } }, { type: 'text', text: PROMPT }] }],
  })
  const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('')
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) throw new Error(`Unexpected answer about ${url}: ${text.slice(0, 120)}`)
  const j = JSON.parse(m[0]) as Record<string, unknown>
  const view = ['front', 'back', 'side', 'detail', 'other'].includes(String(j.view)) ? (j.view as ImageCheck['view']) : 'other'
  return {
    view,
    has_person: j.has_person !== false, // unsure counts as a person: safer
    product_only: j.product_only === true,
    plain_background: j.plain_background === true,
    note: typeof j.note === 'string' ? j.note.slice(0, 200) : null,
  }
}

/** Every photo on the product page, with what Kado saw in it (cached). */
export async function checkProductImages(productUrl: string): Promise<{ handle: string; title: string; checks: ImageCheck[] }> {
  const pdp = await fetchPdpImages(productUrl)
  if (!pdp.images.length) return { handle: pdp.handle, title: pdp.title, checks: [] }
  const { rows } = await db.query<ImageCheck>(
    `SELECT image_url, position, view, has_person, product_only, plain_background, note FROM product_image_checks WHERE image_url = ANY($1)`,
    [pdp.images]
  )
  const known = new Map(rows.map((r) => [r.image_url, r]))
  const missing = pdp.images.filter((u) => !known.has(u))
  if (missing.length) {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set, so Kado cannot check product photos.')
    const client = new Anthropic()
    for (const url of missing) {
      const c = await classify(client, url)
      const position = pdp.images.indexOf(url)
      await db.query(
        `INSERT INTO product_image_checks (image_url, product_handle, position, view, has_person, product_only, plain_background, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (image_url) DO NOTHING`,
        [url, pdp.handle, position, c.view, c.has_person, c.product_only, c.plain_background, c.note]
      )
      known.set(url, { image_url: url, position, ...c })
    }
  }
  return { handle: pdp.handle, title: pdp.title, checks: pdp.images.map((u, i) => ({ ...known.get(u)!, position: i })) }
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

/** Read every word on a generated ad (Claude vision) and check it against the approved copy. */
export async function verifyAdText(imageUrl: string, expected: string[]): Promise<{ found: string[]; problems: string[] }> {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set, so Kado cannot check the words on the ad.')
  const client = new Anthropic()
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: 300,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'url', url: imageUrl } },
        { type: 'text', text: 'Transcribe EVERY piece of text visible in this ad image, exactly as written (spelling, words), top to bottom, one line per visual line. Do not correct anything. Answer ONLY with JSON: {"lines":["..."]}. If there is no text: {"lines":[]}' },
      ],
    }],
  })
  const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('')
  const m = text.match(/\{[\s\S]*\}/)
  const found: string[] = m ? (JSON.parse(m[0]).lines ?? []).map(String) : []
  return { found, problems: compareAdText(expected, found) }
}
