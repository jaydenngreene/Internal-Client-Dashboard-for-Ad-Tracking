import path from 'node:path'
import fs from 'node:fs'
import sharp from 'sharp'
import { Resvg } from '@resvg/resvg-js'
import { STORY_SAFE_ZONE } from './imageChecks'

// The finished ad image (2026-12-11). Higgsfield makes the scene only (no
// product, no words), at the right aspect ratio set in the model settings.
// Kado then puts the REAL product photo on it (a cutout of the approved
// product-page photo, never regenerated) and sets the on-image headline in
// type, so the copy is exactly what was approved. The output is re-encoded,
// which drops every bit of metadata (EXIF, XMP, C2PA, AI tags).

export type Placement = 'feed' | 'story'
export const CANVAS: Record<Placement, { w: number; h: number }> = {
  feed: { w: 1080, h: 1350 }, // 4:5
  story: { w: 1080, h: 1920 }, // 9:16
}

/** Fractions of the canvas. */
export interface Box { x: number; y: number; w: number; h: number }

/**
 * Smallest story product space, as a share of the height (2026-12-13, Jayden:
 * the product came out tiny under a headline, button and trust lines). The
 * story ad carries the headline only, so the product can fill most of the
 * band between the top 14% and the bottom 35%.
 */
export const STORY_MIN_PRODUCT_H = 0.27

/**
 * Where the headline and product go by default. Story keeps both out of the
 * top 14% and bottom 35%, where Instagram and Facebook cover the image.
 */
export const DEFAULT_LAYOUT: Record<Placement, { text: Box; product: Box }> = {
  feed: { text: { x: 0.07, y: 0.05, w: 0.86, h: 0.22 }, product: { x: 0.1, y: 0.31, w: 0.8, h: 0.63 } },
  story: {
    text: { x: 0.07, y: STORY_SAFE_ZONE.top + 0.01, w: 0.86, h: 0.12 },
    product: { x: 0.08, y: STORY_SAFE_ZONE.top + 0.15, w: 0.84, h: 1 - STORY_SAFE_ZONE.bottom - (STORY_SAFE_ZONE.top + 0.15) - 0.01 },
  },
}

export function boxInsideSafeZone(b: Box, placement: Placement): boolean {
  if (b.x < 0 || b.y < 0 || b.x + b.w > 1.0001 || b.y + b.h > 1.0001 || b.w <= 0 || b.h <= 0) return false
  if (placement === 'story') return b.y >= STORY_SAFE_ZONE.top - 0.0001 && b.y + b.h <= 1 - STORY_SAFE_ZONE.bottom + 0.0001
  return true
}

const FONT_DIR = path.join(__dirname, '../../../assets/fonts')
const FONT_FILES = ['Anton-Regular.ttf', 'Inter-Variable.ttf'].map((f) => path.join(FONT_DIR, f)).filter((f) => fs.existsSync(f))
const FONT_FAMILY = 'Anton'

const xmlEsc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function svgRender(svg: string): Resvg {
  return new Resvg(svg, { font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: FONT_FAMILY } })
}

/** Width in px of one line of headline type at a size. */
export function measureLine(text: string, size: number): number {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="${Math.ceil(size * 2)}"><text x="0" y="${size}" font-family="${FONT_FAMILY}" font-size="${size}">${xmlEsc(text)}</text></svg>`
  const box = svgRender(svg).getBBox()
  return box ? box.width : text.length * size * 0.5
}

/** The biggest size where the headline fits the box in at most 3 lines. */
export function fitHeadline(text: string, boxW: number, boxH: number, maxSize = 140, minSize = 40): { size: number; lines: string[] } {
  const words = text.trim().toUpperCase().split(/\s+/).filter(Boolean)
  for (let size = maxSize; size >= minSize; size -= 4) {
    const lines: string[] = []
    let cur = ''
    let fits = true
    for (const w of words) {
      const next = cur ? `${cur} ${w}` : w
      if (measureLine(next, size) <= boxW) cur = next
      else {
        if (!cur) { fits = false; break } // one word wider than the box
        lines.push(cur)
        cur = w
      }
    }
    if (cur) lines.push(cur)
    const lineH = size * 1.08
    if (fits && lines.length <= 3 && lines.length * lineH <= boxH) return { size, lines }
  }
  throw new Error(`The headline "${text}" doesn't fit at a readable size. Shorten it.`)
}

