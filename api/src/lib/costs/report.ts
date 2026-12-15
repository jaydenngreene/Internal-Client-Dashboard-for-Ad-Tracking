import { db } from '../../db'
import { etDayRangeUtc } from '../metrics/etDate'
import { settledWindow } from '../metrics/windows'
import { getClientBreakEven } from './breakEven'
import { costCoverageText, coveragePcts, type CostSource, type UnitsBySource } from './lineCost'
import { missingCostProducts, pct, type BreakEvenSource, type MissingCostProduct } from './math'
import { missingScopeText } from './shopifyAdmin'

// Real costs in /daily and the morning brief (2026-12-14, fix/costs): which
// break-even the rulebook used (real orders or the margin %), the share of
// units sold with a real Shopify cost, the top products with no cost, and any
// Shopify scope the Kado app is missing. Team-facing only. No agency fee here.
// fix/costs-2: units are split by where their cost came from (cost at sale,
// "estimated from current cost", manual cost by title, COGS %).

export interface BreakEvenInfo {
  roas: number | null
  source: BreakEvenSource
  orders: number
  unitsCostedPct: number | null
  ordersWithActualFeePct: number | null
  reason: string | null
}

export interface CostCoverage {
  units: UnitsBySource
  unitsAtSalePct: number | null
  unitsEstimatedPct: number | null
  unitsManualPct: number | null
  /** "Unit costs: 40% cost at sale, 35% estimated from current cost, ..." or null with no units. */
  text: string | null
}

export interface CostReport {
  breakEven: BreakEvenInfo
  coverage: CostCoverage
  missingCost: { top: MissingCostProduct[]; more: number; totalUnits: number }
  missingScopes: string[]
  /** The Kado Shopify app is connected (false: no app credentials, e.g. IKO). */
  shopifyApp: boolean
  lines: string[]
}

const x = (n: number) => `${n.toFixed(2)}x`

/** Pure: the brief's cost lines. No em dashes (tested). */
export function costLines(r: Omit<CostReport, 'lines'>): string[] {
  const out: string[] = []
  const b = r.breakEven
  if (b.roas !== null && b.source === 'real_orders') {
    out.push(
      `Break-even ${x(b.roas)} from ${b.orders} real orders (last 30 settled days). ` +
        (r.coverage.text ?? `${b.unitsCostedPct ?? 0}% of units sold have a unit cost; the rest use the COGS %.`)
    )
  } else if (b.roas !== null && b.source === 'margins') {
    out.push(`Break-even ${x(b.roas)} from the margin % settings${b.reason ? ` (${b.reason})` : ''}.`)
  }
  // Not on the real-order line above: still say when costs are estimates.
  if (!(b.roas !== null && b.source === 'real_orders') && r.coverage.text && (r.coverage.units.estimated_current > 0 || r.coverage.units.manual_title > 0)) {
    out.push(r.coverage.text)
  }
  if (r.missingCost.top.length) {
    const list = r.missingCost.top.map((p) => `${p.title} ${p.units} unit${p.units === 1 ? '' : 's'} (${p.pct}%)`).join(', ')
    out.push(`No Shopify cost, COGS % used: ${list}${r.missingCost.more ? `, +${r.missingCost.more} more` : ''}.`)
  }
  const scope = r.shopifyApp ? missingScopeText(r.missingScopes) : null
  if (scope) out.push(scope)
  return out
}

/** Pure: units by cost source, with the % and the line people read. */
export function unitsCoverage(rows: Array<{ units: number; source: CostSource | null }>): CostCoverage {
  const units: UnitsBySource = { shopify: 0, estimated_current: 0, manual_title: 0, fallback_pct: 0 }
  for (const r of rows) {
    if (r.units <= 0) continue
    // estimated_product reads the same as estimated_current: "estimated from current cost".
    const src: CostSource | null = r.source === 'estimated_product' ? 'estimated_current' : r.source
    const s = (src && src in units ? src : 'fallback_pct') as keyof UnitsBySource
    units[s] += r.units
  }
  return { units, ...coveragePcts(units), text: costCoverageText(units) }
}

/** A saved rulebook target (rule_evaluations.target), when today's evaluation has one. */
export interface SavedTargetBreakEven {
  breakEvenRoas?: number | null
  breakEvenSource?: BreakEvenSource
  breakEvenDetail?: Omit<BreakEvenInfo, 'roas' | 'source'> | null
}

export async function getCostReport(clientId: string, saved: SavedTargetBreakEven | null = null, now: Date = new Date()): Promise<CostReport> {
  const w = settledWindow(30, now)
  const { start, end } = etDayRangeUtc(w.from, w.to)
  const [units, state, app] = await Promise.all([
    db.query<{ title: string | null; variant_title: string | null; units: string; costed: boolean; cost_source: CostSource }>(
      `SELECT l.title, l.variant_title, SUM(l.quantity) AS units, (l.unit_cost_at_sale IS NOT NULL) AS costed,
              CASE WHEN l.unit_cost_at_sale IS NULL THEN 'fallback_pct' ELSE l.cost_source END AS cost_source
       FROM order_line_items l JOIN purchases p ON p.id = l.purchase_id
       WHERE l.client_id = $1 AND NOT l.gift_card AND NOT p.refunded AND l.purchased_at >= $2 AND l.purchased_at < $3
       GROUP BY l.title, l.variant_title, 4, 5`,
      [clientId, start, end]
    ),
    db.query<{ missing_scopes: string[] | null }>(`SELECT missing_scopes FROM shopify_cost_sync_state WHERE client_id = $1`, [clientId]),
    db.query<{ ok: boolean }>(
      `SELECT (config ? 'admin_api_token' OR config ? 'app_client_secret') AS ok FROM client_integrations WHERE client_id = $1 AND platform = 'shopify'`,
      [clientId]
    ),
  ])
  const rows = units.rows.map((r) => ({ title: r.title, variantTitle: r.variant_title, units: Number(r.units) || 0, costed: r.costed, source: r.cost_source }))
  const coverage = unitsCoverage(rows)
  const totalUnits = rows.reduce((s, r) => s + r.units, 0)
  const costedUnits = rows.filter((r) => r.costed).reduce((s, r) => s + r.units, 0)

  let breakEven: BreakEvenInfo
  if (saved?.breakEvenSource) {
    breakEven = {
      roas: saved.breakEvenRoas ?? null,
      source: saved.breakEvenSource,
      orders: saved.breakEvenDetail?.orders ?? 0,
      unitsCostedPct: saved.breakEvenDetail?.unitsCostedPct ?? pct(costedUnits, totalUnits),
      ordersWithActualFeePct: saved.breakEvenDetail?.ordersWithActualFeePct ?? null,
      reason: saved.breakEvenDetail?.reason ?? null,
    }
  } else {
    const live = await getClientBreakEven(clientId, saved?.breakEvenRoas ?? null, { now })
    breakEven = { roas: live.roas, source: live.source, orders: live.orders, unitsCostedPct: live.unitsCostedPct, ordersWithActualFeePct: live.ordersWithActualFeePct, reason: live.reason }
  }
  const base = {
    breakEven,
    coverage,
    missingCost: { ...missingCostProducts(rows, totalUnits), totalUnits },
    missingScopes: state.rows[0]?.missing_scopes ?? [],
    shopifyApp: app.rows[0]?.ok === true,
  }
  return { ...base, lines: costLines(base) }
}
