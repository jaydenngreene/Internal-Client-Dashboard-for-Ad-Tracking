import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import * as crypto from 'crypto'
import { db } from '../../db'
import { recordPurchase, recordRefund } from '../../lib/attribution'
import { normalizePhone, phoneCustomerKey } from '../../lib/customerKey'
import { ShopifyOrderMoney, ShopifyRefundLine, shopifyRefundNetReduction, shopifySalesBreakdown } from '../../lib/metrics/storeRevenue'
import { saveWebhookOrderLines } from '../../lib/costs/lineItems'

interface ShopifyOrder extends ShopifyOrderMoney {
  id: number
  email: string | null
  phone: string | null
  total_price: string
  subtotal_price: string
  total_tax: string
  currency: string
  financial_status: string
  fulfillment_status: string | null
  cancel_reason: string | null
  cancelled_at: string | null
  created_at: string
  landing_site: string | null
  referring_site: string | null
  source_name: string | null
  note: string | null
  tags: string
  customer: {
    id: number
    email: string | null
    phone: string | null
    first_name: string
    last_name: string
  } | null
  billing_address: { phone: string | null } | null
  shipping_address: { phone: string | null } | null
  line_items: Array<{
    id: number
    title: string
    quantity: number
    price: string
    variant_title: string | null
    gift_card?: boolean
    // Real costs per product (fix/costs): every line is saved to order_line_items.
    product_id?: number | null
    variant_id?: number | null
    sku?: string | null
    total_discount?: string | null
    discount_allocations?: Array<{ amount?: string | null }> | null
  }>
  refunds: Array<{
    id: number
    created_at: string
    transactions: Array<{ amount: string }>
  }>
}

interface ShopifyRefund {
  id: number
  order_id: number
  created_at: string
  refund_line_items?: ShopifyRefundLine[]
  transactions: Array<{
    id: number
    amount: string
    kind: string
    status: string
    currency?: string
  }>
}

async function getWebhookSecret(clientId: string): Promise<string | null> {
  const { rows } = await db.query(
    `SELECT config->>'webhook_secret' AS secret
     FROM client_integrations
     WHERE client_id = $1 AND platform = 'shopify'`,
    [clientId]
  )
  return rows[0]?.secret ?? null
}

export function verifyShopifyHmac(rawBody: Buffer, hmacHeader: string, secret: string): boolean {
  const computed = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('base64')
  try {
    return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(hmacHeader))
  } catch {
    return false
  }
}

