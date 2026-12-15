import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The net sales switch line (2027-01-01): on the first client summary each
// client gets after METRICS_REVENUE_BASIS=net_sales, and only that one.
// Skipped or expired drafts don't count as delivered.

type Row = { client_id: string; status: string; payload: { notes?: string[] } }
const drafts: Row[] = []
const query = vi.fn(async (q: unknown, params: unknown[] = []) => {
  const sql = String(q)
  if (sql.includes('FROM client_message_drafts')) {
    const [clientId, key] = params as [string, string]
    const done = drafts.some((d) => d.client_id === clientId && ['sending', 'sent'].includes(d.status) && (d.payload.notes ?? []).includes(key))
    return { rows: [{ done }] }
  }
  return { rows: [] }
})
vi.mock('../../../db', () => ({ db: { query: (q: unknown, p: unknown[]) => query(q, p) } }))

import { isNetSalesBasis, needsNetSalesNote, NET_SALES_NOTE, NET_SALES_NOTE_KEY } from '../revenueBasis'
import { renderWeeklySummary } from '../weeklySummary'

/** What the weekly job does: build, then save a draft carrying the note flag. */
async function nextSummary(clientId: string): Promise<{ text: string; row: Row }> {
  const note = await needsNetSalesNote(clientId)
  const text = renderWeeklySummary({
    clientName: 'Acme', from: '2027-01-04', to: '2027-01-10',
    mer: { netSales: 1000, orders: 10, newCustomers: 4, adSpend: 250, customCosts: 0, mer: 4 },
    targetRoas: null, winners: [], themes: [], notes: note ? [NET_SALES_NOTE] : [],
  })
  const row: Row = { client_id: clientId, status: 'pending', payload: { notes: note ? [NET_SALES_NOTE_KEY] : [] } }
  drafts.push(row)
  return { text, row }
}

describe('net sales note', () => {
  beforeEach(() => {
    drafts.length = 0
    query.mockClear()
  })
  afterEach(() => {
    delete process.env.METRICS_REVENUE_BASIS
  })

  it('reads the flag the same way Agent 3 does', () => {
    expect(isNetSalesBasis({ METRICS_REVENUE_BASIS: 'net_sales' })).toBe(true)
    expect(isNetSalesBasis({ METRICS_REVENUE_BASIS: 'gross' })).toBe(false)
    expect(isNetSalesBasis({})).toBe(false)
  })

  it('is not shown on the old basis', async () => {
    const { text } = await nextSummary('c1')
    expect(text).not.toContain(NET_SALES_NOTE)
    expect(query).not.toHaveBeenCalled()
  })

  it('is shown once: on the first summary that reaches the client, not after', async () => {
    process.env.METRICS_REVENUE_BASIS = 'net_sales'
    const first = await nextSummary('c1')
    expect(first.text).toContain(`_${NET_SALES_NOTE}_`)
    first.row.status = 'sent'
    const second = await nextSummary('c1')
    expect(second.text).not.toContain(NET_SALES_NOTE)
    // Per client: another client still gets it.
    expect((await nextSummary('c2')).text).toContain(NET_SALES_NOTE)
  })

  it('carries to the next draft after a skip or an expiry', async () => {
    process.env.METRICS_REVENUE_BASIS = 'net_sales'
    const first = await nextSummary('c1')
    first.row.status = 'skipped'
    const second = await nextSummary('c1')
    expect(second.text).toContain(NET_SALES_NOTE)
    second.row.status = 'expired'
    const third = await nextSummary('c1')
    expect(third.text).toContain(NET_SALES_NOTE)
    third.row.status = 'sending' // approved
    expect((await nextSummary('c1')).text).not.toContain(NET_SALES_NOTE)
  })
})
