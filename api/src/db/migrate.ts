import { db } from './index'
import * as fs from 'fs'
import * as path from 'path'
import type { PoolClient } from 'pg'

// Runs every migration file not yet in _migrations, in name order.
// 2026-12-14: runs on every deploy (railway.json preDeployCommand, before the
// new version takes traffic). Before that it only ran by hand, and production
// sat at 098 while code needing 099 to 102 was live.
//
// - An advisory lock: two deploys at once can't run the same file twice.
// - Each file and its _migrations row in one transaction: a failing file
//   leaves nothing half done, and the deploy stops (old version keeps running).

/** Any fixed number; only migrations use it. */
export const MIGRATION_LOCK_ID = 727_001

export const MIGRATIONS_DIR = path.join(__dirname, '../../migrations')

export function pendingFiles(all: string[], done: Set<string>): string[] {
  return all.filter((f) => f.endsWith('.sql') && !done.has(f)).sort()
}

export async function runMigrations(conn: PoolClient, dir = MIGRATIONS_DIR, log: (m: string) => void = console.log): Promise<string[]> {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id SERIAL PRIMARY KEY,
      filename TEXT UNIQUE NOT NULL,
      run_at TIMESTAMPTZ DEFAULT NOW()
    )
  `)
  await conn.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID])
  const ran: string[] = []
  try {
    // Read what's done only once the lock is held: another deploy may have just run some.
    const { rows } = await conn.query<{ filename: string }>('SELECT filename FROM _migrations')
    const todo = pendingFiles(fs.readdirSync(dir), new Set(rows.map((r) => r.filename)))
    if (!todo.length) log('Migrations: nothing to run')
    for (const file of todo) {
      const sql = fs.readFileSync(path.join(dir, file), 'utf8')
      await conn.query('BEGIN')
      try {
        await conn.query(sql)
        await conn.query('INSERT INTO _migrations (filename) VALUES ($1)', [file])
        await conn.query('COMMIT')
      } catch (err) {
        await conn.query('ROLLBACK').catch(() => undefined)
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`)
      }
      ran.push(file)
      log(`Ran migration: ${file}`)
    }
  } finally {
    await conn.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => undefined)
  }
  return ran
}

async function main() {
  const conn = await db.connect()
  try {
    await runMigrations(conn)
  } finally {
    conn.release()
    await db.end()
  }
  console.log('Migrations complete')
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Migration failed', err)
    process.exit(1)
  })
}
