import { describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('./index', () => ({ db: {} }))
import { MIGRATION_LOCK_ID, pendingFiles, runMigrations } from './migrate'

function dirWith(files: Record<string, string>): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'))
  for (const [f, sql] of Object.entries(files)) fs.writeFileSync(path.join(d, f), sql)
  return d
}

function fakeConn(done: string[], failOn?: string) {
  const calls: string[] = []
  return {
    calls,
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push(params ? `${sql} ${JSON.stringify(params)}` : sql)
      if (sql.startsWith('SELECT filename')) return { rows: done.map((filename) => ({ filename })) }
      if (failOn && sql === failOn) throw new Error('boom')
      return { rows: [] }
    }),
  }
}

describe('migrations', () => {
  it('picks only .sql files not yet run, in name order', () => {
    expect(pendingFiles(['100_b.sql', '099_a.sql', 'notes.md', '098_x.sql'], new Set(['098_x.sql']))).toEqual(['099_a.sql', '100_b.sql'])
  })

  it('runs each pending file in its own transaction under the lock', async () => {
    const dir = dirWith({ '098_x.sql': 'SELECT 98', '099_a.sql': 'SELECT 99', '100_b.sql': 'SELECT 100' })
    const conn = fakeConn(['098_x.sql'])
    const ran = await runMigrations(conn as never, dir, () => undefined)
    expect(ran).toEqual(['099_a.sql', '100_b.sql'])
    const c = conn.calls.map((s) => s.trim().split('\n')[0])
    expect(c.indexOf(`SELECT pg_advisory_lock($1) [${MIGRATION_LOCK_ID}]`)).toBeLessThan(c.indexOf('SELECT filename FROM _migrations'))
    expect(c.slice(c.indexOf('BEGIN'))).toEqual([
      'BEGIN',
      'SELECT 99',
      'INSERT INTO _migrations (filename) VALUES ($1) ["099_a.sql"]',
      'COMMIT',
      'BEGIN',
      'SELECT 100',
      'INSERT INTO _migrations (filename) VALUES ($1) ["100_b.sql"]',
      'COMMIT',
      `SELECT pg_advisory_unlock($1) [${MIGRATION_LOCK_ID}]`,
    ])
  })

  it('rolls back a failing file, stops, and still unlocks', async () => {
    const dir = dirWith({ '099_a.sql': 'SELECT 99', '100_b.sql': 'BAD SQL' })
    const conn = fakeConn([], 'BAD SQL')
    await expect(runMigrations(conn as never, dir, () => undefined)).rejects.toThrow('Migration 100_b.sql failed: boom')
    expect(conn.calls).toContain('ROLLBACK')
    expect(conn.calls.some((s) => s.includes('["100_b.sql"]'))).toBe(false)
    expect(conn.calls[conn.calls.length - 1]).toBe(`SELECT pg_advisory_unlock($1) [${MIGRATION_LOCK_ID}]`)
  })
})
