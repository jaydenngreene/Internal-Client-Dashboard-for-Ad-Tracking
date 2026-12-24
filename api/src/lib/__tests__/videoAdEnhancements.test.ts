import { describe, expect, it } from 'vitest'
import { createCreativeEnhancementsOff, imageCreativeParams, rejectedFeatures, videoCreativeParams } from '../videoAds/meta'
import { CREATIVE_FEATURES_OFF } from '../creativeTesting/metaBuilder'

const ctx = { pageId: 'P', instagramId: null } as never
const base = { name: 'n', primaryText: 't', headline: 'h', description: '', cta: 'SHOP_NOW', link: 'https://x.com', urlTags: 'u=1' }

describe('uploaded ads: Advantage+ creative enhancements off', () => {
  it('image and video creatives opt out of every enhancement', () => {
    for (const p of [imageCreativeParams(ctx, { ...base, imageHash: 'H' }), videoCreativeParams(ctx, { ...base, videoId: 'V', thumbnailUrl: 'https://t' })] as any[]) {
      const feats = p.degrees_of_freedom_spec.creative_features_spec
      expect(Object.keys(feats).sort()).toEqual([...CREATIVE_FEATURES_OFF].sort())
      expect(Object.values(feats).every((v: any) => v.enroll_status === 'OPT_OUT')).toBe(true)
    }
  })

  it('a feature Meta refuses by name is dropped and the creative is tried once more', async () => {
    expect(rejectedFeatures('Invalid parameter: image_uncrop is not supported for video')).toEqual(['image_uncrop'])
    const seen: string[][] = []
    const out = await createCreativeEnhancementsOff(async (skip) => {
      seen.push(skip)
      if (!skip.length) throw new Error('image_uncrop is not supported for video ads')
      return { id: 'C1' }
    })
    expect(out.id).toBe('C1')
    expect(seen).toEqual([[], ['image_uncrop']])
    const p = videoCreativeParams(ctx, { ...base, videoId: 'V', thumbnailUrl: 'https://t', skipFeatures: ['image_uncrop'] }) as any
    expect(p.degrees_of_freedom_spec.creative_features_spec.image_uncrop).toBeUndefined()
  })

  it('any other Meta error still fails', async () => {
    await expect(createCreativeEnhancementsOff(async () => { throw new Error('Invalid page') })).rejects.toThrow('Invalid page')
  })
})
