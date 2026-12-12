import { db } from '../../db'
import { Audience } from './naming'

// Winner iteration (2026-12-11, Jayden). When an ad wins, the next weekly
// batch carries 2-3 iterations of it: the same static image (same visual,
// same product, same format) with new hooks, meaning a new on-image headline
// and new primary text. Each iteration names the winner in
// iterates_concept_id, which is also how Kado knows a winner was iterated.
// Testing stays the same: static images, same ad set structure, same judging.

/** Winners from the last this-many days that haven't been iterated show up for the agent. */
export const ITERATE_WINDOW_DAYS = 14
export const MIN_ITERATIONS_PER_WINNER = 2
export const MAX_ITERATIONS_PER_WINNER = 3
export const ITERATE_INSTRUCTION = 'Make 2-3 new hooks on this same image'
export const ITERATE_HOW =
  'Keep the image, product, format and presentation. Write a new on-image headline and new primary text for each. Put them in the next batch, in an ad set on the same angle and audience, with iterates_concept_id set to this concept_id.'

export interface IterableWinner {
  concept_id: string
  audience: Audience
  angle: string | null
  presentation: string
  scene: string | null
  on_image_headline: string
  primary_text: string
}

export interface IterationAd {
  /** Where the ad is in the batch, for error messages ("Slot A1 ad 2"). */
  at: string
  iterates_concept_id: string
  audience: Audience
  presentation: string
  scene: string | null
  on_image_headline: string
  primary_text: string
  relaunch_of?: string | null
}

const norm = (s: string | null | undefined) => String(s ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/**
 * Every rule an iteration has to follow. winners: this client's winners by
 * lower-case concept id. Returns errors and warnings; saves nothing.
 */
export function checkIterations(ads: IterationAd[], winners: Map<string, IterableWinner>): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  const byWinner = new Map<string, IterationAd[]>()
  for (const ad of ads) {
    const key = String(ad.iterates_concept_id ?? '').trim().toLowerCase()
    const w = winners.get(key)
    if (!key || !w) {
      errors.push(`${ad.at}: ${ad.iterates_concept_id || 'iterates_concept_id'} is not a winner of this client. Only ads Kado judged winners can be iterated.`)
      continue
    }
    if (ad.relaunch_of) errors.push(`${ad.at}: an ad is either a relaunch or an iteration, not both.`)
    if (ad.audience !== w.audience) errors.push(`${ad.at}: iterations of ${w.concept_id} run in its audience (${w.audience}), not ${ad.audience}.`)
    if (ad.presentation !== w.presentation || norm(ad.scene) !== norm(w.scene)) {
      errors.push(`${ad.at}: an iteration keeps ${w.concept_id}'s image (presentation ${w.presentation}, ${w.scene ? `scene "${w.scene}"` : 'solid background'}). Only the hooks change.`)
    }
    if (norm(ad.on_image_headline) === norm(w.on_image_headline)) errors.push(`${ad.at}: the on-image headline is the same as ${w.concept_id}'s. Write a new hook.`)
    if (norm(ad.primary_text) === norm(w.primary_text)) warnings.push(`${ad.at}: primary text is the same as ${w.concept_id}'s. A new hook usually means new primary text too.`)
    const list = byWinner.get(key) ?? []
    for (const other of list) {
      if (norm(other.on_image_headline) === norm(ad.on_image_headline)) errors.push(`${ad.at}: same on-image headline as ${other.at}. Each iteration needs its own hook.`)
    }
    list.push(ad)
    byWinner.set(key, list)
  }
  for (const [key, list] of byWinner) {
    const id = winners.get(key)!.concept_id
    if (list.length > MAX_ITERATIONS_PER_WINNER) errors.push(`${list.length} iterations of ${id}; ${MAX_ITERATIONS_PER_WINNER} at most in one batch.`)
    else if (list.length < MIN_ITERATIONS_PER_WINNER) warnings.push(`Only 1 iteration of ${id}. The plan is 2-3 new hooks on each winner.`)
  }
  return { errors, warnings }
}

/** This client's winners by lower-case concept id (any age), for checking iterations. */
export async function loadWinners(clientId: string): Promise<Map<string, IterableWinner>> {
  const { rows } = await db.query<IterableWinner>(
    `SELECT c.concept_id, c.audience, a.name AS angle, c.presentation, c.scene, c.on_image_headline, c.primary_text
     FROM creative_concepts c LEFT JOIN creative_angles a ON a.id = c.angle_id
     WHERE c.client_id = $1 AND c.result = 'winner'`,
    [clientId]
  )
  return new Map(rows.map((r) => [r.concept_id.toLowerCase(), r]))
}

/**
 * Winners from the last 14 days that no batch has iterated yet (a rejected
 * ad set doesn't count). What the agent reads to plan the next batch.
 */
export async function listIterationsDue(clientId: string) {
  const { rows } = await db.query(
    `SELECT c.concept_id, c.audience, a.name AS angle, c.format, c.hook_type, c.presentation, c.scene, c.background_hex,
            c.on_image_headline, c.on_image_extra, c.primary_text, c.ad_headline, c.ad_description, c.image_url, c.image_url_916,
            c.product_image_urls, c.products, c.landing_url, c.result_reason, c.result_at, c.graduated_at
     FROM creative_concepts c LEFT JOIN creative_angles a ON a.id = c.angle_id
     WHERE c.client_id = $1 AND c.result = 'winner' AND c.result_at >= NOW() - make_interval(days => $2::int)
       AND NOT EXISTS (
         SELECT 1 FROM creative_concepts i LEFT JOIN creative_adsets s ON s.id = i.adset_id
         WHERE i.client_id = c.client_id AND lower(i.iterates_concept_id) = lower(c.concept_id) AND COALESCE(s.status, 'live') <> 'rejected'
       )
     ORDER BY c.result_at DESC`,
    [clientId, ITERATE_WINDOW_DAYS]
  )
  return rows.map((r) => ({ ...r, instruction: ITERATE_INSTRUCTION, how: ITERATE_HOW }))
}
