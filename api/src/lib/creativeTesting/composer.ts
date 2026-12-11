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
 * Where the headline and product go by default. Story keeps both out of the
 * top 14% and bottom 35%, where Instagram and Facebook cover the image.
 */
export const DEFAULT_LAYOUT: Record<Placement, { text: Box; product: Box }> = {
  feed: { text: { x: 0.07, y: 0.05, w: 0.86, h: 0.22 }, product: { x: 0.1, y: 0.31, w: 0.8, h: 0.63 } },
  story: {
    text: { x: 0.07, y: STORY_SAFE_ZONE.top + 0.01, w: 0.86, h: 0.15 },
    product: { x: 0.1, y: STORY_SAFE_ZONE.top + 0.18, w: 0.8, h: 1 - STORY_SAFE_ZONE.bottom - (STORY_SAFE_ZONE.top + 0.18) - 0.01 },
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
    const alpha = await sharp(fitted.data).extractChannel('alpha').toBuffer()
    const shadow = await sharp({ create: { width: fitted.info.width, height: fitted.info.height, channels: 3, background: '#000000' } })
      .joinChannel(await sharp(alpha).linear(0.35, 0).toBuffer())
      .blur(18)
      .png()
      .toBuffer()
    out.push({ input: shadow, left, top: Math.min(top + Math.round(h * 0.012), h - fitted.info.height) })
    out.push({ input: fitted.data, left, top })
  }
  return out
}

export interface ComposeInput {
  placement: Placement
  scene: Buffer
  cutouts: Buffer[]
  headline: string
  textHex: string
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
  for (const [name, b] of [['product', productBox], ['headline', textBox]] as const) {
    if (!boxInsideSafeZone(b, i.placement)) throw new Error(`The ${name} area is outside the ${i.placement === 'story' ? 'story safe zone (top 14% / bottom 35%)' : 'image'}.`)
  }
  if (!i.cutouts.length) throw new Error('At least one product cutout is needed.')
  const base = await sharp(i.scene).rotate().resize(w, h, { fit: 'cover', position: 'centre' }).removeAlpha().png().toBuffer()
  const layers = [...(await productLayers(i.cutouts, i.placement, productBox))]
  layers.push({ input: headlineLayer(i.headline, i.placement, { textHex: i.textHex, bandHex: i.bandHex, box: textBox }), left: 0, top: 0 })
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
