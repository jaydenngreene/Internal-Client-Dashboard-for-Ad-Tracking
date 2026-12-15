import { db } from '../../db'
import { etDateOf, formatEtTime } from '../metrics/etDate'
import { shopifyAuth } from '../../jobs/shopifyAnalytics/run'
import { fetchCostOrders, graphqlOrderFee, parseGraphqlLineItems, upsertLineItems, upsertOrderFee } from './lineItems'
import { adminGraphql, canReadUnitCosts, getAccessScopes, missingCostScopes, type FetchLike, type ShopifyAuth } from './shopifyAdmin'

// shopify_costs (2026-12-14, fix/costs): 3:50 AM ET, after shopify_analytics
// and before the 4:45 AM ET rulebook_evaluate. For every store with Kado app
// credentials (stores without them, like IKO today, are skipped):
//   1. reads the app's scopes and records what's missing
//   2. with read_products + read_inventory: syncs every variant's Cost per
//      item into variant_costs, then gives saved lines without a cost the one
//      Shopify now has. Without them: skipped, the COGS % is used.
//   3. with read_orders: the last FEE_RECHECK_DAYS days of orders without an
//      actual fee are read again (fees appear once a payment is captured), and
//      orders the webhook missed get their lines.

export const FEE_RECHECK_DAYS = 14
const BATCH = 50

const VARIANTS_QUERY = `query($c: String) { productVariants(first: 250, after: $c) {
  pageInfo { hasNextPage endCursor }
  nodes { id title sku product { id title } inventoryItem { unitCost { amount currencyCode } } } } }`

interface VariantNode {
  id: string
  title?: string | null
  sku?: string | null
  product?: { id?: string | null; title?: string | null } | null
  inventoryItem?: { unitCost?: { amount?: string | null; currencyCode?: string | null } | null } | null
}

const tail = (gid: string | null | undefined) => (gid ? gid.split('/').pop() ?? null : null)

export async function syncVariantCosts(clientId: string, auth: ShopifyAuth, f?: FetchLike): Promise<{ variants: number; withCost: number }> {
  let cursor: string | null = null
  let variants = 0
  let withCost = 0
  do {
    const d: { productVariants: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: VariantNode[] } } = await adminGraphql(auth, VARIANTS_QUERY, { c: cursor }, f)
    for (const v of d.productVariants.nodes) {
      const cost = v.inventoryItem?.unitCost?.amount
      const unitCost = cost === null || cost === undefined || cost === '' ? null : parseFloat(cost)
      await db.query(
        `INSERT INTO variant_costs (client_id, variant_id, product_id, product_title, variant_title, sku, unit_cost, currency, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (client_id, variant_id) DO UPDATE SET product_id = EXCLUDED.product_id, product_title = EXCLUDED.product_title,
           variant_title = EXCLUDED.variant_title, sku = EXCLUDED.sku, unit_cost = EXCLUDED.unit_cost, currency = EXCLUDED.currency, updated_at = NOW()`,
        [clientId, tail(v.id), tail(v.product?.id), v.product?.title ?? null, v.title ?? null, v.sku || null, Number.isFinite(unitCost as number) ? unitCost : null, v.inventoryItem?.unitCost?.currencyCode ?? null]
      )
      variants++
      if (unitCost !== null && Number.isFinite(unitCost)) withCost++
    }
    cursor = d.productVariants.pageInfo.hasNextPage ? d.productVariants.pageInfo.endCursor : null
  } while (cursor)
  return { variants, withCost }
}

/**
 * Lines saved without a cost get the variant's Shopify cost once there is
 * one: by variant id, else (lines saved before read_products) by product and
 * variant title. Costs already on a line are kept (cost at sale).
 */
export async function fillLineCosts(clientId: string): Promise<number> {
  const res = await db.query(
    `UPDATE order_line_items l SET unit_cost_at_sale = vc.unit_cost, cost_source = 'shopify', updated_at = NOW()
     FROM variant_costs vc
     WHERE l.client_id = $1 AND vc.client_id = l.client_id AND l.unit_cost_at_sale IS NULL AND vc.unit_cost IS NOT NULL
       AND (l.variant_id = vc.variant_id
            OR (l.variant_id IS NULL AND l.title = vc.product_title AND COALESCE(l.variant_title, 'Default Title') = COALESCE(vc.variant_title, 'Default Title')))`,
    [clientId]
  )
  return res.rowCount ?? 0
}

/** Recent orders without an actual fee, or without lines: read them again. */
export async function syncRecentOrders(clientId: string, auth: ShopifyAuth, withProducts: boolean, f?: FetchLike): Promise<{ checked: number; actualFees: number; lines: number }> {
  const { rows } = await db.query<{ id: string; order_id: string; purchased_at: Date; has_lines: boolean }>(
    `SELECT p.id, p.order_id, p.purchased_at, EXISTS (SELECT 1 FROM order_line_items l WHERE l.purchase_id = p.id) AS has_lines
     FROM purchases p LEFT JOIN order_payment_fees f ON f.purchase_id = p.id
     WHERE p.client_id = $1 AND p.processor = 'shopify' AND p.order_id ~ '^[0-9]+$'
       AND p.purchased_at >= NOW() - ($2 || ' days')::interval
       AND (f.purchase_id IS NULL OR f.fee_source <> 'shopify_payments'
            OR NOT EXISTS (SELECT 1 FROM order_line_items l WHERE l.purchase_id = p.id))`,
    [clientId, FEE_RECHECK_DAYS]
  )
  let actualFees = 0
  let lines = 0
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH)
    const orders = await fetchCostOrders(auth, batch.map((p) => p.order_id), withProducts, f)
    for (const p of batch) {
      const o = orders.get(p.order_id)
      if (!o) continue
      const fee = graphqlOrderFee(o)
      await upsertOrderFee(clientId, p.id, fee)
      if (fee) actualFees++
      if (!p.has_lines || withProducts) lines += await upsertLineItems(clientId, p.id, p.purchased_at, parseGraphqlLineItems(o))
    }
  }
  return { checked: rows.length, actualFees, lines }
}

