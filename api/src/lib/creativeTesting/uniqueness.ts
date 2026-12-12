import { Audience, Format, Hook } from './naming'

// Creative testing, Step 4 (2026-12-11): a new static counts as new only if
// it changes the structure of the ad. Copy, color swaps, crops and a new
// product dropped into the same template never count.

export const PRESENTATIONS = ['hero_cutout', 'in_hand', 'flat_lay', 'macro_texture', 'bundle', 'lifestyle_scene'] as const
export type Presentation = (typeof PRESENTATIONS)[number]

export interface ConceptShape {
  conceptId: string
  audience: Audience
  angle: string
  format: Format
  hook: Hook
  presentation: Presentation
  /** Null for a solid color background (a color change alone is never new). */
  scene: string | null
  /** Offer or CTA framing; "none" when there is none. */
  offer: string
  /** Product handles shown, in order. */
  products: string[]
  /**
   * Winner iteration family: the winner's concept id (lower case) for the
   * winner and every iteration of it. Iterations share the winner's image on
   * purpose, so ads in one family are never compared with each other.
   */
  family?: string | null
}

const sameFamily = (a: ConceptShape, b: ConceptShape) => !!a.family && a.family === b.family

export type Dimension = 'angle' | 'format' | 'hook' | 'visual' | 'offer'
const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const visualKey = (c: ConceptShape) => `${c.presentation}|${c.scene ? norm(c.scene) : 'solid'}`

export function differingDimensions(a: ConceptShape, b: ConceptShape): Dimension[] {
  const out: Dimension[] = []
  if (a.format !== b.format) out.push('format')
  if (a.hook !== b.hook) out.push('hook')
  if (visualKey(a) !== visualKey(b)) out.push('visual')
  if (norm(a.offer || 'none') !== norm(b.offer || 'none')) out.push('offer')
  return out
}

/** Check 1: every pair inside one ad set differs on 2+ of format, hook, visual world, offer. */
export function checkInsideAdset(ads: ConceptShape[]): string[] {
  const errors: string[] = []
  for (let i = 0; i < ads.length; i++) {
    for (let j = i + 1; j < ads.length; j++) {
      if (sameFamily(ads[i], ads[j])) continue
      const diff = differingDimensions(ads[i], ads[j])
      if (diff.length < 2) {
        errors.push(`${ads[i].conceptId} and ${ads[j].conceptId} differ only on ${diff.join(', ') || 'nothing'}: they need 2+ of format, hook, visual world, offer.`)
      }
      const pa = [...ads[i].products].sort().join(',')
      if (pa && pa === [...ads[j].products].sort().join(',')) {
        errors.push(`${ads[i].conceptId} and ${ads[j].conceptId} show the same products: vary the products across the ad set.`)
      }
    }
  }
  return errors
}

/** Check 2: within the same angle and audience, a format + hook pair already in the log can't repeat. */
export function checkAgainstLog(ad: ConceptShape, log: ConceptShape[]): string | null {
  const clash = log.find(
    (l) => l.conceptId !== ad.conceptId && norm(l.angle) === norm(ad.angle) && l.audience === ad.audience && l.format === ad.format && l.hook === ad.hook
  )
  return clash ? `${ad.conceptId} repeats format + hook (${ad.format} + ${ad.hook}) already used by ${clash.conceptId} on this angle and audience.` : null
}

/**
 * The closest existing ad in the log and the dimensions that differ. Angle is
 * a uniqueness dimension here (Step 4), so the same layout on a new angle
 * counts one difference toward the 2 needed. Same audience only (Step 4,
 * audience rule 6).
 */
export function closestExisting(ad: ConceptShape, log: ConceptShape[]): { conceptId: string; differs: Dimension[] } | null {
  let best: { conceptId: string; differs: Dimension[] } | null = null
  for (const l of log) {
    if (l.conceptId === ad.conceptId || l.audience !== ad.audience) continue
    const differs: Dimension[] = [...(norm(l.angle) === norm(ad.angle) ? [] : (['angle'] as Dimension[])), ...differingDimensions(ad, l)]
    if (!best || differs.length < best.differs.length) best = { conceptId: l.conceptId, differs }
  }
  return best
}

// Meta policy gate on formats (Step 4, compliance). Regulated categories never
// use before / after, and comparison only with the client's approval.
export function formatAllowed(format: Format, opts: { regulated: boolean; comparisonApproved: boolean }): string | null {
  if (opts.regulated && format === 'before_after') return 'Before / after is never allowed in a regulated category.'
  if (opts.regulated && format === 'comparison' && !opts.comparisonApproved) return 'Comparison is off for this regulated client unless its compliance contact approves the exact claim.'
  return null
}
