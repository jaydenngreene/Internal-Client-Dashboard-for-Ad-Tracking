// Creative testing, Step 3 naming (2026-12-11). Names carry no spaces or
// symbols: words are joined by underscores, because the ad name is the
// Concept ID. The UTM template tags ads by id (utm_content={{ad.id}},
// metaBuilder.ts STANDARD_URL_TAGS), not by name. Never rename after launch.

export const AUDIENCES = ['COLD', 'RT_ATC', 'RT_VC', 'RT_WEB', 'RT_VV', 'RT_ENG', 'RT_CUST'] as const
export type Audience = (typeof AUDIENCES)[number]
export const audienceGroup = (a: Audience): 'COLD' | 'RT' => (a === 'COLD' ? 'COLD' : 'RT')

// The 14 static formats and 10 hook types, with the token each puts in a name.
export const FORMATS = {
  big_headline: 'Big_Headline',
  review: 'Review',
  comparison: 'Comparison',
  before_after: 'Before_After',
  feature_callouts: 'Feature_Callouts',
  native_ugc: 'Native_UGC',
  screenshot: 'Screenshot', // notes app, iMessage, tweet
  meme: 'Meme',
  problem_solution: 'Problem_Solution',
  stat: 'Stat',
  founder_note: 'Founder_Note',
  flat_lay: 'Flat_Lay', // unboxing or flat lay
  faq_myth: 'FAQ_Myth',
  listicle: 'Listicle',
} as const
export type Format = keyof typeof FORMATS

export const HOOKS = {
  question: 'Question',
  bold_claim: 'Bold_Claim',
  stat: 'Stat',
  callout: 'Callout',
  objection_flip: 'Objection_Flip',
  customer_quote: 'Customer_Quote',
  curiosity_gap: 'Curiosity_Gap',
  comparison: 'Comparison',
  offer_urgency: 'Offer_Urgency',
  pov: 'POV',
} as const
export type Hook = keyof typeof HOOKS

const NAME_RE = /^[A-Za-z0-9]+(_[A-Za-z0-9]+)*$/

export function isValidName(s: string): boolean {
  return NAME_RE.test(s) && s.length <= 200
}

/** "Bloat pain & relief" -> "Bloat_Pain_Relief". */
export function namePart(s: string): string {
  return s
    .replace(/&/g, ' ')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => (w === w.toUpperCase() ? w : w[0].toUpperCase() + w.slice(1)))
    .join('_')
}

/** ISO week code for a date: 2026-12-14 -> "26W51". */
export function weekCode(date: string): string {
  const d = new Date(`${date}T12:00:00Z`)
  const day = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - day) // Thursday of this ISO week
  const year = d.getUTCFullYear()
  const dayOfYear = Math.floor((Date.UTC(year, d.getUTCMonth(), d.getUTCDate()) - Date.UTC(year, 0, 1)) / 86400000)
  const week = Math.floor(dayOfYear / 7) + 1
  return `${String(year).slice(2)}W${String(week).padStart(2, '0')}`
}

export function testCampaignName(group: 'COLD' | 'RT', brand: string): string {
  return `TEST_${group}_${namePart(brand)}`
}
export function scaleCampaignName(group: 'COLD' | 'RT', brand: string): string {
  return `SCALE_${group}_${namePart(brand)}`
}

export function testAdsetName(p: { launchDate: string; audience: Audience; slot: number; angle: string }): string {
  return `T_${weekCode(p.launchDate)}_${p.audience}_A${p.slot}_${namePart(p.angle)}`
}

export function testAdName(p: { launchDate: string; audience: Audience; slot: number; n: number; format: Format; hook: Hook }): string {
  return `T_${weekCode(p.launchDate)}_${p.audience}_A${p.slot}_${String(p.n).padStart(2, '0')}_${FORMATS[p.format]}_${HOOKS[p.hook]}`
}

/**
 * Iterations (2026-12-11): new hooks on a proven ad's same image, in their own
 * ad set in the TEST campaign. One per week per audience: T_26W51_COLD_ITER.
 */
export const ITERATION_MARKER = 'ITER'
export function iterationAdsetName(p: { launchDate: string; audience: Audience }): string {
  return `T_${weekCode(p.launchDate)}_${p.audience}_${ITERATION_MARKER}`
}

/**
 * An iteration ad: I<k> in place of A<slot>, where k numbers the source ads in
 * the week's iteration ad set and nn the hooks on that source:
 * T_26W51_COLD_I1_02_Native_UGC_Objection_Flip.
 */
export function iterationAdName(p: { launchDate: string; audience: Audience; source: number; n: number; format: Format; hook: Hook }): string {
  return `T_${weekCode(p.launchDate)}_${p.audience}_I${p.source}_${String(p.n).padStart(2, '0')}_${FORMATS[p.format]}_${HOOKS[p.hook]}`
}

/**
 * New versions of one winning ad, asked for in Slack: their own ad set in the
 * TEST campaign (T_26W51_COLD_V1_Ali_Hoodie), V<k> for the week's k-th ad.
 */
export function variationAdsetName(p: { launchDate: string; audience?: Audience; source: number; adName: string }): string {
  return `T_${weekCode(p.launchDate)}_${p.audience ?? 'COLD'}_V${p.source}_${namePart(p.adName).slice(0, 80).replace(/_+$/, '') || 'Ad'}`
}
export function variationAdName(p: { launchDate: string; audience?: Audience; source: number; n: number; format: Format; hook: Hook; catalog?: boolean }): string {
  return `T_${weekCode(p.launchDate)}_${p.audience ?? 'COLD'}_V${p.source}_${String(p.n).padStart(2, '0')}_${p.catalog ? 'Catalog' : FORMATS[p.format]}_${HOOKS[p.hook]}`
}

const AUDIENCE_RE = AUDIENCES.join('|')
const TEST_AD_RE = new RegExp(`^T_\\d{2}W\\d{2}_(${AUDIENCE_RE})_(A|I|V)([1-9]\\d?)_(\\d{2})_[A-Za-z0-9]+(_[A-Za-z0-9]+)*$`)
const TEST_ADSET_RE = new RegExp(`^T_\\d{2}W\\d{2}_(${AUDIENCE_RE})_([AV][1-9]\\d?_[A-Za-z0-9]+(_[A-Za-z0-9]+)*|${ITERATION_MARKER})$`)

/** A test ad name in Kado's format: an angle slot (A1) or an iteration (I1) ad. */
export function isTestAdName(s: string): boolean {
  return isValidName(s) && TEST_AD_RE.test(s)
}
/** A test ad set name: an angle slot (T_26W51_COLD_A1_Angle) or the week's iteration ad set (T_26W51_COLD_ITER). */
export function isTestAdsetName(s: string): boolean {
  return isValidName(s) && TEST_ADSET_RE.test(s)
}
/** Whether a test ad name is an iteration (I<k>) ad. */
export function isIterationAdName(s: string): boolean {
  const m = TEST_AD_RE.exec(s)
  return !!m && m[2] === 'I'
}

/** Winner ad set: WIN_COLD_2612_W2 (year, month, week of the month). */
export function winnerAdsetName(audience: Audience, date: string): string {
  const [y, m, d] = date.split('-')
  return `WIN_${audience}_${y.slice(2)}${m}_W${Math.ceil(Number(d) / 7)}`
}
