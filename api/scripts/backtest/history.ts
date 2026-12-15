/* Read-only: what the old jobs actually created in the backtest window, for
 * comparison with the reconstruction. Run: node -r tsx/cjs scripts/backtest/history.ts <from> */
import * as fs from 'fs'

const from = process.argv[2] ?? '2026-10-15'
const env = fs.readFileSync('C:/Users/socia/Projects/internal-ad-tracking/.env', 'utf8')
const u = new URL((/^DATABASE_URL=(.*)$/m.exec(env)?.[1] ?? '').trim().replace(/^['"]|['"]$/g, ''))
const ref = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(u.hostname)?.[1]
if (ref) {
  u.hostname = 'aws-1-us-west-2.pooler.supabase.com'
  u.username = `postgres.${ref}`
}
process.env.DATABASE_URL = u.toString()
process.env.DB_POOL_MAX = '1'
const { db } = require('../../src/db') as typeof import('../../src/db')

async function main() {
  const c = await db.connect()
  try {
    await c.query('SET default_transaction_read_only = on')
    const ro = await c.query(`SHOW default_transaction_read_only`)
    if (ro.rows[0].default_transaction_read_only !== 'on') throw new Error('not read only')
    const q = async (sql: string) => (await c.query(sql, [from])).rows
    const out = {
      fatigue: await q(`SELECT COUNT(*)::int AS n, COUNT(DISTINCT ad_id)::int AS ads FROM creative_fatigue_signals WHERE created_at >= $1::date`),
      pause: await q(`SELECT COUNT(*)::int AS n, COUNT(DISTINCT ad_id)::int AS ads FROM pause_candidates WHERE created_at >= $1::date`),
      budget: await q(`SELECT kind, COUNT(*)::int AS n FROM budget_reallocation_suggestions WHERE created_at >= $1::date GROUP BY kind ORDER BY kind`),
      diagFatigue: await q(`SELECT COUNT(*)::int AS n FROM job_runs WHERE job_name = 'creative_fatigue' AND finished_at >= $1::date`),
    }
    console.log(JSON.stringify(out))
  } finally {
    c.release()
    await db.end()
  }
}
main().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
