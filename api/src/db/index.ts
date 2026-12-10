import { Pool } from 'pg'
import * as dotenv from 'dotenv'
import * as path from 'path'

dotenv.config({ path: path.join(__dirname, '../../../.env') })

// 2026-12-08: every `::date` in SQL buckets timestamps by the connection's
// time zone. It was UTC, so evening orders (New York time) landed on the next
// day in every daily chart. Every client is on New York time; APP_TIMEZONE
// overrides it if that ever changes.
export const APP_TIMEZONE = process.env.APP_TIMEZONE ?? 'America/New_York'

// The Supabase pooler (session mode) allows 15 clients in total, shared by every
// process that connects (including the old instance during a deploy overlap).
// A pool of 20 could never fit, so the 7am jobs failed with EMAXCONNSESSION.
// DB_POOL_MAX overrides the default.
export const DEFAULT_POOL_MAX = 7

export function resolvePoolMax(raw: string | undefined = process.env.DB_POOL_MAX): number {
  const n = Number.parseInt(raw ?? '', 10)
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_POOL_MAX
}

export const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  options: `-c TimeZone=${APP_TIMEZONE}`,
  max: resolvePoolMax(),
  idleTimeoutMillis: 30000,
  // With a smaller pool, busy moments (a job running while an agent asks for a
  // daily snapshot) queue for a free connection instead of failing fast.
  connectionTimeoutMillis: 10000,
})

// 2026-12-09: the `options` startup parameter above is dropped by the Supabase
// pooler that production connects through, so production sessions stayed on
// UTC and every daily number bucketed evening orders into the next day
// (verified: NBB Dec 8 read $430/8 orders on Railway vs $564/11 in New York
// time). Setting it per connection works through the pooler too. pg 8 queues
// this ahead of the first real query on the new client (pg 9 drops that
// queuing; revisit before upgrading).
export function timeZoneSql(tz: string): string {
  if (!/^[A-Za-z0-9_+\-/]+$/.test(tz)) throw new Error(`Invalid APP_TIMEZONE: ${tz}`)
  return `SET TIME ZONE '${tz}'`
}
const setTimeZone = timeZoneSql(APP_TIMEZONE)
db.on('connect', (client) => {
  client.query(setTimeZone).catch((err) => console.error('[db] could not set time zone', err))
})

db.on('error', (err) => {
  console.error('Unexpected DB error', err)
})