/** The headline as a transparent PNG layer the size of the canvas. */
export function headlineLayer(text: string, placement: Placement, opts: { textHex: string; bandHex?: string | null; box?: Box }): Buffer {
  const { w, h } = CANVAS[placement]
  const b = opts.box ?? DEFAULT_LAYOUT[placement].text
  const pad = opts.bandHex ? 0.04 * w : 0
  const fit = fitHeadline(text, b.w * w - 2 * pad, b.h * h - 2 * pad)
  const lineH = fit.size * 1.08
  const blockH = fit.lines.length * lineH
  const top = b.y * h + (b.h * h - blockH) / 2
  const cx = (b.x + b.w / 2) * w
  const widest = Math.max(...fit.lines.map((l) => measureLine(l, fit.size)))
  const band = opts.bandHex
    ? `<rect x="${cx - widest / 2 - pad}" y="${top - pad * 0.6}" width="${widest + 2 * pad}" height="${blockH + pad * 1.2}" rx="${pad * 0.6}" fill="${opts.bandHex}" fill-opacity="0.9"/>`
    : ''
  const shadow = opts.bandHex ? '' : ` filter="url(#s)"`
  const tspans = fit.lines
    .map((l, i) => `<tspan x="${cx}" y="${top + fit.size * 0.92 + i * lineH}">${xmlEsc(l)}</tspan>`)
    .join('')
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">` +
    `<defs><filter id="s" x="-10%" y="-10%" width="120%" height="130%"><feDropShadow dx="0" dy="3" stdDeviation="6" flood-color="#000" flood-opacity="0.45"/></filter></defs>` +
    band +
    `<text font-family="${FONT_FAMILY}" font-size="${fit.size}" fill="${opts.textHex}" text-anchor="middle"${shadow}>${tspans}</text></svg>`
  return Buffer.from(svgRender(svg).render().asPng())
}

/**
 * Background removal done by Kado (2026-12-11, Jayden): for product photos on
 * a plain backdrop (white, cream, any solid color), which is what the
 * product-page check prefers. Everything connected to the photo's edges that
 * matches the backdrop color is removed; light parts inside the product (white
 * lettering, a white collar) stay because they aren't connected to the edge
 * through backdrop-colored pixels. A busy backdrop is refused rather than
 * guessed at.
 */
