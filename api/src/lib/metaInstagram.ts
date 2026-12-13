// The Instagram account an ad runs from: the one the client's ads on this page
// already use. The ad account's own list is never trusted: it also holds
// accounts of whoever works in it (the agency owner's was the only one listed
// for two clients), and an ad must never run from the wrong brand.

type Graph = (method: 'GET' | 'POST', path: string, token: string, params: Record<string, any>) => Promise<Record<string, any>>

/** The one Instagram account these ads use for the page. Null when there's none or more than one. */
export function instagramFromAds(ads: { creative?: Record<string, any> }[], pageId: string): string | null {
  const ids = new Set(
    ads
      .filter((a) => String(a.creative?.object_story_spec?.page_id ?? '') === pageId)
      .map((a) => String(a.creative?.instagram_user_id ?? a.creative?.object_story_spec?.instagram_user_id ?? ''))
      .filter(Boolean)
  )
  return ids.size === 1 ? [...ids][0] : null
}

// "Meta is having a moment" must not read as "there is no Instagram account".
const emptyUnlessHiccup = (e: unknown): Record<string, any> => {
  if ((e as { transient?: boolean })?.transient) throw e
  return { data: [] }
}

export async function findInstagramId(graph: Graph, account: string, token: string, pageId: string): Promise<string | null> {
  const fields = 'creative{instagram_user_id,object_story_spec{page_id,instagram_user_id}}'
  // Live ads first; every other ad only when nothing is live.
  for (const status of ['["ACTIVE"]', '["PAUSED","ADSET_PAUSED","CAMPAIGN_PAUSED"]']) {
    const ads = await graph('GET', `${account}/ads`, token, { fields, effective_status: status, limit: 50 }).catch(emptyUnlessHiccup)
    if ((ads.data ?? []).some((a: { creative?: Record<string, any> }) => a.creative?.instagram_user_id && String(a.creative?.object_story_spec?.page_id ?? '') === pageId)) return instagramFromAds(ads.data, pageId)
  }
  return null
}
