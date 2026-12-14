import sharp from 'sharp'
import { STORY_SAFE_ZONE } from './imageChecks'
import type { Box } from './composer'

// Image models can't place things to the percent: a 9:16 often comes back with
// the button a little under the safe zone (2026-12-12, Ali_Hoodie: 69%, limit
// 65%). Kado moves it instead of paying for another try. Only the PLAIN paper
// above, between and below the content is squeezed or stretched, top to bottom,
// so words, buttons and a border's side lines never change shape.

/** Rows [from, to) and where they end up. */
interface Band { from: number; to: number; size: number }
export interface StoryFit { scene: Buffer; moved: boolean; mapBox: (b: Box) => Box }

const TOP = STORY_SAFE_ZONE.top + 0.008
const BOTTOM = 1 - STORY_SAFE_ZONE.bottom - 0.008
const EDGE = 0.08 // a thin line this close to the edge is a border, not content
const MAX_SQUEEZE = 0.35 // of the empty product space
const FOOTER_MAX_H = 0.07 // a line under the product at most this tall stays put

/** Which rows have something drawn on them, judged against that row's own background. */
async function inkRows(scene: Buffer): Promise<{ ink: boolean[]; w: number; h: number }> {
  const { data, info } = await sharp(scene).removeAlpha().toColourspace('srgb').greyscale().raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true })
  const { width: w, height: h, channels: c } = info
  const x0 = Math.round(w * 0.1), x1 = Math.round(w * 0.9)
  const ink: boolean[] = []
  for (let y = 0; y < h; y++) {
    const hist = new Uint32Array(256)
    for (let x = x0; x < x1; x++) hist[data[(y * w + x) * c]]++
    let seen = 0, med = 0
    while (med < 255 && (seen += hist[med]) < (x1 - x0) / 2) med++
    let far = 0
    for (let v = 0; v < 256; v++) if (Math.abs(v - med) > 60) far += hist[v]
    // A button fills the row, so its own color is the median: compare with the paper at the very side too.
    const side = data[(y * w + Math.round(w * 0.07)) * c]
    ink.push(far > (x1 - x0) * 0.004 || Math.abs(side - med) > 60)
  }
  return { ink, w, h }
}

/** Runs of drawn rows, joined when only a hair apart. */
function runs(ink: boolean[], join: number): [number, number][] {
  const out: [number, number][] = []
  ink.forEach((on, y) => {
    if (!on) return
    const last = out[out.length - 1]
    if (last && y - last[1] <= join) last[1] = y + 1
    else out.push([y, y + 1])
  })
  return out
}

/**
 * Move a 9:16 ad's content inside the safe zone. Leaves the image alone when it
 * already fits, or when there's no plain space to work with (a photo scene).
 * Throws when the content is simply too tall.
 */
export async function fitStory(scene: Buffer): Promise<StoryFit> {
  const same: StoryFit = { scene, moved: false, mapBox: (b) => b }
  const upright = await sharp(scene).rotate().removeAlpha().png().toBuffer()
  const { ink, h, w } = await inkRows(upright)
  const all = runs(ink, Math.round(h * 0.003))
  const isBorder = ([a, b]: [number, number]) => b - a < h * 0.012 && (b < h * EDGE || a > h * (1 - EDGE))
  const content = all.filter((r) => !isBorder(r))
  if (!content.length) return same
  // One short line under the product, in the bottom 35% (2026-12-14, Jayden:
  // "Black owned", "50+ designs"). Instagram may cover it, and that's fine:
  // Kado leaves it where it is and fits the rest.
  const last = content[content.length - 1]
  const footer = content.length > 1 && last[0] >= h * (1 - STORY_SAFE_ZONE.bottom) && last[1] - last[0] <= h * FOOTER_MAX_H ? content.pop()! : null
  const top = content[0][0], bottom = content[content.length - 1][1]
  if (top >= h * STORY_SAFE_ZONE.top && bottom <= h * (1 - STORY_SAFE_ZONE.bottom)) return same

  const pad = Math.round(h * 0.004)
  const upper = Math.max(0, ...all.filter((r) => isBorder(r) && r[1] < h * EDGE).map((r) => r[1] + pad))
  const lower = Math.min(h, ...all.filter((r) => isBorder(r) && r[0] > h * (1 - EDGE)).map((r) => r[0] - pad))
  // Content right up to the edge: a photo or a full-page drawing, nothing plain to squeeze.
  if (top - pad - upper < h * 0.02 || lower - bottom - pad < h * 0.02) return same

  // Too tall: take the extra out of the biggest empty gap (the product space).
  const extra = Math.max(0, bottom - top - Math.floor(h * (BOTTOM - TOP)))
  let gap: [number, number] | null = null
  for (let i = 1; i < content.length; i++) {
    const g: [number, number] = [content[i - 1][1] + pad, content[i][0] - pad]
    if (!gap || g[1] - g[0] > gap[1] - gap[0]) gap = g
  }
  if (extra && (!gap || extra > (gap[1] - gap[0]) * MAX_SQUEEZE)) {
    throw new Error(`The story ad's words and button are ${Math.round(((bottom - top) / h) * 100)}% of the height; at most 51% fits between the top 14% and bottom 35%. Regenerate it with everything closer together.`)
  }
  const span = bottom - top - extra
  const newTop = Math.round(Math.min(Math.max(top, h * TOP), h * BOTTOM - span))

  const bands: Band[] = []
  const add = (from: number, to: number, size = to - from) => { if (to > from && size > 0) bands.push({ from, to, size }) }
  add(0, upper)
  add(upper, top - pad, newTop - pad - upper)
  if (extra && gap) {
    add(top - pad, gap[0])
    add(gap[0], gap[1], gap[1] - gap[0] - extra)
    add(gap[1], bottom + pad)
  } else add(top - pad, bottom + pad)
  const used = bands.reduce((n, b) => n + b.size, 0)
  if (footer) {
    // The plain paper above the line under the product takes the difference; the line keeps its place.
    const fTop = footer[0] - pad
    const room = fTop - used
    if (room < h * 0.01) throw new Error("The story ad's line under the product sits too close to the product space. Regenerate it with that line lower, in the bottom 35%.")
    add(bottom + pad, fTop, room)
    add(fTop, lower)
  } else add(bottom + pad, lower, lower - used)
  add(lower, h)

  const layers: sharp.OverlayOptions[] = []
  let y = 0
  for (const b of bands) {
    const part = sharp(upright).extract({ left: 0, top: b.from, width: w, height: b.to - b.from })
    layers.push({ input: await (b.size === b.to - b.from ? part : part.resize(w, b.size, { fit: 'fill' })).png().toBuffer(), left: 0, top: y })
    y += b.size
  }
  const moved = await sharp({ create: { width: w, height: h, channels: 3, background: '#ffffff' } }).composite(layers).png().toBuffer()
  const mapY = (f: number) => {
    const row = f * h
    let at = 0
    for (const b of bands) {
      if (row <= b.to) return (at + ((row - b.from) / (b.to - b.from)) * b.size) / h
      at += b.size
    }
    return f
  }
  return { scene: moved, moved: true, mapBox: (b) => { const t = mapY(b.y); return { ...b, y: t, h: mapY(b.y + b.h) - t } } }
}
