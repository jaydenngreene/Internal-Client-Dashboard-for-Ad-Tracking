import { describe, it, expect } from 'vitest'
import sharp from 'sharp'
import { boxInsideSafeZone, checkCutout, compose, DEFAULT_LAYOUT, fitHeadline, metadataProblems } from '../creativeTesting/composer'
import { ImageCheck, parseProductUrl, pickProductImage, usable } from '../creativeTesting/productImages'

const chk = (o: Partial<ImageCheck>): ImageCheck => ({ image_url: 'u', position: 0, view: 'front', has_person: false, product_only: true, plain_background: true, note: null, ...o })

describe('product photos: PDP only, no people, front first', () => {
  it('reads the product page link', () => {
    expect(parseProductUrl('https://nothingbutbuckets.com/products/famu-rattlers?variant=1')).toEqual({ origin: 'https://nothingbutbuckets.com', handle: 'famu-rattlers' })
    expect(parseProductUrl('https://nothingbutbuckets.com/collections/best-sellers')).toBeNull()
  })
  it('never a photo with a person, never the back', () => {
    expect(usable(chk({ has_person: true }))).toBe(false)
    expect(usable(chk({ view: 'back' }))).toBe(false)
    expect(usable(chk({ product_only: false }))).toBe(false)
    expect(usable(chk({}))).toBe(true)
  })
  it('picks the first front product-only photo in page order, plain background preferred', () => {
    const list = [chk({ image_url: 'back', view: 'back' }), chk({ image_url: 'model', has_person: true }), chk({ image_url: 'front-scene', plain_background: false }), chk({ image_url: 'front-plain' })]
    expect(pickProductImage(list)!.image_url).toBe('front-plain')
    expect(pickProductImage([chk({ image_url: 'a', view: 'back' })])).toBeNull()
  })
})

describe('composer', () => {
  it('default layouts keep story text and product out of the top 14% and bottom 35%', () => {
    expect(boxInsideSafeZone(DEFAULT_LAYOUT.story.text, 'story')).toBe(true)
    expect(boxInsideSafeZone(DEFAULT_LAYOUT.story.product, 'story')).toBe(true)
    expect(boxInsideSafeZone({ x: 0.1, y: 0.05, w: 0.8, h: 0.1 }, 'story')).toBe(false)
    expect(boxInsideSafeZone({ x: 0.1, y: 0.5, w: 0.8, h: 0.3 }, 'story')).toBe(false)
  })
  it('fits a headline in 3 lines or says to shorten it', () => {
    const f = fitHeadline('Rattler Pride You Can Wear', 930, 300)
    expect(f.lines.length).toBeLessThanOrEqual(3)
    expect(f.lines.join(' ')).toBe('RATTLER PRIDE YOU CAN WEAR')
    expect(() => fitHeadline('word '.repeat(40), 900, 200)).toThrow(/Shorten/)
  })
  it('refuses a cutout that still has its background', async () => {
    const opaque = await sharp({ create: { width: 50, height: 50, channels: 3, background: '#ffffff' } }).png().toBuffer()
    expect(await checkCutout(opaque)).toMatch(/no transparent background/)
  })
  it('builds 4:5 and 9:16 JPEGs with no metadata, even from a scene full of EXIF', async () => {
    const scene = await sharp({ create: { width: 1600, height: 2000, channels: 3, background: '#0B1D4F' } })
      .withMetadata({ exif: { IFD0: { Software: 'Higgsfield AI', Artist: 'generator' } } }).jpeg().toBuffer()
    expect((await sharp(scene).metadata()).exif).toBeDefined()
    const product = await sharp({ create: { width: 400, height: 300, channels: 4, background: { r: 255, g: 100, b: 0, alpha: 1 } } }).png().toBuffer()
    const cutout = await sharp({ create: { width: 600, height: 500, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: product, left: 100, top: 100 }]).png().toBuffer()
    expect(await checkCutout(cutout)).toBeNull()
    for (const p of ['feed', 'story'] as const) {
      const out = await compose({ placement: p, scene, cutouts: [cutout], headline: 'Your school on your head', textHex: '#EFE8DC' })
      const m = await sharp(out).metadata()
      expect([m.format, m.width, m.height]).toEqual(['jpeg', 1080, p === 'feed' ? 1350 : 1920])
      expect(await metadataProblems(out)).toEqual([])
    }
  }, 30000)
})
