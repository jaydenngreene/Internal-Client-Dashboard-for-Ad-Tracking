import { db } from '../db'
import { sendConversionSignals } from './conversionSignals'
import { dispatchEvent } from './outboundWebhooks'
import { convertToBaseCurrency, getClientCurrency } from './currency'
import { parseAdParamsFromLandingSite } from './session'
import { resolveVisitor } from './visitorResolution'
import { normalizePhone, phoneFromKey, realEmail } from './customerKey'
import { recordDecisionAttribution } from './decisionAttribution'
import { SalesBreakdown } from './metrics/storeRevenue'


export interface NormalizedConversion {
  // A real email, or a phone-only buyer's "phone:+1..." stand-in key (lib/customerKey.ts).
  email: string
  // The order's phone number, normalized (+digits), when it has one.
  phone?: string | null
  revenue: number
  product?: string | null
  order_id?: string | null
  processor: string
  // Step 48 — the currency `revenue` was reported in (e.g. Shopify's order
  // currency, Stripe's session currency). Omitted entirely means "already in the
  // client's base currency" (e.g. GoHighLevel's custom webhook schema has no
  // reliable currency field) — no conversion happens, same as today's behavior.
  currency?: string | null
  // The order's real placed-at date. Omitted means "right now" (every live
  // webhook/CAPI call wants that, via the purchased_at DEFAULT NOW()) — only the
  // historical CSV importer sets this, so backfilled orders land on their real
  // date instead of the moment they were uploaded.
  purchased_at?: Date | string | null
  // Shopify order's `landing_site` — attribution fallback when our own session
  // tracking finds nothing for this email (see recordPurchase below).
  landing_site?: string | null
  // Shopify order's `source_name`/`referring_site` - which sales channel the
  // order actually came through ("web" = the real storefront/checkout; other
  // values mean POS, Facebook/Instagram Shop, etc). Purely diagnostic/stored
  // for now (2026-07-28) - an order placed through a non-web channel never
  // loads Shopify's storefront or checkout pages, so no pixel of any kind
  // (ours or Shopify's own Customer Events) ever gets a chance to fire for it,
  // independent of whether that pixel's code is correct or freshly deployed.
  source_name?: string | null
  referring_site?: string | null
  // Net sales breakdown (2026-12-14, migration 127), in the order's currency.
  // Shopify orders carry it; other processors leave it out and reports fall
  // back to revenue.
  sales?: SalesBreakdown | null
}

type AttributionModel = 'first_click' | 'last_click' | 'linear' | 'time_decay' | 'u_shaped'

// Label for orders placed through the Facebook & Instagram sales channel
// (Meta's in-app checkout) that no tracked visit explains: credited to Meta as
// a channel, without a specific campaign or ad. See jobs/shopifyJourney.
export const META_CHANNEL_CAMPAIGN = '(Facebook & Instagram checkout)'

export interface TouchSession {
  id: string
  utm_campaign: string | null
  utm_content: string | null
  utm_source: string | null
  fbclid: string | null
  gclid: string | null
  msclkid: string | null
  started_at: string
}

// 7-day half-life: a touch a week before conversion gets half the credit of one
// on the day of conversion. Weights are normalized to sum to 1 afterward, so the
// half-life value only controls how sharply credit skews toward recency, not the
// absolute scale.
const TIME_DECAY_HALF_LIFE_DAYS = 7

export function timeDecayWeights(sessions: TouchSession[], purchaseTime: Date): number[] {
  const rawWeights = sessions.map((s) => {
    const daysBefore = (purchaseTime.getTime() - new Date(s.started_at).getTime()) / (1000 * 60 * 60 * 24)
    return Math.pow(2, -Math.max(daysBefore, 0) / TIME_DECAY_HALF_LIFE_DAYS)
  })
  const total = rawWeights.reduce((a, b) => a + b, 0)
  return rawWeights.map((w) => w / total)
}

// Standard position-based/U-shaped split: 40% first touch, 40% last touch, the
// remaining 20% divided evenly across whatever touches fall in between. Collapses
// sensibly for 1 touch (100%) and 2 touches (50/50, no middle to split).
export function uShapedWeights(count: number): number[] {
  if (count === 1) return [1]
  if (count === 2) return [0.5, 0.5]
  const middleWeight = 0.2 / (count - 2)
  return Array.from({ length: count }, (_, i) => (i === 0 || i === count - 1 ? 0.4 : middleWeight))
}

