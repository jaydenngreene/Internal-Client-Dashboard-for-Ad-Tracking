import { db } from '../../db'

// "What we're testing next" for the weekly client summary (2026-12-14): one
// or two angle themes, never ad names. From Phase 2's creative_plan_items when
// that table exists (raw SQL, guarded by to_regclass; no Phase 2 code is
// imported), else from the coming week's test ad sets.

const MAX_THEMES = 2

function uniqueThemes(names: (string | null)[]): string[] {
  const out: string[] = []
  for (const n of names) {
    const t = (n ?? '').trim()
    if (t && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t)
    if (out.length === MAX_THEMES) break
  }
  return out
}

/** Launches from `from` to `from` + 6 days (ET dates). */
export async function testingThemes(clientId: string, from: string): Promise<string[]> {
  const { rows: reg } = await db.query<{ present: boolean }>(`SELECT to_regclass('public.creative_plan_items') IS NOT NULL AS present`)
  if (reg[0]?.present) {
    const { rows } = await db.query<{ name: string | null }>(
      `SELECT a.name FROM creative_plan_items p JOIN creative_angles a ON a.id = p.angle_id
       WHERE p.client_id = $1 AND p.week_of BETWEEN $2::date AND $2::date + 6
         AND p.status IN ('approved', 'edited', 'built')
       ORDER BY p.week_of, p.rank`,
      [clientId, from]
    )
    const themes = uniqueThemes(rows.map((r) => r.name))
    if (themes.length) return themes
  }
  const { rows } = await db.query<{ name: string | null }>(
    `SELECT a.name FROM creative_adsets s JOIN creative_angles a ON a.id = s.angle_id
     WHERE s.client_id = $1 AND s.kind = 'test' AND s.launch_date BETWEEN $2::date AND $2::date + 6
       AND s.status NOT IN ('rejected', 'failed')
     ORDER BY s.launch_date, s.slot NULLS LAST`,
    [clientId, from]
  )
  return uniqueThemes(rows.map((r) => r.name))
}