export async function removePlainBackground(photo: Buffer, tolerance = 30): Promise<Buffer> {
  const { data, info } = await sharp(photo).rotate().removeAlpha().toColourspace('srgb').raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true })
  const { width: W, height: H } = info
  const C = info.channels
  const at = (i: number) => [data[i * C], data[i * C + 1], data[i * C + 2]]

  // The backdrop color: the median of the border pixels, which must agree.
  const border: number[] = []
  for (let x = 0; x < W; x++) border.push(x, (H - 1) * W + x)
  for (let y = 0; y < H; y++) border.push(y * W, y * W + W - 1)
  const med = [0, 1, 2].map((k) => {
    const v = border.map((i) => data[i * C + k]).sort((a, b) => a - b)
    return v[Math.floor(v.length / 2)]
  })
  const dist = (i: number) => {
    const [r, g, b] = at(i)
    return Math.sqrt((r - med[0]) ** 2 + (g - med[1]) ** 2 + (b - med[2]) ** 2)
  }
  const matching = border.filter((i) => dist(i) <= tolerance).length / border.length
  if (matching < 0.9) throw new Error(`The product photo's background isn't plain (${Math.round(matching * 100)}% of the edge matches). Use a plain background photo, or remove the background with Higgsfield and send the cutout.`)

  // Flood fill the backdrop from the edges.
  const bg = new Uint8Array(W * H)
  const queue = new Int32Array(W * H)
  let head = 0, tail = 0
  for (const i of border) if (!bg[i] && dist(i) <= tolerance) { bg[i] = 1; queue[tail++] = i }
  while (head < tail) {
    const i = queue[head++]
    const x = i % W, y = (i - x) / W
    for (const n of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1]) {
      if (n >= 0 && !bg[n] && dist(n) <= tolerance) { bg[n] = 1; queue[tail++] = n }
    }
  }
  // Eat the photo's light edge pixels (the halo between product and backdrop):
  // two passes that grow the backdrop into neighbors still close to its color.
  for (let pass = 0; pass < 3; pass++) {
    const grow: number[] = []
    for (let i = 0; i < W * H; i++) {
      if (bg[i]) continue
      const x = i % W
      const nearBg = (x > 0 && bg[i - 1]) || (x < W - 1 && bg[i + 1]) || (i >= W && bg[i - W]) || (i + W < W * H && bg[i + W])
      if (nearBg && dist(i) <= tolerance * 4) grow.push(i)
    }
    for (const i of grow) bg[i] = 1
    tail += grow.length
  }
  const kept = 1 - tail / (W * H)
  if (kept < 0.05) throw new Error('Background removal left almost nothing of the product. Use a different product photo.')

  // Soft edge: pixels next to the backdrop that are close to its color fade out.
  const rgba = Buffer.alloc(W * H * 4)
  for (let i = 0; i < W * H; i++) {
    const [r, g, b] = at(i)
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b
    let a = bg[i] ? 0 : 255
    if (!bg[i]) {
      const x = i % W
      const nearBg = (x > 0 && bg[i - 1]) || (x < W - 1 && bg[i + 1]) || (i >= W && bg[i - W]) || (i + W < W * H && bg[i + W])
      if (nearBg) a = Math.max(0, Math.min(255, Math.round(((dist(i) - tolerance) / (tolerance * 2)) * 255)))
    }
    rgba[i * 4 + 3] = a
  }
  return sharp(rgba, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer()
}

/** A product cutout must really be cut out: transparent corners. */
export async function checkCutout(buf: Buffer): Promise<string | null> {
  const img = sharp(buf)
  const meta = await img.metadata()
  if (!meta.hasAlpha) return 'The product cutout has no transparent background. Run background removal on the product photo first.'
  const { data, info } = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const alphaAt = (x: number, y: number) => data[(y * info.width + x) * info.channels + 3]
  const corners = [alphaAt(0, 0), alphaAt(info.width - 1, 0), alphaAt(0, info.height - 1), alphaAt(info.width - 1, info.height - 1)]
  if (corners.some((a) => a > 16)) return 'The product cutout still has background in its corners. Run background removal again.'
  return null
}

/**
 * Pull the cutout's edge in a touch, so the old photo background doesn't show
 * as a light halo around the product on a dark scene.
 */
export async function defringe(png: Buffer): Promise<Buffer> {
  const { data, info } = await sharp(png).ensureAlpha().raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true })
  const tight = await sharp(png).ensureAlpha().extractChannel(3).blur(1.2).linear(1.6, -0.6 * 255).raw({ depth: 'uchar' }).toBuffer()
  const ch = info.channels // 4
  for (let i = 0; i < info.width * info.height; i++) data[i * ch + 3] = tight[i]
  return sharp(data, { raw: { width: info.width, height: info.height, channels: ch } }).png().toBuffer()
}

