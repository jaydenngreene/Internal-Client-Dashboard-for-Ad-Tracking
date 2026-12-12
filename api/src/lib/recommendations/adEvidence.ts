import type { CardEvidence } from './budgetCard'
import { clientWindow, getClientTimezone, getWindowPerformance } from './performance'
import { RULES } from './rules'

export interface AdEvidence {
  adId: string
  campaignName: string | null
  /** 7-day spend. */
  spend: number
  evidence: CardEvidence
}

/** 14, 7 and 3 day numbers for every Meta ad that ran in the last 7 days. Null if they can't be read. */
export async function adEvidence(clientId: string): Promise<Map<string, AdEvidence> | null> {
  try {
    const tz = await getClientTimezone(clientId)
    const [long, recent, last3] = await Promise.all(
      [RULES.longDays, RULES.recentDays, RULES.paceDays].map((d) => {
        const w = clientWindow(d, tz)
        return getWindowPerformance(clientId, w.from, w.to)
      })
    )
    const out = new Map<string, AdEvidence>()
    for (const [key, ad] of long.ads) {
      const r = recent.ads.get(key)
      if (!r || !ad.adId || ad.platform !== 'facebook_ads') continue
      out.set(ad.adId, {
        adId: ad.adId,
        campaignName: ad.campaignName,
        spend: r.spend,
        evidence: { name: ad.adName ?? ad.adId, long: ad, recent: r, last3: last3.ads.get(key) ?? null, ads: [], tired: [], isAd: true },
      })
    }
    return out
  } catch (err) {
    console.warn('[rec] ad numbers failed', err instanceof Error ? err.message : err)
    return null
  }
}
