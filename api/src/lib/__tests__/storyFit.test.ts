import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { fitStory } from '../creativeTesting/storyFit'

const W = 540, H = 960
const ad = (headline: number, button: number, buttonH = 50) =>
  sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#F1E9DC"/>` +
    `<rect x="20" y="24" width="500" height="912" fill="none" stroke="#111" stroke-width="3"/>` +
    `<rect x="90" y="${headline}" width="360" height="60" fill="#111"/><rect x="80" y="${button}" width="380" height="${buttonH}" fill="#A22"/></svg>`
  )).png().toBuffer()
/** First and last drawn row down the middle, leaving out the border. */
async function content(b: Buffer) {
  const { data, info } = await sharp(b).greyscale().raw().toBuffer({ resolveWithObject: true })
  const rows: number[] = []
  for (let y = 50; y < H - 50; y++) if (data[(y * W + W / 2) * info.channels] < 150) rows.push(y)
  return { top: rows[0] / H, bottom: rows[rows.length - 1] / H, size: await sharp(b).metadata() }
}

describe('story content fits the safe zone', () => {
  it('a button a little too low is moved up, same size image', async () => {
    const r = await fitStory(await ad(190, 615)) // ends at 69%
    const c = await content(r.scene)
    expect(r.moved).toBe(true)
    expect(c.top).toBeGreaterThanOrEqual(0.14)
    expect(c.bottom).toBeLessThanOrEqual(0.65)
    expect([c.size.width, c.size.height]).toEqual([W, H])
    const box = r.mapBox({ x: 0.2, y: 0.3, w: 0.6, h: 0.3 })
    expect(box.y).toBeLessThan(0.3)
    expect(box.y).toBeGreaterThan(0.2)
  })
  it('a little too tall: the empty middle gives way, not the words', async () => {
    const c = await content((await fitStory(await ad(170, 620))).scene)
    expect(c.top).toBeGreaterThanOrEqual(0.14)
    expect(c.bottom).toBeLessThanOrEqual(0.65)
  })
  it('already fine is left alone', async () => {
    expect((await fitStory(await ad(150, 560))).moved).toBe(false)
  })
  it('far too tall is refused', async () => {
    await expect(fitStory(await ad(100, 560, 200))).rejects.toThrow('closer together')
  })
})

describe('a short line under the product (bottom 35%)', () => {
  const withLine = (headline: number, line: number) =>
    sharp(Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#F1E9DC"/>` +
      `<rect x="90" y="${headline}" width="360" height="60" fill="#111"/><rect x="160" y="${line}" width="220" height="40" fill="#111"/></svg>`
    )).png().toBuffer()
  it('is fine where it is: nothing moves', async () => {
    expect((await fitStory(await withLine(150, 680))).moved).toBe(false) // line at 71%
  })
  it('stays put when the headline is moved', async () => {
    const r = await fitStory(await withLine(60, 680)) // headline in the top 14%
    expect(r.moved).toBe(true)
    const { data, info } = await sharp(r.scene).greyscale().raw().toBuffer({ resolveWithObject: true })
    const dark = (y: number) => data[(y * W + W / 2) * info.channels] < 150
    expect(dark(700)).toBe(true) // the line, same rows
    expect(dark(670)).toBe(false)
    const rows = [...Array(H).keys()].filter(dark)
    expect(rows[0] / H).toBeGreaterThanOrEqual(0.14)
  })
})

describe('story layout (headline and product only)', () => {
  it("gives Kado's own story layout a product space over the minimum, inside the safe zone", async () => {
    const { DEFAULT_LAYOUT, STORY_MIN_PRODUCT_H, boxInsideSafeZone } = await import('../creativeTesting/composer')
    const p = DEFAULT_LAYOUT.story.product
    expect(p.h).toBeGreaterThanOrEqual(STORY_MIN_PRODUCT_H)
    expect(boxInsideSafeZone(p, 'story')).toBe(true)
  })
})
