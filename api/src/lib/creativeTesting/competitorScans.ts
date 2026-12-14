import { db } from '../../db'

// Raw competitor scans (2026-12-14, Jayden). The competitor agent saves every
// Apify Ad Library pull here as Apify returned it, right after pulling it, so
// a pick (days running, copies, the ad itself) can be checked again after the
// run. Kept 13 months: saving a scan deletes that client's older ones.

export const MAX_SCAN_ITEMS = 500
export const SCAN_BODY_LIMIT = 20 * 1024 * 1024
const KEEP_MONTHS = 13

export interface ScanInput { run_id?: unknown; kind?: unknown; query?: unknown; items?: unknown }

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

export function checkScan(b: ScanInput | undefined): string[] {
  const errors: string[] = []
  if (!b || typeof b !== 'object') return ['Body required.']
  const run = str(b.run_id)
  if (!run || run.length > 80) errors.push('run_id required: one id you use for this whole run (80 characters at most).')
  if (b.kind !== 'keyword' && b.kind !== 'page') errors.push('kind must be keyword or page.')
  const q = str(b.query)
  if (!q || q.length > 2000) errors.push('query required: the keyword, or the page id / Ad Library URL that was pulled.')
  if (!Array.isArray(b.items)) errors.push('items required: the Apify results as a list (an empty list is fine).')
  else if (b.items.length > MAX_SCAN_ITEMS) errors.push(`At most ${MAX_SCAN_ITEMS} items per scan.`)
  else if (b.items.some((x) => !x || typeof x !== 'object' || Array.isArray(x))) errors.push('Every item must be one Apify result object.')
  return errors
}

export async function saveScan(clientId: string, b: ScanInput): Promise<{ ok: true; id: string; items: number } | { ok: false; status: number; errors: string[] }> {
  const errors = checkScan(b)
  if (errors.length) return { ok: false, status: 422, errors }
  const { rows: c } = await db.query(`SELECT 1 FROM clients WHERE id = $1`, [clientId])
  if (!c.length) return { ok: false, status: 404, errors: ['Client not found'] }
  const items = b.items as object[]
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO competitor_scans (client_id, run_id, kind, query, item_count, items) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [clientId, str(b.run_id), b.kind, str(b.query), items.length, JSON.stringify(items)]
  )
  await db.query(`DELETE FROM competitor_scans WHERE client_id = $1 AND scanned_at < NOW() - make_interval(months => $2)`, [clientId, KEEP_MONTHS])
  return { ok: true, id: rows[0].id, items: items.length }
}

/** One run's scans for a client, oldest first. */
export async function runScans(clientId: string, runId: string) {
  const { rows } = await db.query(
    `SELECT id, run_id, kind, query, item_count, items, scanned_at FROM competitor_scans WHERE client_id = $1 AND run_id = $2 ORDER BY scanned_at`,
    [clientId, runId]
  )
  return rows
}

/** Recent runs for a client (no items), newest first. */
export async function listScanRuns(clientId: string) {
  const { rows } = await db.query(
    `SELECT run_id, MIN(scanned_at) AS started_at, COUNT(*)::int AS scans, SUM(item_count)::int AS items
     FROM competitor_scans WHERE client_id = $1 GROUP BY run_id ORDER BY MIN(scanned_at) DESC LIMIT 24`,
    [clientId]
  )
  return rows
}
