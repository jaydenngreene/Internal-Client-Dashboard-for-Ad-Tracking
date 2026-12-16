import { describe, it, expect } from 'vitest'
import { creativeCopy } from '../facebook'

describe("an ad's copy, wherever Meta keeps it", () => {
  it('standard link ads: object_story_spec.link_data', () => {
    expect(creativeCopy({ object_story_spec: { link_data: { message: 'Body', name: 'Head', description: 'Desc', link: 'https://x.com/p' } } })).toMatchObject({
      primaryText: 'Body', headline: 'Head', description: 'Desc', landingPageUrl: 'https://x.com/p',
    })
  })

  it('dynamic creative ads: the first non-empty text in asset_feed_spec', () => {
    const c = creativeCopy({
      asset_feed_spec: {
        bodies: [{ text: '  ' }, { text: 'Homecoming is coming' }, { text: 'Second body' }],
        titles: [{ text: 'Gifts for the HBCU Grad' }],
        descriptions: [{ text: '2 hats ship free.' }],
        link_urls: [{}, { website_url: 'https://nothingbutbuckets.com/collections/hbcu-bucket-hats' }],
      },
    })
    expect(c).toMatchObject({
      primaryText: 'Homecoming is coming', headline: 'Gifts for the HBCU Grad', description: '2 hats ship free.', landingPageUrl: 'https://nothingbutbuckets.com/collections/hbcu-bucket-hats',
    })
  })

  it('video ads: title, message, the link description and the CTA link', () => {
    const c = creativeCopy({
      title: 'Old title',
      object_story_spec: { video_data: { title: 'Trojans, This Is Your Hat', link_description: 'Handmade VSU bucket hat.', call_to_action: { value: { link: 'https://x.com/vsu' } } } },
      asset_feed_spec: { bodies: [] },
    })
    expect(c).toMatchObject({ headline: 'Trojans, This Is Your Hat', primaryText: null, description: 'Handmade VSU bucket hat.', landingPageUrl: 'https://x.com/vsu' })
  })

  it('object_story_spec wins over the feed, and the old top-level fields come last', () => {
    expect(creativeCopy({ body: 'top body', title: 'top title', asset_feed_spec: { bodies: [{ text: 'feed body' }] } })).toMatchObject({ primaryText: 'feed body', headline: 'top title' })
    expect(creativeCopy({ body: 'top body', object_story_spec: { link_data: { message: 'story body' } }, asset_feed_spec: { bodies: [{ text: 'feed body' }] } }).primaryText).toBe('story body')
  })

  it('no copy anywhere stays empty', () => {
    expect(creativeCopy({})).toMatchObject({ primaryText: null, headline: null, description: null, landingPageUrl: null, isCatalog: false })
  })
})