/** Products placed in the box, bottom-aligned, side by side, each with a soft shadow. */
async function productLayers(cutouts: Buffer[], placement: Placement, box: Box): Promise<sharp.OverlayOptions[]> {
  const { w, h } = CANVAS[placement]
  const bx = box.x * w, by = box.y * h, bw = box.w * w, bh = box.h * h
  const n = cutouts.length
  const gap = n > 1 ? bw * 0.03 : 0
  const cellW = (bw - gap * (n - 1)) / n
  const out: sharp.OverlayOptions[] = []
  for (let i = 0; i < n; i++) {
    const trimmed = await defringe(await sharp(cutouts[i]).ensureAlpha().trim({ threshold: 1 }).png().toBuffer())
    const fitted = await sharp(trimmed).resize(Math.round(cellW), Math.round(bh), { fit: 'inside' }).png().toBuffer({ resolveWithObject: true })
    const left = Math.round(bx + i * (cellW + gap) + (cellW - fitted.info.width) / 2)
    const top = Math.round(by + bh - fitted.info.height)
    // Shadow: the product's own outline in black, blurred, a little lower.
    // Padded first, so the blur isn't cut off at the edge of the layer.
    const pad = 40
    const silhouette = await sharp(fitted.data).ensureAlpha().raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true })
    for (let k = 0; k < silhouette.info.width * silhouette.info.height; k++) {
      const o = k * 4
      silhouette.data[o] = 0; silhouette.data[o + 1] = 0; silhouette.data[o + 2] = 0
      silhouette.data[o + 3] = Math.round(silhouette.data[o + 3] * 0.3)
    }
    const shadow = await sharp(silhouette.data, { raw: { width: silhouette.info.width, height: silhouette.info.height, channels: 4 } })
      .extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .blur(16)
      .png()
      .toBuffer()
    const sw = fitted.info.width + 2 * pad, sh = fitted.info.height + 2 * pad
    const sTop = top - pad + Math.round(h * 0.012), sLeft = left - pad
    // Clip to the canvas (sharp refuses overlays that hang off the edge).
    const cut = {
      left: Math.max(0, -sLeft), top: Math.max(0, -sTop),
      width: Math.min(sw, w - sLeft) - Math.max(0, -sLeft), height: Math.min(sh, h - sTop) - Math.max(0, -sTop),
    }
    if (cut.width > 0 && cut.height > 0) {
      out.push({ input: await sharp(shadow).extract(cut).png().toBuffer(), left: Math.max(0, sLeft), top: Math.max(0, sTop) })
    }
    out.push({ input: fitted.data, left, top })
  }
  return out
}

export interface ComposeInput {
  placement: Placement
  scene: Buffer
  cutouts: Buffer[]
  /**
   * Leave out when Nano Banana made the whole ad, words included (the
   * default since 2026-12-11): Kado then only places the product. When set,
   * Kado sets the headline in type itself (fallback when the model keeps
   * misspelling it).
   */
  headline?: string | null
  textHex?: string
  bandHex?: string | null
  textBox?: Box
  productBox?: Box
}

/** The finished JPEG: scene, real products, headline. No metadata at all. */
export async function compose(i: ComposeInput): Promise<Buffer> {
  const { w, h } = CANVAS[i.placement]
  const layout = DEFAULT_LAYOUT[i.placement]
  const productBox = i.productBox ?? layout.product
  const textBox = i.textBox ?? layout.text
  for (const [name, b] of (i.headline ? [['product', productBox], ['headline', textBox]] : [['product', productBox]]) as [string, Box][]) {
    if (!boxInsideSafeZone(b, i.placement)) throw new Error(`The ${name} area is outside the ${i.placement === 'story' ? 'story safe zone (top 14% / bottom 35%)' : 'image'}.`)
  }
  if (!i.cutouts.length) throw new Error('At least one product cutout is needed.')
  const base = await sharp(i.scene).rotate().resize(w, h, { fit: 'cover', position: 'centre' }).removeAlpha().png().toBuffer()
  const layers = [...(await productLayers(i.cutouts, i.placement, productBox))]
  if (i.headline) layers.push({ input: headlineLayer(i.headline, i.placement, { textHex: i.textHex ?? '#000000', bandHex: i.bandHex, box: textBox }), left: 0, top: 0 })
  return sharp(base).composite(layers).flatten({ background: '#ffffff' }).jpeg({ quality: 90, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer()
}

/** Proof the output carries no metadata: no EXIF, XMP, IPTC, ICC, and no AI/C2PA markers in the bytes. */
export async function metadataProblems(buf: Buffer): Promise<string[]> {
  const m = await sharp(buf).metadata()
  const out: string[] = []
  if (m.exif) out.push('EXIF')
  if (m.xmp) out.push('XMP')
  if (m.iptc) out.push('IPTC')
  if (m.icc) out.push('ICC profile')
  const text = buf.toString('latin1').toLowerCase()
  for (const marker of ['c2pa', 'jumbf', 'higgsfield', 'trainedalgorithmicmedia', 'midjourney', 'openai', 'gemini', 'google ai', 'synthid']) {
    if (text.includes(marker)) out.push(`"${marker}" marker`)
  }
  return out
}
