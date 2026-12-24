import { db } from '../../db'
import { etToday } from '../metrics/etDate'
import { ConceptFeatures, FinishedTest, leaderboard, Reason, scoreBands, scoreConcept, ScoreResult } from './scoring'

// Saving and reading the pre-launch creative score (scoring.ts has the math).
// A concept is scored when its batch is saved, again only if it still has no
// score when its approval is posted or approved, and on demand from the
// dashboard (only concepts that haven't launched yet, so a launched ad keeps
// the score it had before launch).

const FEATURE_COLS = `c.angle_id, a.name AS angle, a.angle_type, c.format, c.hook_type, COALESCE(c.elements, '{}') AS elements`

/** Ad sets whose ads haven't launched yet. */
const NOT_LAUNCHED = `c.result IS NULL AND c.meta_ad_id IS NULL AND COALESCE(s.status, 'pending_approval') IN ('pending_approval', 'approved', 'building', 'failed')`

/** The client's finished tests (winner or killed) with what the score looks at. */
export async function loadFinishedTests(clientId: string): Promise<FinishedTest[]> {
  const { rows } = await db.query(
    `SELECT c.concept_id, ${FEATURE_COLS}, c.result,
            COALESCE((c.result_at AT TIME ZONE 'America/New_York')::date, c.launch_date)::text AS finished_on
     FROM creative_concepts c LEFT JOIN creative_angles a ON a.id = c.angle_id
     WHERE c.client_id = $1 AND c.result IN ('winner', 'killed')`,
    [clientId]
  )
  return rows.map((r) => ({ ...r, elements: Array.isArray(r.elements) ? r.elements.map(String) : [] })) as FinishedTest[]
}

interface ScorableRow extends ConceptFeatures {
  id: string
  concept_id: string
}

async function scoreRows(clientId: string, rows: ScorableRow[], onlyUnscored: boolean): Promise<number> {
  if (!rows.length) return 0
  const tests = await loadFinishedTests(clientId)
  const today = etToday()
  let saved = 0
  for (const r of rows) {
    const s = scoreConcept({ ...r, elements: Array.isArray(r.elements) ? r.elements.map(String) : [] }, tests.filter((t) => t.concept_id !== r.concept_id), today)
    const res = await db.query(
      `UPDATE creative_concepts SET score = $2, score_confidence = $3, score_reasons = $4::jsonb, scored_at = NOW()
       WHERE id = $1 AND client_id = $5${onlyUnscored ? ' AND score IS NULL' : ''}`,
      [r.id, s.score, s.confidence, JSON.stringify(s.reasons), clientId]
    )
    saved += res.rowCount ?? 0
  }
  return saved
}

/** Score the ads in these ad sets. onlyUnscored: leave a saved score as it is. */
export async function scoreAdsets(clientId: string, adsetIds: string[], opts: { onlyUnscored?: boolean } = {}): Promise<number> {
  if (!adsetIds.length) return 0
  const { rows } = await db.query<ScorableRow>(
    `SELECT c.id, c.concept_id, ${FEATURE_COLS}
     FROM creative_concepts c LEFT JOIN creative_angles a ON a.id = c.angle_id
     WHERE c.client_id = $1 AND c.adset_id = ANY($2::uuid[]) AND c.result IS NULL AND c.meta_ad_id IS NULL${opts.onlyUnscored ? ' AND c.score IS NULL' : ''}`,
    [clientId, adsetIds]
  )
  return scoreRows(clientId, rows, !!opts.onlyUnscored)
}

/** Never lets scoring break the step it rides on: it's advice only. */
export async function scoreAdsetsSafely(clientId: string, adsetIds: string[], opts: { onlyUnscored?: boolean } = {}): Promise<void> {
  try {
    await scoreAdsets(clientId, adsetIds, opts)
  } catch (err) {
    console.error('[creative] scoring failed', (err as Error).message)
  }
}

/** On demand (dashboard button): score again every ad that hasn't launched yet. */
export async function rescoreUnlaunched(clientId: string): Promise<number> {
  const { rows } = await db.query<ScorableRow>(
    `SELECT c.id, c.concept_id, ${FEATURE_COLS}
     FROM creative_concepts c LEFT JOIN creative_angles a ON a.id = c.angle_id LEFT JOIN creative_adsets s ON s.id = c.adset_id
     WHERE c.client_id = $1 AND ${NOT_LAUNCHED}`,
    [clientId]
  )
  return scoreRows(clientId, rows, false)
}

export interface UpcomingConcept {
  id: string
  concept_id: string
  adset_name: string | null
  adset_status: string | null
  launch_date: string | null
  angle: string | null
  angle_type: string | null
  format: string
  hook_type: string
  elements: string[]
  score: number
  confidence: string
  reasons: Reason[]
  /** False: no saved score yet, worked out just now for this page. */
  saved: boolean
  scored_at: string | null
}

/** Everything the dashboard's Scoring tab shows. Reads only. */
export async function scoringView(clientId: string) {
  const tests = await loadFinishedTests(clientId)
  const today = etToday()
  const { rows: up } = await db.query(
    `SELECT c.id, c.concept_id, s.name AS adset_name, s.status AS adset_status, c.launch_date::text AS launch_date, ${FEATURE_COLS},
            c.score, c.score_confidence, c.score_reasons, c.scored_at
     FROM creative_concepts c LEFT JOIN creative_angles a ON a.id = c.angle_id LEFT JOIN creative_adsets s ON s.id = c.adset_id
     WHERE c.client_id = $1 AND ${NOT_LAUNCHED}
     ORDER BY c.created_at DESC LIMIT 300`,
    [clientId]
  )
  const upcoming: UpcomingConcept[] = up.map((r) => {
    const elements = Array.isArray(r.elements) ? r.elements.map(String) : []
    const live: ScoreResult | null = r.score === null ? scoreConcept({ ...r, elements }, tests.filter((t) => t.concept_id !== r.concept_id), today) : null
    return {
      id: r.id, concept_id: r.concept_id, adset_name: r.adset_name ?? null, adset_status: r.adset_status ?? null, launch_date: r.launch_date ?? null,
      angle: r.angle ?? null, angle_type: r.angle_type ?? null, format: r.format, hook_type: r.hook_type, elements,
      score: live ? live.score : Number(r.score),
      confidence: live ? live.confidence : r.score_confidence ?? 'low',
      reasons: live ? live.reasons : Array.isArray(r.score_reasons) ? r.score_reasons : [],
      saved: !live,
      scored_at: r.scored_at ? new Date(r.scored_at).toISOString() : null,
    }
  })
  upcoming.sort((a, b) => b.score - a.score || a.concept_id.localeCompare(b.concept_id))

  const { rows: done } = await db.query<{ score: number | null; result: string | null }>(
    `SELECT score, result FROM creative_concepts WHERE client_id = $1 AND score IS NOT NULL AND result IN ('winner', 'killed')`,
    [clientId]
  )
  const board = leaderboard(tests)
  return {
    base_rate: board.base_rate,
    finished_tests: board.finished_tests,
    upcoming,
    features: board.features,
    bands: scoreBands(done.map((d) => ({ score: d.score === null ? null : Number(d.score), result: d.result }))),
  }
}
