import { db } from '../db'
import { FastifyInstance } from 'fastify'
import { parse } from 'csv-parse/sync'
import { recordPurchase, recordRefund } from '../lib/attribution'
import { normalizePhone, phoneCustomerKey } from '../lib/customerKey'

const MAX_ERRORS_RETURNED = 20

// Shopify's order export puts one row per LINE ITEM, not per order — a 3-item
// order is 3 rows, and only the first row of each group carries the order-level
// fields (Email, Total, Created at, Financial Status, Id); the rest are blank
// there. Grouping by "Name" (the human order number, e.g. "#1001") and taking
// whichever row in the group actually has each field reconstructs one row per
// order, matching what routes/webhooks/shopify.ts sees from a live order.
interface OrderAgg {
  id: string
  name: string
  email: string
  phone: string
  total: string
  currency: string
  financialStatus: string
  cancelledAt: string
  refundedAmount: string
  createdAt: string
}

function groupOrders(rows: Record<string, string>[]): Map<string, OrderAgg> {
  const orders = new Map<string, OrderAgg>()
  for (const row of rows) {
    const name = row['Name']?.trim()
    if (!name) continue
    let order = orders.get(name)
    if (!order) {
      order = { id: '', name, email: '', phone: '', total: '', currency: '', financialStatus: '', cancelledAt: '', refundedAmount: '', createdAt: '' }
      orders.set(name, order)
    }
    if (row['Id']?.trim()) order.id = row['Id'].trim()
    if (row['Email']?.trim()) order.email = row['Email'].trim()
    // Order-level phone first, then the billing/shipping address phones.
    for (const col of ['Phone', 'Billing Phone', 'Shipping Phone']) {
      if (!order.phone && row[col]?.trim()) order.phone = row[col].trim()
    }
    if (row['Total']?.trim()) order.total = row['Total'].trim()
    if (row['Currency']?.trim()) order.currency = row['Currency'].trim()
    if (row['Financial Status']?.trim()) order.financialStatus = row['Financial Status'].trim()
    if (row['Cancelled at']?.trim()) order.cancelledAt = row['Cancelled at'].trim()
    if (row['Refunded Amount']?.trim()) order.refundedAmount = row['Refunded Amount'].trim()
    if (row['Created at']?.trim()) order.createdAt = row['Created at'].trim()
  }
  return orders
}

export async function shopifyImportRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string } }>('/clients/:id/shopify-import', async (req, reply) => {
    const { id: clientId } = req.params

    const file = await req.file()
    if (!file) return reply.code(400).send({ error: 'No file uploaded' })
    if (!file.filename.toLowerCase().endsWith('.csv')) {
      return reply.code(400).send({ error: 'Expected a .csv file — export orders from Shopify Admin → Orders → Export' })
    }
    const buffer = await file.toBuffer()

    let rawRows: Record<string, string>[]
    try {
      rawRows = parse(buffer, { columns: true, skip_empty_lines: true, relax_column_count: true, bom: true })
    } catch (err) {
      return reply.code(400).send({ error: `Could not read this CSV: ${(err as Error).message}` })
    }
    if (rawRows.length === 0 || !('Name' in rawRows[0])) {
      return reply.code(400).send({
        error: 'This doesn\'t look like a Shopify order export — expected a "Name" column. Use Shopify Admin → Orders → Export.',
      })
    }

    const orders = groupOrders(rawRows)

    let imported = 0
    let skipped = 0
    let refundsApplied = 0
    const errors: string[] = []

    for (const order of orders.values()) {
      try {
        const status = order.financialStatus.toLowerCase()
        const importOrderId = order.id || order.name.replace(/^#/, '')
        // 2026-12-08: re-importing an export now catches refunds on orders Kado
        // already has (e.g. a store whose refund webhook was never set up).
        if (status === 'refunded' || status === 'partially_refunded') {
          const { rows: known } = await db.query<{ gross: string }>(
            `SELECT COALESCE(gross_revenue, revenue) AS gross FROM purchases WHERE client_id = $1 AND order_id = $2`,
            [clientId, importOrderId]
          )
          if (known[0]) {
            const refunded =
              status === 'refunded' ? parseFloat(known[0].gross) : parseFloat(order.refundedAmount) || 0
            if (refunded > 0) {
              await recordRefund(clientId, importOrderId, refunded, status === 'refunded' ? null : order.currency || undefined, {
                cumulative: true,
              })
              refundsApplied++
            }
            skipped++
            continue
          }
        }
        // Cancelled, voided, or fully refunded orders carry no net revenue — same
        // "skip, don't record a zero" rule the live webhook already applies.
        if (order.cancelledAt || status === 'voided' || status === 'refunded') {
          skipped++
          continue
        }
        // Phone-only orders count too, under the same "phone:+1..." key the live
        // webhook uses (lib/customerKey.ts).
        const customerKey = order.email || phoneCustomerKey(order.phone)
        if (!customerKey) {
          skipped++
          continue
        }
        const total = parseFloat(order.total)
        if (!total) {
          skipped++
          continue
        }
        // Prefer Shopify's numeric order Id (same value the live webhook uses as
        // order_id) so a date range that overlaps with when the webhook went live
        // can never double-import the same order; the "#1001" Name is a fallback
        // for older exports that omit the Id column.
        const orderId = order.id || order.name.replace(/^#/, '')

        // Shopify's export gives this as a local-timezone-offset ISO string (e.g.
        // "2026-05-01 14:32:10 -0400") — the Date constructor parses that offset
        // correctly, no separate timezone handling needed. Falls back to import
        // time only if the column's missing/unparseable, matching the old behavior.
        const createdAt = order.createdAt ? new Date(order.createdAt) : null
        const purchasedAt = createdAt && !isNaN(createdAt.getTime()) ? createdAt : null

        const wasNew = await recordPurchase(clientId, {
          email: customerKey,
          phone: normalizePhone(order.phone),
          revenue: total,
          product: null,
          order_id: orderId,
          processor: 'shopify',
          currency: order.currency || null,
          purchased_at: purchasedAt,
        })
        if (wasNew) imported++
        else skipped++

        // Partial refund — deduct just the refunded portion. A full refund was
        // already skipped above via Financial Status, so this only ever fires for
        // "partially_refunded".
        const refundAmount = parseFloat(order.refundedAmount)
        if (wasNew && refundAmount > 0) {
          await recordRefund(clientId, orderId, refundAmount, order.currency || undefined, { cumulative: true })
          refundsApplied++
        }
      } catch (err) {
        if (errors.length < MAX_ERRORS_RETURNED) {
          errors.push(`${order.name}: ${(err as Error).message}`)
        }
      }
    }

    return reply.send({
      ordersInFile: orders.size,
      imported,
      skipped,
      refundsApplied,
      errors,
    })
  })
}
