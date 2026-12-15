import type { Pool } from 'pg'

// Shared by the 2026-12-14 backfill scripts (api/scripts/backfills/*).
// Dry run is the default: a script writes only with --write. In a dry run
// every DB connection is also set read-only, so even a bug can't write.

export interface BackfillArgs {
  write: boolean
  days: number
  clientId: string | null
  /** net-sales only: print coverage and exit (read-only). */
  coverage: boolean
  /** fatigue only: write the rows as CSV files into this folder. */
  csvDir: string | null
}

export function parseBackfillArgs(argv: string[], defaultDays: number): BackfillArgs {
  const args: BackfillArgs = { write: false, days: defaultDays, clientId: null, coverage: false, csvDir: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--write') args.write = true
    else if (a === '--dry-run') args.write = false
    else if (a === '--coverage') args.coverage = true
    else if (a === '--csv') {
      const dir = argv[++i]
      if (!dir) throw new Error('--csv needs a folder')
      args.csvDir = dir
    }
    else if (a === '--days') {
      const n = Number(argv[++i])
      if (!Number.isInteger(n) || n < 1 || n > 400) throw new Error('--days must be a whole number from 1 to 400')
      args.days = n
    } else if (a === '--client') {
      const id = argv[++i]
      if (!id || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('--client needs a client id (uuid)')
      args.clientId = id
    } else throw new Error(`Unknown argument: ${a}`)
  }
  // --dry-run anywhere wins over --write.
  if (argv.includes('--dry-run')) args.write = false
  // --coverage only reads.
  if (args.coverage) args.write = false
  return args
}

/** Every new connection runs read-only. Call before the first query. */
export function enforceReadOnly(pool: Pool): void {
  pool.on('connect', (client) => {
    client.query('SET default_transaction_read_only = on').catch((err) => console.error('[backfill] read-only SET failed', err))
  })
}

export const redact = (s: string): string => s.replace(/access_token=[^&\s"]+/gi, 'access_token=[REDACTED]').replace(/(Klaviyo-API-Key|X-Shopify-Access-Token)[^,}\n]*/gi, '$1 [REDACTED]')
