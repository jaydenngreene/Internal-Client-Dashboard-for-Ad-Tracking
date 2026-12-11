// Creative testing image checks (2026-12-11). Every generation request sets
// the aspect ratio as a model setting (never only in the prompt), and Kado
// measures what actually came back before anything reaches Slack.

export const PLACEMENTS = {
  feed: { ratio: '4:5', w: 4, h: 5, minWidth: 1080 }, // 1080 x 1350
  story: { ratio: '9:16', w: 9, h: 16, minWidth: 1080 }, // 1080 x 1920
} as const
export type Placement = keyof typeof PLACEMENTS

const RATIO_TOLERANCE = 0.01 // 1%: models round to multiples of 16 or so

/** Null when the image fits the placement, else the reason it doesn't. */
export function checkImageSize(width: number, height: number, placement: Placement): string | null {
  const p = PLACEMENTS[placement]
  if (!(width > 0) || !(height > 0)) return 'image has no size'
  const want = p.w / p.h
  const got = width / height
  if (Math.abs(got - want) / want > RATIO_TOLERANCE) {
    return `image is ${width}x${height} (${got.toFixed(3)}), not ${p.ratio} (${want.toFixed(3)}). Regenerate with aspect_ratio "${p.ratio}" set in the model settings.`
  }
  if (width < p.minWidth) return `image is ${width}px wide, under the ${p.minWidth}px minimum for ${p.ratio}.`
  return null
}

/**
 * Story (9:16) safe zone: text and product stay out of the top 14% and the
 * bottom 35%, where Instagram and Facebook draw their interface.
 */
export const STORY_SAFE_ZONE = { top: 0.14, bottom: 0.35 }
