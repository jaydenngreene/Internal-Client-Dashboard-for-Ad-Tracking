// Design elements on a static ad, tested as variables (Jayden, 2026-12-11):
// some ads carry the store's domain, some "Black owned", some a catalog
// claim ("100+ officially licensed pieces", "50+ HBCU and Greek hats"),
// some a Shop Now button, and so on. Each ad says which it carries and the
// exact words, so Kado can compare ads with and without each element.
// Which claims a client may use comes from its rules file (head agent).

export const ELEMENTS = {
  domain: 'The store domain, e.g. shopblackb4u.com, usually bottom centered',
  cta_button: 'A button or button-like line, e.g. "Shop Now"',
  black_owned: 'A "Black owned" line or badge (only for clients whose rules approve it)',
  catalog_claim: 'How much they carry, e.g. "100+ officially licensed pieces", "49 schools", "50+ HBCU and Greek hats"',
  licensed_badge: 'An "Officially Licensed" badge (only for products whose title says so)',
  tagline: "The brand's tagline, e.g. \"Wear the Legacy.\"",
  offer: 'A live offer line (only offers live on the site now)',
  price: 'The product price',
  shipping: 'An approved shipping line, e.g. "Ships within 48 hours from Atlanta"',
  review: 'A quoted review or star rating (only under the client rules on reviews)',
} as const
export type Element = keyof typeof ELEMENTS

const has = (lines: string[], re: RegExp) => lines.some((l) => re.test(l))

/**
 * Problems with an ad's element list against its on-image lines. The words
 * themselves are checked against the finished image later; this makes sure
 * what the ad says it carries is really in its text.
 */
export function checkElements(elements: unknown, extra: string[], landingUrl: string): string[] {
  if (elements === undefined || elements === null) return []
  if (!Array.isArray(elements)) return ['elements must be a list']
  const out: string[] = []
  const list = elements.map(String)
  for (const e of list) if (!(e in ELEMENTS)) out.push(`unknown element "${e}" (use: ${Object.keys(ELEMENTS).join(', ')})`)
  if (new Set(list).size !== list.length) out.push('an element is listed twice')
  let host = ''
  try { host = new URL(landingUrl).host.replace(/^www\./, '') } catch { /* landing url is checked elsewhere */ }
  if (list.includes('domain') && host && !has(extra, new RegExp(host.replace(/\./g, '\\.'), 'i'))) out.push(`"domain" needs a line with ${host} in on_image_extra`)
  if (list.includes('black_owned') && !has(extra, /black[\s-]owned/i)) out.push('"black_owned" needs a line saying "Black owned" in on_image_extra')
  if (list.includes('price') && !has(extra, /\$\d/)) out.push('"price" needs a line with the price in on_image_extra')
  if (list.includes('catalog_claim') && !has(extra, /\d/)) out.push('"catalog_claim" needs the number line (e.g. "100+ officially licensed pieces") in on_image_extra')
  // Every extra line has to be accounted for by an element (or be the tagline).
  if (extra.length && !list.length) out.push('on_image_extra has lines but elements is empty: say which elements they are')
  return out
}

/** Inside one ad set, the ads shouldn't all carry the same elements: that's the variable being tested. */
export function checkElementVariety(sets: string[][]): string | null {
  if (sets.length < 3) return null
  const keys = new Set(sets.map((s) => [...s].sort().join(',')))
  return keys.size < 2 ? 'every ad carries the same design elements; vary them (domain, Black owned, catalog claim, CTA...) so they can be compared' : null
}

export interface ElementStat {
  element: Element
  with: { ads: number; spend: number; purchases: number; winners: number; cpa: number | null }
  without: { ads: number; spend: number; purchases: number; winners: number; cpa: number | null }
}

/** With vs without each element, over judged ads (enough spend to read, or a final result). */
export function elementStats(ads: { elements: string[]; spend: number; purchases: number; winner: boolean }[]): ElementStat[] {
  const sum = (xs: typeof ads) => {
    const spend = xs.reduce((n, a) => n + a.spend, 0)
    const purchases = xs.reduce((n, a) => n + a.purchases, 0)
    return { ads: xs.length, spend: Math.round(spend * 100) / 100, purchases, winners: xs.filter((a) => a.winner).length, cpa: purchases ? Math.round((spend / purchases) * 100) / 100 : null }
  }
  return (Object.keys(ELEMENTS) as Element[])
    .map((element) => ({ element, with: sum(ads.filter((a) => a.elements.includes(element))), without: sum(ads.filter((a) => !a.elements.includes(element))) }))
    .filter((s) => s.with.ads > 0)
}
