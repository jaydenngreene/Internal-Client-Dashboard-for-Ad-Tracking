import { FastifyInstance } from 'fastify'
import { db } from '../db'
import { defaultRange } from './reports'
import { getBlendedMer } from '../lib/metrics/roas'
import { makeWindow } from '../lib/metrics/windows'
import { revenueSql } from '../lib/metrics/storeRevenue'

// Client-facing white-label report (Step 40) — deliberately unauthenticated, the
// public_share_token itself IS the credential (same trust model as any
// "shareable view link" feature: possession of the link is possession of read
// access). Scope is intentionally a single clean overview, not the full internal
// dashboard surface — no integration configs, no raw campaign-level cost data
// broken out by ad platform, nothing a client's own competitors would find useful
// if the link ever leaked. Extending this to more report types is a disclosed,
// deliberate future step, not an oversight.
//
// 2026-12-14: Sales, Ad spend, Return on ad spend and Orders only. No profit
// or ROI, and no click-attributed revenue: sales are store sales and return
// on ad spend is the one client number (lib/metrics getBlendedMer).
export async function publicShareRoutes(app: FastifyInstance) {
  app.get<{ Params: { token: string }; Querystring: { from?: string; to?: string } }>(
    '/public/share/:token/overview',
    async (req, reply) => {
      const { rows: clientRows } = await db.query<{
        id: string
        name: string
        brand_logo_url: string | null
        brand_accent_color: string | null
      }>(
        `SELECT id, name, brand_logo_url, brand_accent_color
         FROM clients WHERE public_share_token = $1`,
        [req.params.token]
      )
      if (clientRows.length === 0) return reply.code(404).send({ error: 'Invalid or revoked link' })
      const client = clientRows[0]
      const { from, to } = defaultRange(req.query.from, req.query.to)

      const [totals, costByDay, salesByDay] = await Promise.all([
        getBlendedMer(client.id, makeWindow(from, to)),
        db.query<{ date: string; total: string }>(
          `SELECT date::text, SUM(spend) AS total FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3 GROUP BY date`,
          [client.id, from, to]
        ),
        db.query<{ date: string; total: string }>(
          `SELECT (p.purchased_at AT TIME ZONE 'America/New_York')::date::text AS date, SUM(${revenueSql('p')}) AS total
           FROM purchases p
           WHERE p.client_id = $1 AND NOT p.refunded AND (p.purchased_at AT TIME ZONE 'America/New_York')::date BETWEEN $2::date AND $3::date
           GROUP BY 1`,
          [client.id, from, to]
        ),
      ])

      const costByDate = new Map(costByDay.rows.map((r) => [r.date, parseFloat(r.total)]))
      const salesByDate = new Map(salesByDay.rows.map((r) => [r.date, parseFloat(r.total)]))
      const dates: string[] = []
      for (let d = new Date(from + 'T00:00:00Z'); d <= new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
        dates.push(d.toISOString().slice(0, 10))
      }
      const series = dates.map((date) => ({
        date,
        cost: costByDate.get(date) ?? 0,
        revenue: salesByDate.get(date) ?? 0,
      }))

      return reply.send({
        clientName: client.name,
        brandLogoUrl: client.brand_logo_url,
        brandAccentColor: client.brand_accent_color,
        from,
        to,
        cost: totals.adSpend,
        revenue: totals.netSales,
        roas: totals.mer,
        orders: totals.orders,
        series,
      })
    }
  )
}
