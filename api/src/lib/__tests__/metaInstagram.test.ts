import { describe, it, expect } from 'vitest'
import { findInstagramId, instagramFromAds } from '../metaInstagram'

const ad = (page: string, ig?: string) => ({ creative: { ...(ig ? { instagram_user_id: ig } : {}), object_story_spec: { page_id: page } } })

describe('Instagram account for new ads', () => {
  it('comes from the ads already running on the page, only when they agree', () => {
    expect(instagramFromAds([ad('P', '1'), ad('P', '1'), ad('OTHER', '2'), ad('P')], 'P')).toBe('1')
    expect(instagramFromAds([ad('P', '1'), ad('P', '2')], 'P')).toBeNull()
    expect(instagramFromAds([ad('OTHER', '2')], 'P')).toBeNull()
  })
  it('uses live ads, never the ad account list (it can hold an agency account)', async () => {
    const graph = (list: unknown[], ads: unknown[]) => async (_m: string, path: string) => ({ data: path.endsWith('/ads') ? ads : list })
    expect(await findInstagramId(graph([{ id: '9' }], [ad('P', '1')]), 'act_1', 't', 'P')).toBe('1')
    expect(await findInstagramId(graph([{ id: '9' }], []), 'act_1', 't', 'P')).toBeNull()
    expect(await findInstagramId(graph([], [ad('P', '1')]), 'act_1', 't', 'P')).toBe('1')
    expect(await findInstagramId(graph([], []), 'act_1', 't', 'P')).toBeNull()
  })
})
