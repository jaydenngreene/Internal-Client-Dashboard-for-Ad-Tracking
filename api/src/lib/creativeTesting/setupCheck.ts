import { db } from '../../db'
import { savedPixelId } from '../metaPixel'
import { findInstagramId } from '../metaInstagram'
import { checkUrlTags, MetaError, metaGraph, STANDARD_URL_TAGS } from './metaBuilder'
import type { ApprovalAdset } from './slackApproval'

// Everything Meta needs before Kado can build an ad set (2026-12-12). Runs when
// the approval posts (so gaps show on the post) and again on Approve and Try
// again, so an ad set with a gap never reaches Meta half built. Lists every gap
// at once. A hiccup on Meta's side is not a gap: the build has its own retries.

export interface SetupGap {
  what: string
  fix: string
}

/** Rate limits, outages and network errors say nothing about the client's setup. */
const isHiccup = (e: unknown) => !(e instanceof MetaError) || e.transient

/** Ad account states Meta won't run ads in. */
const ACCOUNT_STATES: Record<number, string> = {
  2: 'is disabled', 3: 'has an unpaid balance', 7: "is in Meta's risk review", 8: 'has a payment pending', 100: 'is being closed', 101: 'is closed',
}

export async function checkBuildSetup(a: ApprovalAdset): Promise<SetupGap[]> {
  const gaps: SetupGap[] = []
  const catalog = a.version_kind === 'catalog'
  const { rows: ir } = await db.query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`, [a.client_id])
  const { rows: sr } = await db.query<Record<string, any>>(
    `SELECT pixel_id, page_id, instagram_actor_id, url_tags FROM creative_settings WHERE client_id = $1`, [a.client_id])
  const cfg = ir[0]?.config
  const s = sr[0] ?? {}

  // What Kado can tell without Meta.
  const noImage = catalog ? [] : a.ads.filter((ad) => !ad.image_url || !ad.image_url_916)
  if (!a.ads.length) gaps.push({ what: 'The ad set has no ads', fix: 'Reject it with a note so the agent makes them again.' })
  if (noImage.length) gaps.push({ what: `${noImage.length} ad${noImage.length === 1 ? ' is' : 's are'} missing the feed or story image`, fix: 'Reject it with a note so the agent makes the images again.' })
  if (a.daily_budget === null) gaps.push({ what: 'No daily budget', fix: 'Set a test budget and target CPA in Creative testing settings.' })
  if (checkUrlTags(s.url_tags || STANDARD_URL_TAGS).length) gaps.push({ what: "The link tags are wrong, so sales wouldn't be tracked", fix: "Clear the link tags in Creative testing settings to use Kado's standard set." })
  const pixelId: string | null = s.pixel_id || ((await savedPixelId(a.client_id))?.pixelId ?? null)
  if (!pixelId) gaps.push({ what: 'No Meta pixel', fix: 'Add the Pixel ID in Integrations > Facebook Ads.' })
  if (!cfg?.access_token || !cfg?.ad_account_id) {
    gaps.push({ what: 'No Meta ad account connected', fix: 'Connect it in Integrations > Facebook Ads.' })
    return gaps
  }

  const token = cfg.access_token
  const account = cfg.ad_account_id.startsWith('act_') ? cfg.ad_account_id : `act_${cfg.ad_account_id}`
  try {
    const acc = await metaGraph('GET', account, token, { fields: 'id,account_status' })
    const state = ACCOUNT_STATES[Number(acc.account_status)]
    if (state) gaps.push({ what: `The ad account ${state}`, fix: 'Fix it in Meta Business settings (Billing or Account quality).' })
  } catch (e) {
    if (isHiccup(e)) return gaps
    gaps.push({ what: `Kado can't reach the ad account (Meta said: ${(e as Error).message.slice(0, 160)})`, fix: 'Put a new access token in Integrations > Facebook Ads.' })
    return gaps // nothing else can be checked without it
  }

  const need = async (gap: SetupGap, check: () => Promise<boolean>) => {
    try {
      if (!(await check())) gaps.push(gap)
    } catch (e) {
      if (!isHiccup(e)) gaps.push(gap)
    }
  }
  if (pixelId) {
    await need({ what: `Kado can't see pixel ${pixelId}`, fix: 'Check the Pixel ID in Integrations > Facebook Ads, and that the pixel is shared with GCG in Meta.' }, async () => {
      const list = await metaGraph('GET', `${account}/adspixels`, token, { fields: 'id', limit: 100 }).catch((e) => {
        if (isHiccup(e)) throw e
        return { data: [] }
      })
      if ((list.data ?? []).some((p: { id: string }) => String(p.id) === pixelId)) return true
      return !!(await metaGraph('GET', pixelId, token, { fields: 'id' })).id
    })
  }
  let pageId: string | null = s.page_id || null
  if (!pageId) {
    await need({ what: "Kado can't tell which Facebook page to use", fix: 'Set the Facebook page in Creative testing settings.' }, async () => {
      const pages = await metaGraph('GET', `${account}/promote_pages`, token, { fields: 'id', limit: 5 })
      if ((pages.data ?? []).length !== 1) return false
      pageId = String(pages.data[0].id)
      return true
    })
  }
  // Catalog versions copy the original ad's page and Instagram account.
  if (!catalog && !s.instagram_actor_id && pageId) {
    const page = pageId
    await need({ what: 'No Instagram account found for the ads', fix: 'Set the Instagram account in Creative testing settings.' }, async () =>
      !!(await findInstagramId(metaGraph, account, token, page))
    )
  }
  if (a.version_adset_id) {
    const original = a.version_adset_id
    await need({ what: `Kado can't read the original ad set${a.version_adset_name ? ` (${a.version_adset_name})` : ''} to copy its audience`, fix: 'Check that it still exists in Meta.' }, async () =>
      !!(await metaGraph('GET', original, token, { fields: 'id' })).id
    )
  }
  return gaps
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export const gapLines = (gaps: SetupGap[]) => gaps.map((g) => `• *${esc(g.what)}.* ${esc(g.fix)}`).join('\n')
