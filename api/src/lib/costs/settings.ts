import { db } from '../../db'
import { parseAgencyFee, type AgencyFeeSettings } from './agencyFee'
import { fulfillmentMode, type FulfillmentMode } from './math'

// Cost settings beyond the margin % (2026-12-14, fix/costs): fulfillment per
// item and the agency fee. Saved with PATCH /clients/:id/costs (admins, like
// the margins). The agency fee is internal profit only.

export interface CostSettingsView {
  /** The user's own company (oko): no agency fee, left out of agency and GCG revenue reports. */
  internalBrand: boolean
  fulfillmentCostFlat: number | null
  fulfillmentCostPerItem: number | null
  fulfillmentMode: FulfillmentMode
  agencyFee: AgencyFeeSettings
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = parseFloat(String(v))
  return Number.isFinite(n) ? n : null
}

export async function getCostSettingsView(clientId: string): Promise<CostSettingsView | null> {
  const { rows } = await db.query<Record<string, string | null>>(
    `SELECT fulfillment_cost_flat, fulfillment_cost_per_item, agency_fee_type, agency_rev_share_pct, agency_rev_share_base, agency_retainer_monthly, internal_brand
     FROM clients WHERE id = $1`,
    [clientId]
  )
  const r = rows[0] as Record<string, string | boolean | null> | undefined
  if (!r) return null
  const flat = num(r.fulfillment_cost_flat)
  const perItem = num(r.fulfillment_cost_per_item)
  return {
    internalBrand: r.internal_brand === true,
    fulfillmentCostFlat: flat,
    fulfillmentCostPerItem: perItem,
    fulfillmentMode: fulfillmentMode({ fulfillmentFlat: flat, fulfillmentPerItem: perItem }),
    agencyFee: parseAgencyFee(r as Parameters<typeof parseAgencyFee>[0]),
  }
}

export async function getAgencyFeeSettings(clientId: string): Promise<AgencyFeeSettings> {
  const { rows } = await db.query(
    `SELECT agency_fee_type, agency_rev_share_pct, agency_rev_share_base, agency_retainer_monthly, internal_brand FROM clients WHERE id = $1`,
    [clientId]
  )
  return parseAgencyFee(rows[0])
}

/** The columns PATCH may set, with their checks. */
const FIELDS = {
  fulfillment_cost_per_item: { kind: 'money', max: 10_000 },
  agency_fee_type: { kind: 'enum', values: ['none', 'rev_share', 'retainer', 'both'] },
  agency_rev_share_pct: { kind: 'percent', max: 100 },
  agency_rev_share_base: { kind: 'enum', values: ['gross', 'net'] },
  agency_retainer_monthly: { kind: 'money', max: 10_000_000 },
  internal_brand: { kind: 'boolean' },
} as const

/** The agency fee columns: ignored (not saved) for an internal brand. */
export const AGENCY_FEE_FIELDS: readonly CostField[] = ['agency_fee_type', 'agency_rev_share_pct', 'agency_rev_share_base', 'agency_retainer_monthly']
export type CostField = keyof typeof FIELDS

/** Pure: validate a PATCH body. Unknown keys are refused; null clears a number. */
export type CostValue = string | number | boolean | null

export function validateCostPatch(body: unknown): { values: Partial<Record<CostField, CostValue>> } | { errors: string[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { errors: ['Body must be an object'] }
  const errors: string[] = []
  const values: Partial<Record<CostField, CostValue>> = {}
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (!(k in FIELDS)) {
      errors.push(`Unknown setting: ${k}`)
      continue
    }
    const f = FIELDS[k as CostField]
    if (f.kind === 'boolean') {
      if (typeof v !== 'boolean') errors.push(`${k} must be true or false`)
      else values[k as CostField] = v
      continue
    }
    if (f.kind === 'enum') {
      if (typeof v !== 'string' || !(f.values as readonly string[]).includes(v)) errors.push(`${k} must be one of ${f.values.join(', ')}`)
      else values[k as CostField] = v
      continue
    }
    if (v === null || v === '') {
      values[k as CostField] = null
      continue
    }
    const n = typeof v === 'number' ? v : parseFloat(String(v))
    if (!Number.isFinite(n) || n < 0 || n > f.max) errors.push(`${k} must be a number from 0 to ${f.max}`)
    else values[k as CostField] = n
  }
  return errors.length ? { errors } : { values }
}

/**
 * Pure: what to save. An internal brand (already, or being set by this
 * patch) gets no agency fee: those fields are dropped and listed as ignored.
 */
export function costPatchToSave(values: Partial<Record<CostField, CostValue>>, currentlyInternal: boolean): { values: Partial<Record<CostField, CostValue>>; ignored: CostField[] } {
  const internal = values.internal_brand === undefined ? currentlyInternal : values.internal_brand === true
  if (!internal) return { values, ignored: [] }
  const out: Partial<Record<CostField, CostValue>> = {}
  const ignored: CostField[] = []
  for (const [k, v] of Object.entries(values) as Array<[CostField, CostValue]>) {
    if (AGENCY_FEE_FIELDS.includes(k)) ignored.push(k)
    else out[k] = v
  }
  return { values: out, ignored }
}

export async function saveCostSettings(clientId: string, values: Partial<Record<CostField, CostValue>>): Promise<void> {
  const keys = Object.keys(values) as CostField[]
  if (!keys.length) return
  // Column names come from FIELDS only (validated above), never from the request.
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ')
  await db.query(`UPDATE clients SET ${sets} WHERE id = $1`, [clientId, ...keys.map((k) => values[k])])
}