// The actual attribution walk-back: given a purchase that's already been
// inserted, tries to find matching ad sessions and, if it does, splits credit,
// rolls revenue into customer_ltv, and fires conversion signals/webhooks.
// Extracted out of recordPurchase (2026-07-25) so the exact same logic can run
// a second time, later, from attemptRetroactiveAttribution below — see that
// function's own comment for why a purchase can legitimately need a second
// attempt. Returns whether attribution succeeded (a session was found).
// Which touches get credit, and how much, under each model. Sessions in time order.
export function splitCredit(
  model: AttributionModel,
  sessionRows: TouchSession[],
  purchaseTime: Date
): Array<{ session: TouchSession; fraction: number }> {
  if (model === 'last_click') return [{ session: sessionRows[sessionRows.length - 1], fraction: 1 }]
  if (model === 'linear') return sessionRows.map((session) => ({ session, fraction: 1 / sessionRows.length }))
  if (model === 'time_decay') {
    const w = timeDecayWeights(sessionRows, purchaseTime)
    return sessionRows.map((session, i) => ({ session, fraction: w[i] }))
  }
  if (model === 'u_shaped') {
    const w = uShapedWeights(sessionRows.length)
    return sessionRows.map((session, i) => ({ session, fraction: w[i] }))
  }
  return [{ session: sessionRows[0], fraction: 1 }]
}

