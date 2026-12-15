import { FastifyInstance } from 'fastify'
import { db } from '../db'
import { getRulebookTarget } from '../lib/rulebook/target'
import { isEtDate } from '../lib/metrics/etDate'
import { settledWindow } from '../lib/metrics/windows'
import { loadCostSettings, loadOrderCostRows } from '../lib/costs/breakEven'
import { computeGuide } from '../lib/costs/guide'
import { getInternalProfit } from '../lib/costs/internalProfit'
import { costPatchToSave, getAgencyFeeSettings, getCostSettingsView, saveCostSettings, validateCostPatch } from '../lib/costs/settings'
import { listTitleCosts, saveTitleCost, validateTitleCost } from '../lib/costs/titleCosts'
import { missingScopeText } from '../lib/costs/shopifyAdmin'
import { defaultRange } from './reports'

// Real costs per product (2026-12-14, fix/costs). Team-facing dashboard
// routes only (login + client ownership, lib/ownership.ts). Nothing here is
// ever part of publicShare, the report email or a client draft.
//   GET   /clients/:id/costs              fulfillment, agency fee, Shopify scopes, break-even guide
//   PATCH /clients/:id/costs              fulfillment_cost_per_item and the agency fee (admins, like the margins)
//   GET   /clients/:id/real-profit        internal profit for a date range (agency fee included)
//   GET   /clients/:id/title-costs        (fix/costs-2) titles sold with no Shopify product id, units, sales, manual cost
//   PUT   /clients/:id/title-costs        set or remove (unitCost null) one manual cost by title (admins)
// An internal brand (clients.internal_brand) has no agency fee: the fee fields
// are ignored on PATCH and the guide shows none.
export async function costRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/clients/:id/costs', async (req, reply) => {
    const view = await getCostSettingsView(req.params.id)
    if (!view) return reply.code(404).send({ error: 'Not found' })
    const w = settledWindow(30)
    const [target, rows, settings, agency, state] = await Promise.all([
      getRulebookTarget(req.params.id),
      loadOrderCostRows(req.params.id, w),
      loadCostSettings(req.params.id),
      getAgencyFeeSettings(req.params.id),
      db.query<{ missing_scopes: string[] | null; checked_at: Date }>(
        `SELECT missing_scopes, checked_at FROM shopify_cost_sync_state WHERE client_id = $1`,
        [req.params.id]
      ),
    ])
    const guide = computeGuide({
      breakEven: target.breakEvenRoas,
      breakEvenSource: target.breakEvenSource ?? (target.breakEvenKnown ? 'margins' : 'unknown'),
      rows,
      settings,
      agency,
      window: w,
      unitsCostedPct: target.breakEvenDetail?.unitsCostedPct ?? null,
      unitsEstimatedPct: target.breakEvenDetail?.unitsEstimatedPct ?? null,
      unitsManualPct: target.breakEvenDetail?.unitsManualPct ?? null,
      internalBrand: view.internalBrand,
    })
    const missing = state.rows[0]?.missing_scopes ?? null
    return reply.send({
      settings: view,
      breakEvenDetail: target.breakEvenDetail ?? null,
      guide,
      shopifyScopes: { checked: !!state.rows[0], missing: missing ?? [], text: missing ? missingScopeText(missing) : null },
    })
  })

  app.patch<{ Params: { id: string }; Body: unknown }>('/clients/:id/costs', async (req, reply) => {
    const { rows } = await db.query<{ internal_brand: boolean }>(`SELECT internal_brand FROM clients WHERE id = $1`, [req.params.id])
    if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
    const v = validateCostPatch(req.body)
    if ('errors' in v) return reply.code(400).send({ error: v.errors.join('; '), errors: v.errors })
    const save = costPatchToSave(v.values, rows[0].internal_brand === true)
    await saveCostSettings(req.params.id, save.values)
    req.auditDetails = Object.keys(save.values).join(', ')
    return reply.send({ settings: await getCostSettingsView(req.params.id), ...(save.ignored.length ? { ignored: save.ignored } : {}) })
  })

  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>('/clients/:id/real-profit', async (req, reply) => {
    const { from, to } = defaultRange(req.query.from, req.query.to)
    if (!isEtDate(from) || !isEtDate(to) || from > to) return reply.code(400).send({ error: 'from and to must be YYYY-MM-DD, from on or before to' })
    return reply.send(await getInternalProfit(req.params.id, from, to))
  })

  app.get<{ Params: { id: string } }>('/clients/:id/title-costs', async (req, reply) => {
    const { rows } = await db.query(`SELECT 1 FROM clients WHERE id = $1`, [req.params.id])
    if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
    return reply.send({ titles: await listTitleCosts(req.params.id) })
  })

  app.put<{ Params: { id: string }; Body: unknown }>('/clients/:id/title-costs', async (req, reply) => {
    const { rows } = await db.query(`SELECT 1 FROM clients WHERE id = $1`, [req.params.id])
    if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
    const v = validateTitleCost(req.body)
    if ('errors' in v) return reply.code(400).send({ error: v.errors.join('; '), errors: v.errors })
    const linesUpdated = await saveTitleCost(req.params.id, v.value, req.userId ?? null)
    req.auditDetails = v.value.unitCost === null ? 'removed a manual title cost' : 'set a manual title cost'
    return reply.send({ linesUpdated, titles: await listTitleCosts(req.params.id) })
  })
}
