import { db } from '../../db'
import { etDateOf } from '../metrics/etDate'
import { normalizeTitle, normalizeVariant } from './lineCost'
import { refreshLineCosts } from './sync'

// Manual cost by product title (2026-12-15, fix/costs-2, migration 163).
// For order lines with no Shopify product id (the product was deleted or
// remade), so there is no current Shopify cost to read. Settings lists every
// such title with its units and sales; a cost typed there applies to those
// lines as cost_source 'manual_title' (after the cost at sale and the
// current variant cost, before the COGS %). Matched case and whitespace
// insensitive. A cost for the whole title (variant '') covers every variant;
// a cost for one variant wins over it. Team only.

export interface TitleCostVariant {
  variantTitle: string | null
  units: number
  sales: number
  /** Manual cost saved for this exact variant. */
  unitCost: number | null
}

export interface TitleCostRow {
  title: string
  units: number
  /** Gross: price x quantity, before discounts. */
  sales: number
  /** ET dates. */
  firstSold: string | null
  lastSold: string | null
  /** Manual cost for the whole title (every variant). */
  unitCost: number | null
  updatedAt: string | null
  variants: TitleCostVariant[]
}

interface LineAgg {
  title: string | null
  variant_title: string | null
  units: string | number
  sales: string | number
  first_sold: Date | null
  last_sold: Date | null
}
interface SavedCost {
  title: string
  variant_title: string | null
  unit_cost: string | number
  updated_at: Date | null
}

const n = (v: unknown) => {
  const x = typeof v === 'number' ? v : parseFloat(String(v ?? ''))
  return Number.isFinite(x) ? x : 0
}
const r2 = (v: number) => Math.round(v * 100) / 100

/** Pure: lines with no product id plus saved costs, by normalized title, most sales first. */
export function buildTitleCostRows(lines: LineAgg[], saved: SavedCost[]): TitleCostRow[] {
  const byTitle = new Map<string, TitleCostRow>()
  const get = (title: string) => {
    const k = normalizeTitle(title)
    let row = byTitle.get(k)
    if (!row) {
      row = { title: title.replace(/[ \t\n\r\f\v]+/g, ' ').trim(), units: 0, sales: 0, firstSold: null, lastSold: null, unitCost: null, updatedAt: null, variants: [] }
      byTitle.set(k, row)
    }
    return row
  }
  const variant = (row: TitleCostRow, vt: string | null) => {
    const k = normalizeVariant(vt)
    let v = row.variants.find((x) => normalizeVariant(x.variantTitle) === k)
    if (!v) {
      v = { variantTitle: k ? vt : null, units: 0, sales: 0, unitCost: null }
      row.variants.push(v)
    }
    return v
  }
  for (const l of lines) {
    if (!normalizeTitle(l.title)) continue
    const row = get(l.title as string)
    const units = n(l.units)
    const sales = n(l.sales)
    row.units += units
    row.sales += sales
    const first = l.first_sold ? etDateOf(new Date(l.first_sold)) : null
    const last = l.last_sold ? etDateOf(new Date(l.last_sold)) : null
    if (first && (!row.firstSold || first < row.firstSold)) row.firstSold = first
    if (last && (!row.lastSold || last > row.lastSold)) row.lastSold = last
    const v = variant(row, l.variant_title)
    v.units += units
    v.sales += sales
  }
  for (const s of saved) {
    const row = get(s.title)
    if (!normalizeVariant(s.variant_title)) {
      row.unitCost = n(s.unit_cost)
      row.updatedAt = s.updated_at ? new Date(s.updated_at).toISOString() : null
    } else variant(row, s.variant_title).unitCost = n(s.unit_cost)
  }
  const out = [...byTitle.values()]
  for (const r of out) {
    r.sales = r2(r.sales)
    for (const v of r.variants) v.sales = r2(v.sales)
    r.variants.sort((a, b) => b.sales - a.sales || (a.variantTitle ?? '').localeCompare(b.variantTitle ?? ''))
  }
  return out.sort((a, b) => b.sales - a.sales || a.title.localeCompare(b.title))
}