// 2026-12-08: re-split every past purchase's credit under the client's current
// model (changing the model otherwise only affects new orders). The touches
// are rebuilt the same way they were found originally:
// - orders credited from Shopify's records (landing page / customer journey)
//   keep those visits;
// - otherwise the buyer's tracked visits in the 90 days before the order.
// The amount split is the purchase's current attributed total, so refunds
// already taken off stay off. customer_ltv is untouched (it always uses the
// first touch, whatever the model).
export async function recomputeAttributionForClient(clientId: string): Promise<{ purchases: number; changed: number }> {
  const { rows: modelRows } = await db.query<{ attribution_model: AttributionModel }>(
    'SELECT attribution_model FROM clients WHERE id = $1',
    [clientId]
  )
  const model: AttributionModel = modelRows[0]?.attribution_model ?? 'first_click'
  const { rows: purchases } = await db.query<{
    id: string
    email: string
    phone: string | null
    purchased_at: string
    total: string
    revenue: string
    refunded: boolean
    current_model: string
    synthetic_visitor: string | null
  }>(
    `SELECT p.id, p.email, p.phone, p.purchased_at, SUM(a.attributed_revenue) AS total, p.revenue, p.refunded, MIN(a.model) AS current_model,
            MIN(v.id::text) FILTER (WHERE v.anonymous_id LIKE 'shopify-journey:%' OR v.anonymous_id LIKE 'shopify-landing-site:%' OR v.anonymous_id LIKE 'shopify-channel:%') AS synthetic_visitor
     FROM purchases p
     JOIN attributions a ON a.purchase_id = p.id
     JOIN sessions s ON s.id = a.session_id
     JOIN visitors v ON v.id = s.visitor_id
     WHERE p.client_id = $1
     GROUP BY p.id`,
    [clientId]
  )

  let changed = 0
  for (const p of purchases) {
    const purchaseTime = new Date(p.purchased_at)
    let touches: TouchSession[] = []
    if (p.synthetic_visitor) {
      const { rows } = await db.query<TouchSession>(
        `SELECT id, utm_campaign, utm_content, utm_source, fbclid, gclid, msclkid, started_at
         FROM sessions WHERE visitor_id = $1 ORDER BY started_at ASC`,
        [p.synthetic_visitor]
      )
      touches = rows
    } else {
      const { rows: idRows } = await db.query<{ visitor_id: string }>(
        `SELECT visitor_id FROM identities
         WHERE client_id = $1 AND (email = $2 OR ($3::text IS NOT NULL AND phone = $3))
         ORDER BY (email = $2) DESC, identified_at DESC LIMIT 1`,
        [clientId, p.email, p.phone]
      )
      if (idRows.length > 0) {
        const { rows } = await db.query<TouchSession>(
          `SELECT id, utm_campaign, utm_content, utm_source, fbclid, gclid, msclkid, started_at
           FROM sessions WHERE visitor_id = $1
             AND started_at >= $2::timestamptz - INTERVAL '90 days' AND started_at <= $2::timestamptz
           ORDER BY started_at ASC`,
          [idRows[0].visitor_id, purchaseTime]
        )
        touches = rows
      }
    }
    if (touches.length === 0) {
      // Can't rebuild the visits (identity changed since); keep what's there.
      if (p.current_model === model) continue
      const { rows } = await db.query<TouchSession>(
        `SELECT s.id, s.utm_campaign, s.utm_content, s.utm_source, s.fbclid, s.gclid, s.msclkid, s.started_at
         FROM attributions a JOIN sessions s ON s.id = a.session_id WHERE a.purchase_id = $1 ORDER BY s.started_at ASC`,
        [p.id]
      )
      touches = rows
    }

    // The order's current revenue (already net of partial refunds); a fully
    // refunded order keeps whatever is left on its credit.
    const total = p.refunded ? parseFloat(p.total) : parseFloat(p.revenue)
    const split = splitCredit(model, touches, purchaseTime)
    const conn = await db.connect()
    try {
      await conn.query('BEGIN')
      await conn.query(`DELETE FROM attributions WHERE purchase_id = $1`, [p.id])
      for (const { session, fraction } of split) {
        await conn.query(
          `INSERT INTO attributions (client_id, purchase_id, session_id, model, credit_fraction, attributed_revenue)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [clientId, p.id, session.id, model, fraction, total * fraction]
        )
      }
      await conn.query('COMMIT')
      changed++
    } catch (err) {
      await conn.query('ROLLBACK')
      throw err
    } finally {
      conn.release()
    }
  }
  return { purchases: purchases.length, changed }
}

// Split a purchase's revenue across its touches per the client's attribution
// model and roll it into customer_ltv. Shared by live attribution and the
// Shopify customer-journey backfill (lib/../jobs/shopifyJourney).
export async function creditTouches(
  clientId: string,
  purchaseId: string,
  email: string,
  revenue: number,
  purchaseTime: Date,
  sessionRows: TouchSession[],
  opts: { ltvAlreadyCounted?: boolean } = {}
): Promise<AttributionModel> {
  const { rows: clientRows } = await db.query<{ attribution_model: AttributionModel }>(
    'SELECT attribution_model FROM clients WHERE id = $1',
    [clientId]
  )
  const model: AttributionModel = clientRows[0]?.attribution_model ?? 'first_click'

  // Acquisition channel for LTV is always the true first touch, independent of
  // attribution model — the model only changes how revenue credit is split for ROAS.
  const firstSession = sessionRows[0]

  const creditedTouches = splitCredit(model, sessionRows, purchaseTime)

  // ON CONFLICT: two attribution runs for the same order at the same moment
  // (live webhook + retroactive identify) used to double its credit.
  let inserted = 0
  for (const { session, fraction } of creditedTouches) {
    const res = await db.query(
      `INSERT INTO attributions (client_id, purchase_id, session_id, model, credit_fraction, attributed_revenue)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (purchase_id, session_id) DO NOTHING`,
      [clientId, purchaseId, session.id, model, fraction, revenue * fraction]
    )
    inserted += res.rowCount ?? 0
  }
  if (inserted === 0) return model

  if (opts.ltvAlreadyCounted) {
    // The purchase was already in customer_ltv (credited to a non-ad visit);
    // only fill in the acquisition channel.
    await db.query(
      `UPDATE customer_ltv SET
         acquisition_campaign = CASE WHEN acquisition_campaign IS NULL OR acquisition_campaign = '${META_CHANNEL_CAMPAIGN}' THEN $3 ELSE acquisition_campaign END,
         acquisition_ad = CASE WHEN acquisition_campaign IS NULL OR acquisition_campaign = '${META_CHANNEL_CAMPAIGN}' THEN $4 ELSE acquisition_ad END,
         acquisition_source = CASE WHEN acquisition_campaign IS NULL OR acquisition_campaign = '${META_CHANNEL_CAMPAIGN}' THEN $5 ELSE acquisition_source END,
         last_updated = NOW()
       WHERE client_id = $1 AND email = $2`,
      [clientId, email, firstSession.utm_campaign, firstSession.utm_content, firstSession.utm_source]
    )
    return model
  }
  await db.query(
    `INSERT INTO customer_ltv
       (client_id, email, acquisition_campaign, acquisition_ad, acquisition_source, first_purchase_date, revenue_lifetime, purchase_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 1)
     ON CONFLICT (client_id, email)
     DO UPDATE SET
       revenue_lifetime = customer_ltv.revenue_lifetime + EXCLUDED.revenue_lifetime,
       purchase_count   = customer_ltv.purchase_count + 1,
       last_updated     = NOW()`,
    [clientId, email, firstSession.utm_campaign, firstSession.utm_content, firstSession.utm_source, purchaseTime, revenue]
  )
  return model
}

async function attributePurchase(
  clientId: string,
  purchaseId: string,
  email: string,
  revenue: number,
  purchaseTime: Date,
  landingSite: string | null | undefined,
  referringSite: string | null | undefined,
  signal: { originalValue: number; currency: string; orderId: string | null; product: string | null; processor: string },
  phone: string | null = null
): Promise<boolean> {
  // Exact customer-key match first; otherwise any visitor who identified with
  // the same phone number (lets a phone-only checkout match its own browser).
  const { rows: identityRows } = await db.query(
    `SELECT visitor_id FROM identities
     WHERE client_id = $1 AND (email = $2 OR ($3::text IS NOT NULL AND phone = $3))
     ORDER BY (email = $2) DESC, identified_at DESC
     LIMIT 1`,
    [clientId, email, phone]
  )

  let sessionRows: TouchSession[] = []
  if (identityRows.length > 0) {
    const visitorId = identityRows[0].visitor_id
    const { rows } = await db.query<TouchSession>(
      `SELECT id, utm_campaign, utm_content, utm_source, fbclid, gclid, msclkid, started_at
       FROM sessions
       WHERE visitor_id = $1
         AND started_at >= $2::timestamptz - INTERVAL '90 days'
         AND started_at <= $2::timestamptz
       ORDER BY started_at ASC`,
      [visitorId, purchaseTime]
    )
    sessionRows = rows
  }

  // Fallback (2026-07-25): confirmed live that Shopify's checkout Web Pixel
  // sandbox doesn't reliably return the same cookie the storefront pixel set
  // (two separate test orders, different browsers/incognito state, identical
  // stale visitor id both times) — so /track/identify from checkout often
  // links the wrong visitor, leaving real ad-driven orders unattributed even
  // with everything installed correctly. Shopify tracks the customer's actual
  // first landing page itself, independent of any pixel — parsing UTM/click-ids
  // out of that gives a real single-touch attribution when our own tracking
  // came up empty, without depending on the broken cookie hop at all.
  //
  // referring_site fallback (2026-07-28): confirmed live on Nothing But
  // Buckets — a real order (`rusmed6@gmail.com`) had a completely empty
  // landing_site but a full ad-click URL (utm_campaign + fbclid intact)
  // sitting in referring_site instead. Same root shape as the pixel.js
  // document.referrer fix from 07-26 (c709624), one layer over: Shopify
  // itself sometimes puts the ad-click URL in the "referring page" field
  // instead of "landing page." Tried second, only when landing_site has no
  // usable ad signal.
  if (sessionRows.length === 0) {
    const adParams = parseAdParamsFromLandingSite(landingSite) ?? parseAdParamsFromLandingSite(referringSite)
    if (adParams) {
      const fallbackVisitorId = await resolveVisitor({
        clientId,
        anonymousId: `shopify-landing-site:${signal.orderId ?? purchaseId}`,
        ip: null,
        userAgent: null,
      })
      const { rows } = await db.query<TouchSession>(
        `INSERT INTO sessions
           (client_id, visitor_id, fbclid, gclid, ttclid, msclkid, utm_source, utm_medium, utm_campaign, utm_content, utm_term, landing_page, started_at, from_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, true)
         RETURNING id, utm_campaign, utm_content, utm_source, fbclid, gclid, msclkid, started_at`,
        [
          clientId,
          fallbackVisitorId,
          adParams.fbclid ?? null,
          adParams.gclid ?? null,
          adParams.ttclid ?? null,
          adParams.msclkid ?? null,
          adParams.utm_source ?? null,
          adParams.utm_medium ?? null,
          adParams.utm_campaign ?? null,
          adParams.utm_content ?? null,
          adParams.utm_term ?? null,
          adParams.landing_page ?? null,
          purchaseTime,
        ]
      )
      sessionRows = rows
    }
  }

  // No ad-tracked session for this purchase (never visited while the pixel was
  // active, or a phone/referral lead with no web touch at all) - this purchase
  // stays unattributed in every Kado report (Campaigns/Creatives/Funnel/ROAS all
  // key off the attributions table, untouched below), exactly as before. But
  // Meta can still use this as an Advanced-Matching (hashed email only) Purchase
  // signal to build Lookalike Audiences and improve Advantage+ targeting - "who
  // actually becomes a paying customer" is a broader, still-valuable signal than
  // only sending events for sales Kado could trace to a specific ad. Deliberately
  // skipped: attributions/customer_ltv (nothing real to attribute) and the
  // sale.attributed outbound webhook (that event specifically means Kado found a
  // real ad-attributed touch - firing it here would be misleading to anything a
  // client has subscribed to it). This is a side channel to Meta only, not a
  // change to anything Kado itself reports.
  if (sessionRows.length === 0) {
    await sendConversionSignals(clientId, {
      eventType: 'Purchase',
      email,
      phone,
      value: signal.originalValue,
      currency: signal.currency,
      eventTime: purchaseTime,
      eventId: signal.orderId ?? undefined,
    })
    return false // no ad history to attribute (yet)
  }

  const model = await creditTouches(clientId, purchaseId, email, revenue, purchaseTime, sessionRows)

  // Signal the ad platforms using whichever click is most recently "live" for this
  // visitor (the last touch), matching how the platforms' own pixels behave — their
  // click-id cookies get overwritten by the most recent click, not the first one.
  const lastSession = sessionRows[sessionRows.length - 1]
  await sendConversionSignals(clientId, {
    eventType: 'Purchase',
    email,
    phone,
    value: signal.originalValue,
    currency: signal.currency,
    fbclid: lastSession.fbclid,
    gclid: lastSession.gclid,
    msclkid: lastSession.msclkid,
    eventTime: new Date(),
    // Order id as the shared dedup key — a client's own native Meta pixel
    // needs to pass the same value as its Purchase event's eventID for Meta to
    // actually de-dupe against this CAPI call (see SignalPayload.eventId).
    eventId: signal.orderId ?? undefined,
  })

  // Step 29 — notify any of the client's own systems subscribed to this event.
  // Reports the base-currency-converted amount, matching what every internal
  // report now shows, alongside the original for anyone downstream who wants it.
  await dispatchEvent(clientId, 'sale.attributed', {
    email: realEmail(email),
    phone: phone ?? phoneFromKey(email),
    revenue,
    original_revenue: signal.originalValue,
    original_currency: signal.currency,
    product: signal.product,
    order_id: signal.orderId,
    processor: signal.processor,
    attribution_model: model,
  })

  return true
}

// Insert a purchase, walk back through the customer's ad sessions, split revenue
// credit across them per the client's attribution model, and roll revenue into customer_ltv.
// Returns whether a purchase row was actually inserted (false for a missing
// email/revenue or a duplicate order_id) — callers that only care about side
// effects (the live webhook) can ignore it; the bulk CSV importer uses it to
// report accurate imported/skipped counts instead of guessing.
export async function recordPurchase(clientId: string, conv: NormalizedConversion): Promise<boolean> {
  if (!conv.email || !conv.revenue) return false

  const email = conv.email.toLowerCase().trim()
  const phone = normalizePhone(conv.phone) ?? phoneFromKey(email)

  const baseCurrency = await getClientCurrency(clientId)
  const revenue = await convertToBaseCurrency(conv.revenue, conv.currency, baseCurrency)

  // The breakdown is converted with the same rate as revenue.
  const rate = conv.revenue ? revenue / conv.revenue : 1
  const sales = conv.sales ?? null
  const money = (v: number | undefined) => (sales && v !== undefined ? Math.round(v * rate * 100) / 100 : null)

  const { rows: purchaseRows } = await db.query(
    `INSERT INTO purchases (client_id, email, revenue, product, order_id, processor, purchased_at, source_name, referring_site, phone,
                            net_sales, gross_sales, discounts, tax, shipping, taxes_included, revenue_basis)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, NOW()), $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     ON CONFLICT (client_id, order_id) WHERE order_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      clientId,
      email,
      revenue,
      conv.product ?? null,
      conv.order_id ?? null,
      conv.processor,
      conv.purchased_at ?? null,
      conv.source_name ?? null,
      conv.referring_site ?? null,
      phone,
      // Non-Shopify: the processor's amount is accepted as net sales
      // (revenue_basis 'processor_amount'), so net-sales coverage stays 0.
      sales ? money(sales.netSales) : conv.processor === 'shopify' ? null : revenue,
      money(sales?.grossSales),
      money(sales?.discounts),
      money(sales?.tax),
      money(sales?.shipping),
      sales ? sales.taxesIncluded : null,
      sales ? 'net_sales' : conv.processor === 'shopify' ? 'total_price' : 'processor_amount',
    ]
  )
  if (purchaseRows.length === 0) return false // duplicate (webhook retry)

  const purchaseId = purchaseRows[0].id
  const purchaseTime = conv.purchased_at ? new Date(conv.purchased_at) : new Date()

  // Sent in the ORIGINAL transaction currency, not the base-currency-converted
  // `revenue` above — the ad platform's own optimization/reporting needs the real
  // amount that changed hands, not this app's internal reporting conversion.
  await attributePurchase(clientId, purchaseId, email, revenue, purchaseTime, conv.landing_site, conv.referring_site, {
    originalValue: conv.revenue,
    currency: conv.currency ?? baseCurrency,
    orderId: conv.order_id ?? null,
    product: conv.product ?? null,
    processor: conv.processor,
  }, phone)
  await recordDecisionAttribution(clientId, purchaseId)

  return true
}

// Confirmed live (2026-07-25): Shopify's own orders/create webhook - which
// triggers recordPurchase above, including its one-shot attribution attempt -
// routinely fires and completes BEFORE the customer's browser has even
// finished loading the thank-you page where the tracking pixel's identify()
// call actually happens (that's a real page navigation + JS execution; the
// webhook is a direct server-to-server call). Measured on live Nothing But
// Buckets data: successful identify calls land 1-5 seconds after the purchase
// is already recorded - too late for recordPurchase's single attempt, which
// has no retry. Roughly 70% of real orders were losing this race.
//
// Called from /track/identify once a new email -> visitor link is written:
// re-runs the exact same attribution attempt for any of this email's recent
// purchases that came up empty the first time. Scoped to the last 24 hours
// specifically so a coincidental, unrelated identify much later (a newsletter
// signup weeks after a one-off organic sale) can't reach back and invent
// attribution for a purchase that was genuinely never ad-driven.
export async function attemptRetroactiveAttribution(clientId: string, email: string): Promise<void> {
  const normalizedEmail = email.toLowerCase().trim()
  const { rows } = await db.query<{
    id: string
    revenue: string
    order_id: string | null
    product: string | null
    processor: string
    purchased_at: string
    phone: string | null
  }>(
    `SELECT p.id, p.revenue, p.order_id, p.product, p.processor, p.purchased_at, p.phone
     FROM purchases p
     WHERE p.client_id = $1 AND p.email = $2 AND NOT p.refunded
       AND p.purchased_at >= NOW() - INTERVAL '24 hours'
       AND NOT EXISTS (SELECT 1 FROM attributions WHERE purchase_id = p.id)`,
    [clientId, normalizedEmail]
  )
  if (rows.length === 0) return

  const baseCurrency = await getClientCurrency(clientId)
  for (const p of rows) {
    const revenue = parseFloat(p.revenue)
    // The original pre-conversion currency/amount isn't stored on `purchases`
    // (only the already-converted revenue is) - a disclosed simplification for
    // this retroactive path only, same "can't perfectly reconstruct" trade-off
    // recordRefund already accepts for its own currency conversion.
    await attributePurchase(clientId, p.id, normalizedEmail, revenue, new Date(p.purchased_at), null, null, {
      originalValue: revenue,
      currency: baseCurrency,
      orderId: p.order_id,
      product: p.product,
      processor: p.processor,
    }, p.phone)
    await recordDecisionAttribution(clientId, p.id)
  }
}

// Deduct a refund from the matching purchase, its attribution record(s), and customer_ltv.
// Refund is prorated across attribution rows by credit_fraction, so linear-model
// purchases (multiple touches) get the refund split the same way the revenue was.
// `currency` (Step 48) — a refund is always issued in the same currency as the
// original charge, but this app doesn't store what that was per-purchase (kept
// out of scope to limit how invasive this change is), so it converts using
// TODAY's rate rather than the rate actually in effect at purchase time — a
// disclosed approximation, not exact, same spirit as every other "simple,
// honest method" choice in this app (predictive LTV, creative fatigue).
export async function recordRefund(
  clientId: string,
  orderId: string,
  refundAmount: number,
  currency?: string | null,
  // 2026-12-08: refundKey makes a retried webhook count once. cumulative means
  // refundAmount is the order's TOTAL refunded so far (Stripe's
  // amount_refunded, Shopify's export column), so only the increase applies.
  // netReduction (2026-12-14): how much the refund takes off net sales, in the
  // refund's currency (lib/metrics/storeRevenue shopifyRefundNetReduction).
  opts: { refundKey?: string; cumulative?: boolean; netReduction?: number } = {}
): Promise<void> {
  if (refundAmount <= 0) return

  const baseCurrency = await getClientCurrency(clientId)
  const originalAmount = refundAmount
  refundAmount = await convertToBaseCurrency(refundAmount, currency, baseCurrency)
  const netReduction =
    opts.netReduction !== undefined ? Math.round(opts.netReduction * (refundAmount / originalAmount) * 100) / 100 : null

  const { rows: current } = await db.query<{ id: string; email: string; gross: string; refunded_amount: string; refunded: boolean }>(
    `SELECT id, email, COALESCE(gross_revenue, revenue) AS gross, refunded_amount, refunded
     FROM purchases WHERE client_id = $1 AND order_id = $2`,
    [clientId, orderId]
  )
  if (current.length === 0) return
  if (opts.refundKey) {
    const { rowCount } = await db.query(
      `INSERT INTO processed_refunds (client_id, refund_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [clientId, opts.refundKey]
    )
    if (!rowCount) return
  }
  const { id: purchaseId, email } = current[0]
  const gross = parseFloat(current[0].gross)
  const already = parseFloat(current[0].refunded_amount)
  const delta = opts.cumulative ? refundAmount - already : refundAmount
  if (delta <= 0.005 || current[0].refunded) return

  // Partial refund: revenue becomes the net amount. Full refund (within a
  // cent): the order is marked refunded and drops out of revenue as before.
  const total = Math.min(gross, already + delta)
  const full = total >= gross - 0.01
  await db.query(
    `UPDATE purchases
     SET refunded_amount = $2::numeric,
         gross_revenue = $3::numeric,
         revenue = CASE WHEN $4::boolean THEN $3::numeric ELSE $3::numeric - $2::numeric END,
         refunded = $4::boolean,
         refunded_at = NOW(),
         net_sales = CASE WHEN net_sales IS NOT NULL AND $5::numeric IS NOT NULL THEN GREATEST(0, net_sales - $5::numeric) ELSE net_sales END
     WHERE id = $1`,
    [purchaseId, total, gross, full, netReduction]
  )
  const applied = total - already

  await db.query(
    `UPDATE customer_ltv
     SET revenue_lifetime = GREATEST(0, revenue_lifetime - $3),
         purchase_count   = GREATEST(0, purchase_count - CASE WHEN $4::boolean THEN 1 ELSE 0 END),
         last_updated     = NOW()
     WHERE client_id = $1 AND email = $2`,
    [clientId, String(email).toLowerCase(), applied, full]
  )

  await db.query(
    `UPDATE attributions
     SET attributed_revenue = GREATEST(0, attributed_revenue - ($2 * credit_fraction))
     WHERE purchase_id = $1`,
    [purchaseId, applied]
  )
}
