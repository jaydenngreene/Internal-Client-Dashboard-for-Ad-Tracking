import { db } from '../../db'
import { AdKind, AdMetrics, creativeOverview, RankedAd } from '../creativePerformance'

// The account's best-made ads for the creative agents (2026-12-16, Jayden).
// The same top 5 per kind the Creative tab shows for the last 90 days, from
// the whole account (not only test ads), with the rates that made them win
// and their copy, so the weekly plan and the test batches can start from
// what already works for this client. Read only.

const r4 = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10000) / 10000)
const r2 = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 100) / 100)

export interface WinnerCopy {
  primary_text: string | null
  headline: string | null
  description: string | null
  landing_url: string | null
  asset_url: string | null
}

export interface AccountWinner {
  rank: number
  ad_id: string
  ad_name: string | null
  campaign_name: string | null
  /** Retargeting ad (warm audience): its CTR and add-to-cart rate run higher than cold ads'. */
  retargeting: boolean | null
  first_date: string | null
  last_date: string | null
  /** 1.00 = the client's average for this kind of ad; 1.25 = 25% better. */
  score: number | null
  /** Each rate the score used, vs the client's average for this kind (1.30 = 30% better). */
  vs_average: Record<string, number>
  spend: number
  purchases: number
  roas: number | null
  cpa: number | null
  ctr: number | null
  atc_rate: number | null
  hook_rate: number | null
  hold_rate: number | null
  thumbnail_url: string | null
  copy: WinnerCopy
}

export interface KindAverage { ctr: number | null; atc_rate: number | null; hook_rate: number | null; hold_rate: number | null; roas: number | null; cpa: number | null }

export interface AccountWinners {
  from: string
  to: string
  /** Whose purchases: kado (Kado tracked) or meta. */
  source: string
  rule: string
  video: AccountWinner[]
  static: AccountWinner[]
  catalog: AccountWinner[]
  average: Record<AdKind, KindAverage | null>
}

const EMPTY_COPY: WinnerCopy = { primary_text: null, headline: null, description: null, landing_url: null, asset_url: null }

export function averageOf(m: AdMetrics | null): KindAverage | null {
  if (!m) return null
  return { ctr: r4(m.ctr), atc_rate: r4(m.atcRate), hook_rate: r4(m.video?.hookRate), hold_rate: r4(m.video?.holdRate), roas: r2(m.roas), cpa: r2(m.cpa) }
}

export function toWinner(ad: RankedAd, rank: number, copy: WinnerCopy | undefined): AccountWinner {
  const m = ad.metrics
  return {
    rank,
    ad_id: ad.adId,
    ad_name: ad.adName,
    campaign_name: ad.campaignName,
    retargeting: ad.warm,
    first_date: ad.firstDate,
    last_date: ad.lastDate,
    score: r2(ad.score),
    vs_average: Object.fromEntries(ad.scoreParts.map((p) => [p.key === 'atcRate' ? 'atc_rate' : p.key === 'hookRate' ? 'hook_rate' : p.key === 'holdRate' ? 'hold_rate' : p.key, r2(p.vsAverage) ?? 0])),
    spend: r2(m.spend) ?? 0,
    purchases: m.purchases,
    roas: r2(m.roas),
    cpa: r2(m.cpa),
    ctr: r4(m.ctr),
    atc_rate: r4(m.atcRate),
    hook_rate: r4(m.video?.hookRate),
    hold_rate: r4(m.video?.holdRate),
    thumbnail_url: ad.thumbnailUrl,
    copy: copy ?? EMPTY_COPY,
  }
}

export async function loadCopy(clientId: string, adIds: string[]): Promise<Map<string, WinnerCopy>> {
  const out = new Map<string, WinnerCopy>()
  if (!adIds.length) return out
  const { rows } = await db.query<{ ad_id: string } & Record<string, string | null>>(
    `SELECT DISTINCT ON (ad_id) ad_id, creative_primary_text, creative_headline, creative_description, creative_landing_page_url, creative_asset_url
       FROM ad_costs
      WHERE client_id = $1 AND ad_id = ANY($2::text[])
        AND (creative_primary_text IS NOT NULL OR creative_headline IS NOT NULL)
      ORDER BY ad_id, date DESC`,
    [clientId, adIds]
  )
  for (const r of rows) {
    out.set(r.ad_id, {
      primary_text: r.creative_primary_text ?? null,
      headline: r.creative_headline ?? null,
      description: r.creative_description ?? null,
      landing_url: r.creative_landing_page_url ?? null,
      asset_url: r.creative_asset_url ?? null,
    })
  }
  return out
}

/** The last 90 days' top ads per kind, or null when the client has no ad data yet. */
export async function accountWinners(clientId: string, now: Date = new Date()): Promise<AccountWinners | null> {
  const o = await creativeOverview(clientId, now)
  const p = o.last90
  if (!p) return null
  const kinds: AdKind[] = ['video', 'static', 'catalog']
  const copy = await loadCopy(clientId, kinds.flatMap((k) => p[k].ads.map((a) => a.adId)))
  const list = (k: AdKind) => p[k].ads.map((a, i) => toWinner(a, i + 1, copy.get(a.adId)))
  return {
    from: p.from,
    to: p.to,
    source: o.source,
    rule: o.rule,
    video: list('video'),
    static: list('static'),
    catalog: list('catalog'),
    average: { video: averageOf(p.average.video), static: averageOf(p.average.static), catalog: averageOf(p.average.catalog) },
  }
}
