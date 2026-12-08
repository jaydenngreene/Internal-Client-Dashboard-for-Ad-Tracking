import { Pool } from 'pg'
import * as dotenv from 'dotenv'
import * as path from 'path'

dotenv.config({ path: path.join(__dirname, '../../../.env') })

// 2026-12-08: every `::date` in SQL buckets timestamps by the connection's
// time zone. It was UTC, so evening orders (New York time) landed on the next
// day in every daily chart. Every client is on New York time; APP_TIMEZONE
// overrides it if that ever changes.
export const APP_TIMEZONE = process.env.APP_TIMEZONE ?? 'America/New_York'

export const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  options: `-c TimeZone=${APP_TIMEZONE}`,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
})

db.on('error', (err) => {
  console.error('Unexpected DB error', err)
})