export interface CostSyncResult {
  clientId: string
  missingScopes: string[]
  variants: number | null
  withCost: number | null
  linesCosted: number
  feesChecked: number
  error?: string
}

export async function syncClientCosts(clientId: string, f?: FetchLike): Promise<CostSyncResult> {
  const out: CostSyncResult = { clientId, missingScopes: [], variants: null, withCost: null, linesCosted: 0, feesChecked: 0 }
  let scopes: string[] | null = null
  try {
    const auth = await shopifyAuth(clientId)
    if (!auth) throw new Error('no Shopify Admin API access')
    scopes = await getAccessScopes(auth, f)
    out.missingScopes = missingCostScopes(scopes)
    const costs = canReadUnitCosts(scopes)
    if (costs) {
      const v = await syncVariantCosts(clientId, auth, f)
      out.variants = v.variants
      out.withCost = v.withCost
      out.linesCosted = await fillLineCosts(clientId)
    }
    if (scopes.includes('read_orders')) out.feesChecked = (await syncRecentOrders(clientId, auth, costs, f)).checked
  } catch (err) {
    out.error = (err as Error).message.slice(0, 300)
  }
  await db.query(
    `INSERT INTO shopify_cost_sync_state (client_id, scopes, missing_scopes, variants_synced, variants_with_cost, fees_checked, last_cost_sync_at, last_fee_sync_at, error, checked_at)
     VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $4::int IS NULL THEN NULL ELSE NOW() END, NOW(), $7, NOW())
     ON CONFLICT (client_id) DO UPDATE SET scopes = COALESCE(EXCLUDED.scopes, shopify_cost_sync_state.scopes),
       missing_scopes = CASE WHEN EXCLUDED.scopes IS NULL THEN shopify_cost_sync_state.missing_scopes ELSE EXCLUDED.missing_scopes END,
       variants_synced = COALESCE(EXCLUDED.variants_synced, shopify_cost_sync_state.variants_synced),
       variants_with_cost = COALESCE(EXCLUDED.variants_with_cost, shopify_cost_sync_state.variants_with_cost),
       fees_checked = EXCLUDED.fees_checked,
       last_cost_sync_at = COALESCE(EXCLUDED.last_cost_sync_at, shopify_cost_sync_state.last_cost_sync_at),
       last_fee_sync_at = EXCLUDED.last_fee_sync_at, error = EXCLUDED.error, checked_at = NOW()`,
    [clientId, scopes, scopes ? out.missingScopes : null, out.variants, out.withCost, out.feesChecked, out.error ?? null]
  ).catch((err) => console.error('[shopify-costs] state save failed', (err as Error).message))
  return out
}

/** The scheduled job. Stores without Kado app credentials (IKO today) are skipped. */
export async function runShopifyCostSync(): Promise<CostSyncResult[]> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT ci.client_id FROM client_integrations ci JOIN clients c ON c.id = ci.client_id
     WHERE ci.platform = 'shopify' AND NOT c.is_demo AND (ci.config ? 'admin_api_token' OR ci.config ? 'app_client_secret')`
  )
  const out: CostSyncResult[] = []
  for (const r of rows) out.push(await syncClientCosts(r.client_id))
  const failed = out.filter((r) => r.error)
  if (failed.length && failed.length === out.length) throw new Error(`shopify_costs failed for every store: ${failed.map((r) => r.error).join(' | ')}`)
  return out
}

export interface ScopeHealth {
  stores: number
  /** Stores missing each cost scope. */
  missing: Record<string, number>
  /** ET, for people: "2026-12-14 3:50 AM ET". */
  checkedAt: string | null
}

/** For /health: counts only, no client names (the route is public). */
export async function costScopeHealth(): Promise<ScopeHealth | { error: string }> {
  try {
    const { rows } = await db.query<{ missing_scopes: string[] | null; checked_at: Date }>(
      `SELECT missing_scopes, checked_at FROM shopify_cost_sync_state`
    )
    const missing: Record<string, number> = {}
    for (const r of rows) for (const s of r.missing_scopes ?? []) missing[s] = (missing[s] ?? 0) + 1
    const last = rows.map((r) => new Date(r.checked_at).getTime()).sort((a, b) => b - a)[0]
    return { stores: rows.length, missing, checkedAt: last ? `${etDateOf(new Date(last))} ${formatEtTime(new Date(last))}` : null }
  } catch {
    return { error: 'cost scope state unavailable' }
  }
}