export async function shopifyWebhookRoutes(app: FastifyInstance) {
  // Disable body parsing for these routes — we need the raw body for HMAC verification
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (_req, body, done) => done(null, body)
  )

  // 2026-12-08: remember when each webhook last arrived and how Kado answered
  // (401 = wrong signing secret), so a misconfigured webhook is visible.
  app.addHook('onResponse', async (req, reply) => {
    const m = /^\/webhooks\/shopify\/([0-9a-f-]{36})\/([a-z]+)/i.exec(req.url)
    if (!m) return
    await db
      .query(
        `INSERT INTO webhook_receipts (client_id, source, topic, last_status)
         SELECT $1, 'shopify', $2, $3 WHERE EXISTS (SELECT 1 FROM clients WHERE id = $1)
         ON CONFLICT (client_id, source, topic) DO UPDATE
           SET last_status = EXCLUDED.last_status, last_received_at = NOW(), received_count = webhook_receipts.received_count + 1`,
        [m[1], m[2], reply.statusCode]
      )
      .catch(() => {})
  })

  // orders/create — new purchase
  app.post(
    '/webhooks/shopify/:client_id/orders',
    async (req: FastifyRequest<{ Params: { client_id: string } }>, reply: FastifyReply) => {
      const { client_id } = req.params
      const rawBody = req.body as Buffer
      const hmacHeader = req.headers['x-shopify-hmac-sha256'] as string
      const topic = req.headers['x-shopify-topic'] as string

      const secret = await getWebhookSecret(client_id)
      if (secret && hmacHeader) {
        if (!verifyShopifyHmac(rawBody, hmacHeader, secret)) {
          return reply.code(401).send({ error: 'Invalid signature' })
        }
      }

      const order: ShopifyOrder = JSON.parse(rawBody.toString())

      // Skip cancelled or refunded orders
      if (order.cancelled_at || order.cancel_reason) {
        return reply.code(200).send({ received: true, skipped: 'cancelled' })
      }

      // Phone-only checkouts (no email) used to be skipped. They're now recorded
      // under a stand-in "phone:+1..." customer key (lib/customerKey.ts), so they
      // count toward revenue/orders and can still be attributed (Shopify's own
      // landing_site, or a checkout identify() that sent the same phone).
      const rawPhone =
        order.phone ?? order.customer?.phone ?? order.billing_address?.phone ?? order.shipping_address?.phone ?? null
      const phone = normalizePhone(rawPhone)
      const email = order.email || order.customer?.email || phoneCustomerKey(rawPhone)
      if (!email) return reply.code(200).send({ received: true, skipped: 'no_email_or_phone' })

      const revenue = parseFloat(order.total_price)
      const productName = order.line_items?.[0]?.title ?? null
      const orderId = String(order.id)

      await recordPurchase(client_id, {
        email,
        phone,
        revenue,
        product: productName,
        order_id: orderId,
        processor: 'shopify',
        currency: order.currency,
        landing_site: order.landing_site,
        source_name: order.source_name,
        referring_site: order.referring_site,
        // Revenue stays total_price; net sales sits beside it (METRICS_REVENUE_BASIS).
        sales: shopifySalesBreakdown(order),
      })
      // Every line of the order (fix/costs), keyed on the Shopify line id, so a
      // webhook retry updates in place. purchases.product above is unchanged.
      // Never fails the webhook.
      await saveWebhookOrderLines(client_id, orderId, order.line_items)

      return reply.code(200).send({ received: true })
    }
  )

  // checkouts/create (2026-12-08) — every checkout Shopify starts, abandoned
  // or not. Shopify's checkout pages run outside the site pixel, so this is
  // the only reliable "Checkout initiated" count. Set up per store in Shopify
  // admin: Settings > Notifications > Webhooks > "Checkout creation".
  app.post(
    '/webhooks/shopify/:client_id/checkouts',
    async (req: FastifyRequest<{ Params: { client_id: string } }>, reply: FastifyReply) => {
      const { client_id } = req.params
      const rawBody = req.body as Buffer
      const hmacHeader = req.headers['x-shopify-hmac-sha256'] as string

      const secret = await getWebhookSecret(client_id)
      if (secret && hmacHeader) {
        if (!verifyShopifyHmac(rawBody, hmacHeader, secret)) {
          return reply.code(401).send({ error: 'Invalid signature' })
        }
      }

      const checkout = JSON.parse(rawBody.toString()) as {
        token?: string
        id?: number
        email?: string | null
        total_price?: string
        created_at?: string
      }
      const token = checkout.token ?? (checkout.id != null ? String(checkout.id) : null)
      if (!token) return reply.code(200).send({ received: true })
      const createdAt = checkout.created_at ? new Date(checkout.created_at) : new Date()
      await db
        .query(
          `INSERT INTO shopify_checkouts (client_id, checkout_token, email, total, created_at)
           SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM clients WHERE id = $1)
           ON CONFLICT (client_id, checkout_token) DO NOTHING`,
          [
            client_id,
            token,
            checkout.email?.toLowerCase() ?? null,
            checkout.total_price ? parseFloat(checkout.total_price) : null,
            isNaN(createdAt.getTime()) ? new Date() : createdAt,
          ]
        )
        .catch((err) => req.log.error(err, 'shopify checkout insert failed'))
      return reply.code(200).send({ received: true })
    }
  )

  // refunds/create — deduct revenue from attribution
  app.post(
    '/webhooks/shopify/:client_id/refunds',
    async (req: FastifyRequest<{ Params: { client_id: string } }>, reply: FastifyReply) => {
      const { client_id } = req.params
      const rawBody = req.body as Buffer
      const hmacHeader = req.headers['x-shopify-hmac-sha256'] as string

      const secret = await getWebhookSecret(client_id)
      if (secret && hmacHeader) {
        if (!verifyShopifyHmac(rawBody, hmacHeader, secret)) {
          return reply.code(401).send({ error: 'Invalid signature' })
        }
      }

      const refund: ShopifyRefund = JSON.parse(rawBody.toString())
      const orderId = String(refund.order_id)
      const refundTransactions = refund.transactions.filter((t) => t.status === 'success' && t.kind === 'refund')
      const refundAmount = refundTransactions.reduce((sum, t) => sum + parseFloat(t.amount), 0)

      const { rows: taxRows } = await db.query<{ taxes_included: boolean | null }>(
        `SELECT taxes_included FROM purchases WHERE client_id = $1 AND order_id = $2`,
        [client_id, orderId]
      )
      const netReduction = shopifyRefundNetReduction(refund.refund_line_items, taxRows[0]?.taxes_included === true)
      await recordRefund(client_id, orderId, refundAmount, refundTransactions[0]?.currency, {
        refundKey: `shopify:${refund.id}`,
        netReduction,
      })

      return reply.code(200).send({ received: true })
    }
  )
}
