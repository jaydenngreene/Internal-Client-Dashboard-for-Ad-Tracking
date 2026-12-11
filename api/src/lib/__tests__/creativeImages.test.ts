import { describe, it, expect } from 'vitest'
import sharp from 'sharp'
import { boxInsideSafeZone, checkCutout, compose, DEFAULT_LAYOUT, fitHeadline, metadataProblems, removePlainBackground } from '../creativeTesting/composer'
import { compareAdText, ImageCheck, parseProductUrl, pickProductImage, usable } from '../creativeTesting/productImages'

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
  }, 30000)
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

describe('Kado background removal and the words Nano Banana wrote', () => {
  it('cuts the product off a plain backdrop and keeps white parts inside it', async () => {
    const inner = await sharp({ create: { width: 60, height: 60, channels: 3, background: '#ffffff' } }).png().toBuffer()
    const product = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#c8102e' } }).composite([{ input: inner, left: 70, top: 70 }]).png().toBuffer()
    const photo = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#ffffff' } }).composite([{ input: product, left: 100, top: 100 }]).jpeg().toBuffer()
    const cut = await removePlainBackground(photo)
    expect(await checkCutout(cut)).toBeNull()
    const { data, info } = await sharp(cut).raw().toBuffer({ resolveWithObject: true })
    const a = (x: number, y: number) => data[(y * info.width + x) * 4 + 3]
    expect(a(10, 10)).toBe(0) // backdrop gone
    expect(a(200, 200)).toBe(255) // white square inside the product kept
    expect(a(120, 120)).toBe(255) // product kept
  })
  it('refuses a busy backdrop instead of guessing', async () => {
    const noise = Buffer.alloc(200 * 200 * 3)
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 7919) % 256
    const busy = await sharp(noise, { raw: { width: 200, height: 200, channels: 3 } }).png().toBuffer()
    await expect(removePlainBackground(busy)).rejects.toThrow(/isn't plain/)
  })
  it('ad text must match the approved copy word for word', () => {
    const want = ['Your Conference. Officially Licensed.', 'Wear the Legacy.']
    expect(compareAdText(want, ['Your Conference.', 'Officially Licensed.', 'Wear the Legacy.'])).toEqual([])
    expect(compareAdText(want, ['YOUR CONFERENCE', 'OFFICIALLY LICENSED', 'WEAR THE LEGACY'])).toEqual([])
    expect(compareAdText(want, ['Your Conferance.', 'Officially Licensed.', 'Wear the Legacy.']).join(' ')).toMatch(/misspelled.*Your Conference/)
    expect(compareAdText(want, ['Your Conference.', 'Officially Licensed.', 'Wear the Legacy.', 'Shop Now']).join(' ')).toMatch(/weren't approved: shop, now/)
  })
  it('builds the ad without Kado text when Nano Banana wrote it', async () => {
    const scene = await sharp({ create: { width: 1600, height: 2000, channels: 3, background: '#F3EBDD' } }).png().toBuffer()
    const cutout = await sharp({ create: { width: 300, height: 300, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: await sharp({ create: { width: 100, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } }).png().toBuffer(), left: 100, top: 100 }]).png().toBuffer()
    const out = await compose({ placement: 'feed', scene, cutouts: [cutout], productBox: { x: 0.15, y: 0.34, w: 0.7, h: 0.55 } })
    expect((await sharp(out).metadata()).width).toBe(1080)
  }, 30000)
})

describe('design elements tested as variables', () => {
  it('checks each element is really on the ad', async () => {
    const { checkElements, checkElementVariety, elementStats } = await import('../creativeTesting/elements')
    const url = 'https://www.shopblackb4u.com/products/swac-jacket'
    expect(checkElements(['domain', 'cta_button'], ['shopblackb4u.com', 'Shop Now'], url)).toEqual([])
    expect(checkElements(['domain'], ['Shop Now'], url).join(' ')).toMatch(/shopblackb4u\.com/)
    expect(checkElements(['black_owned'], ['Family owned'], url).join(' ')).toMatch(/Black owned/)
    expect(checkElements(['catalog_claim'], ['Lots of jackets'], url).join(' ')).toMatch(/number/)
    expect(checkElements(['sparkles'], [], url).join(' ')).toMatch(/unknown element/)
    expect(checkElements([], ['Shop Now'], url).join(' ')).toMatch(/elements is empty/)
    expect(checkElementVariety([['domain'], ['domain'], ['domain']])).toMatch(/same design elements/)
    expect(checkElementVariety([['domain'], [], ['black_owned']])).toBeNull()
    const s = elementStats([
      { elements: ['domain'], spend: 50, purchases: 3, winner: true },
      { elements: [], spend: 50, purchases: 1, winner: false },
    ])
    expect(s.find((x) => x.element === 'domain')).toMatchObject({ with: { ads: 1, winners: 1, cpa: 16.67 }, without: { ads: 1, cpa: 50 } })
  })
})

describe('winners and graduation', () => {
  it('winner post has a Graduate button only approvers can use, and SCALE is CBO', async () => {
    const r = await import('../creativeTesting/results')
    const id = '576afce7-a30a-4685-9339-8150338c4b3b'
    const blocks = r.winnerBlocks({ id, client_id: 'c', concept_id: 'T_26W49_COLD_A1_01_Big_Headline_Bold_Claim', client_name: 'NBB', on_image_headline: 'Rep It', image_url: null, result_reason: '4 purchases', adset_name: 'T_26W49', daily_budget: '22.21' }) as any[]
    const btn = blocks.find((b) => b.type === 'actions').elements[0]
    expect(r.decodeGraduate(btn.action_id)).toBe(id)
    expect(r.decodeGraduate('cta:approve:' + id)).toBeNull()
    expect(r.scaleCampaignParams('SCALE_COLD_NBB', 22.21)).toMatchObject({ daily_budget: 2221, bid_strategy: 'LOWEST_COST_WITHOUT_CAP', objective: 'OUTCOME_SALES' })
    const after = r.graduatedMessage({ text: 't', blocks }, 'done') as any
    expect(after.blocks.some((b: any) => b.type === 'actions')).toBe(false)
  })
})