/** Every title sold with no Shopify product id (all saved history), with any manual cost. */
export async function listTitleCosts(clientId: string): Promise<TitleCostRow[]> {
  const [lines, saved] = await Promise.all([
    db.query<LineAgg>(
      `SELECT MIN(l.title) AS title, MIN(l.variant_title) AS variant_title, SUM(l.quantity) AS units,
              SUM(l.unit_price * l.quantity) AS sales, MIN(l.purchased_at) AS first_sold, MAX(l.purchased_at) AS last_sold
       FROM order_line_items l JOIN purchases p ON p.id = l.purchase_id
       WHERE l.client_id = $1 AND l.product_id IS NULL AND NOT l.gift_card AND NOT p.refunded
       GROUP BY kado_title_key(l.title), kado_variant_key(l.variant_title)`,
      [clientId]
    ),
    db.query<SavedCost>(`SELECT title, variant_title, unit_cost, updated_at FROM client_title_costs WHERE client_id = $1`, [clientId]),
  ])
  return buildTitleCostRows(lines.rows, saved.rows)
}

export interface TitleCostInput {
  title: string
  variantTitle: string | null
  /** null removes the saved cost. */
  unitCost: number | null
}

export const MAX_TITLE_COST = 100_000

/** Pure: validate a PUT body. */
export function validateTitleCost(body: unknown): { value: TitleCostInput } | { errors: string[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { errors: ['Body must be an object'] }
  const b = body as Record<string, unknown>
  const errors: string[] = []
  for (const k of Object.keys(b)) if (!['title', 'variantTitle', 'unitCost'].includes(k)) errors.push(`Unknown field: ${k}`)
  const title = typeof b.title === 'string' ? b.title : ''
  if (!normalizeTitle(title) || title.length > 500) errors.push('title must be a product title (up to 500 characters)')
  let variantTitle: string | null = null
  if (b.variantTitle !== undefined && b.variantTitle !== null) {
    if (typeof b.variantTitle !== 'string' || b.variantTitle.length > 500) errors.push('variantTitle must be text or null')
    else variantTitle = normalizeVariant(b.variantTitle) ? b.variantTitle : null
  }
  let unitCost: number | null = null
  if (b.unitCost !== null && b.unitCost !== '' && b.unitCost !== undefined) {
    const c = typeof b.unitCost === 'number' ? b.unitCost : parseFloat(String(b.unitCost))
    if (!Number.isFinite(c) || c < 0 || c > MAX_TITLE_COST) errors.push(`unitCost must be a number from 0 to ${MAX_TITLE_COST}, or null to remove it`)
    else unitCost = Math.round(c * 10000) / 10000
  } else if (b.unitCost === undefined) errors.push('unitCost is required (null removes the cost)')
  return errors.length ? { errors } : { value: { title: title.trim(), variantTitle, unitCost } }
}

/** Save (or remove) one manual cost, then re-resolve the client's line costs. Returns the lines changed. */
export async function saveTitleCost(clientId: string, v: TitleCostInput, userId: string | null): Promise<number> {
  if (v.unitCost === null) {
    await db.query(
      `DELETE FROM client_title_costs WHERE client_id = $1 AND title_key = kado_title_key($2) AND variant_key = kado_variant_key($3)`,
      [clientId, v.title, v.variantTitle]
    )
  } else {
    await db.query(
      `INSERT INTO client_title_costs (client_id, title, variant_title, unit_cost, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (client_id, title_key, variant_key) DO UPDATE SET
         title = EXCLUDED.title, variant_title = EXCLUDED.variant_title, unit_cost = EXCLUDED.unit_cost,
         updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [clientId, v.title, v.variantTitle, v.unitCost, userId]
    )
  }
  return refreshLineCosts(clientId)
}
