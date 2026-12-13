// The Instagram account an ad runs from. The ad account's own list is often
// empty (the client shares the page, not the Instagram account, with GCG), so
// the fallback is the account the client's ads on this page already use.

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
  const ig = await graph('GET', `${account}/instagram_accounts`, token, { fields: 'id,username', limit: 5 }).catch(emptyUnlessHiccup)
  if ((ig.data ?? []).length === 1) return String(ig.data[0].id)
  const fields = 'creative{instagram_user_id,object_story_spec{page_id,instagram_user_id}}'
  // Live ads first; every other ad only when nothing is live.
  for (const status of ['["ACTIVE"]', '["PAUSED","ADSET_PAUSED","CAMPAIGN_PAUSED"]']) {
    const ads = await graph('GET', `${account}/ads`, token, { fields, effective_status: status, limit: 50 }).catch(emptyUnlessHiccup)
    if ((ads.data ?? []).some((a: { creative?: Record<string, any> }) => a.creative?.instagram_user_id)) return instagramFromAds(ads.data, pageId)
  }
  return null
}
