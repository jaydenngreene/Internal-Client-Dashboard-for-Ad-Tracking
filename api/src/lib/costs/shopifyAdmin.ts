// Read-only Admin GraphQL for real costs (2026-12-14, fix/costs). Queries
// only: anything that looks like a mutation is refused before it is sent.

export const SHOPIFY_API_VERSION = '2025-10'

export interface ShopifyAuth {
  domain: string
  token: string
}

/** Scopes real costs need, and what each one unlocks. */
export const COST_SCOPES = {
  read_products: 'product and variant ids on order lines',
  read_inventory: "each variant's Cost per item",
  read_all_orders: 'orders older than about 60 days (backfill history)',
} as const
export type CostScope = keyof typeof COST_SCOPES

/** Missing cost scopes, in a fixed order. read_orders is the app's base scope (checked elsewhere). */
export function missingCostScopes(scopes: string[] | null | undefined): CostScope[] {
  const have = new Set(scopes ?? [])
  return (Object.keys(COST_SCOPES) as CostScope[]).filter((s) => !have.has(s))
}

/** Unit costs need both read_products and read_inventory. */
export function canReadUnitCosts(scopes: string[] | null | undefined): boolean {
  const have = new Set(scopes ?? [])
  return have.has('read_products') && have.has('read_inventory')
}

/** "read_products and read_inventory" */
export function joinScopes(s: string[]): string {
  return s.length <= 1 ? s.join('') : `${s.slice(0, -1).join(', ')} and ${s[s.length - 1]}`
}

/** One sentence for people: what is missing and what Kado does instead. Null when nothing is missing. */
export function missingScopeText(missing: string[]): string | null {
  if (!missing.length) return null
  const costs = missing.filter((s) => s === 'read_products' || s === 'read_inventory')
  const parts: string[] = []
  if (costs.length) parts.push(`missing ${joinScopes(costs)}, so product costs can't be read and the COGS % is used`)
  if (missing.includes('read_all_orders')) parts.push(`missing read_all_orders, so only about the last 60 days of orders can be backfilled`)
  return `Kado's Shopify app is ${parts.join('; ')}.`
}

export function isMutation(query: string): boolean {
  return /^\s*mutation\b/i.test(query) || /\bmutation\s*[({]/i.test(query)
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

export async function adminGraphql<T>(auth: ShopifyAuth, query: string, variables: Record<string, unknown> = {}, f: FetchLike = fetch as unknown as FetchLike): Promise<T> {
  if (isMutation(query)) throw new Error('adminGraphql is read-only: mutations are refused')
  const res = await f(`https://${auth.domain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': auth.token },
    body: JSON.stringify({ query, variables }),
  })
  if (!res.ok) throw new Error(`Shopify ${auth.domain} responded ${res.status}`)
  const body = (await res.json()) as { data?: T; errors?: Array<{ message: string }>; extensions?: { cost?: { throttleStatus?: { currentlyAvailable?: number } } } }
  if (body.errors?.length) throw new Error(`Shopify ${auth.domain}: ${body.errors.map((e) => e.message).join('; ').slice(0, 400)}`)
  // Leave room in the bucket for the other jobs.
  const left = body.extensions?.cost?.throttleStatus?.currentlyAvailable
  if (left !== undefined && left < 200) await new Promise((r) => setTimeout(r, 2000))
  return body.data as T
}

export async function getAccessScopes(auth: ShopifyAuth, f?: FetchLike): Promise<string[]> {
  const d = await adminGraphql<{ currentAppInstallation?: { accessScopes?: Array<{ handle: string }> } }>(
    auth,
    `{ currentAppInstallation { accessScopes { handle } } }`,
    {},
    f
  )
  return (d.currentAppInstallation?.accessScopes ?? []).map((s) => s.handle)
}
