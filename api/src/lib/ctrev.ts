import { db } from '../db'
import { buildContext, metaGraph } from './creativeTesting/metaBuilder'
import { slackSend, SLACK_COLORS } from './slackPost'
import { getSlackConfig } from './slackUpdates'

// "Turn back on" for a killed TEST ad (one rulebook, 2026-12-14). Kado no
// longer turns a killed test ad back on by itself when a late sale comes in:
// it posts an FYI with this button, and a person decides. The button turns
// the ad (and its ended ad set) back on in Meta and puts it on Watch.

export const CTREV_PREFIX = 'ctrev'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export const turnBackOnActionId = (conceptUuid: string) => `${CTREV_PREFIX}:on:${conceptUuid}`

export function decodeTurnBackOn(actionId: string): string | null {
  const m = new RegExp(`^${CTREV_PREFIX}:on:(.+)$`).exec(actionId)
  return m && UUID_RE.test(m[1]) ? m[1] : null
}

export interface LateSale {
  uuid: string
  conceptId: string
  verdict: 'winner' | 'watch'
  reason: string
}

/** The FYI: one line per ad, each with its own Turn back on button. */
export function lateSaleBlocks(items: LateSale[], words: string): unknown[] {
  const blocks: unknown[] = [
    { type: 'section', text: { type: 'mrkdwn', text: `:information_source: *Creative tests: late ${words} on ${items.length} killed ad${items.length === 1 ? '' : 's'}*\nKado didn't turn ${items.length === 1 ? 'it' : 'them'} back on. Your call.` } },
  ]
  for (const it of items) {
    blocks.push({
      type: 'section',
      block_id: `${CTREV_PREFIX}:${it.uuid}`,
      text: { type: 'mrkdwn', text: `\`${esc(it.conceptId)}\` now reads as *${it.verdict === 'winner' ? 'Winner' : 'Watch'}*. ${esc(it.reason)}`.slice(0, 2900) },
      accessory: {
        type: 'button',
        action_id: turnBackOnActionId(it.uuid),
        text: { type: 'plain_text', text: 'Turn back on' },
        confirm: {
          title: { type: 'plain_text', text: 'Turn it back on?' },
          text: { type: 'mrkdwn', text: `Turn \`${esc(it.conceptId)}\` back on in Meta and put it on Watch for 3 days.` },
          confirm: { type: 'plain_text', text: 'Turn back on' },
          deny: { type: 'plain_text', text: 'Cancel' },
        },
      },
    })
  }
  return blocks
}

export async function postLateSales(clientId: string, items: LateSale[], words: string): Promise<void> {
  if (!items.length) return
  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) return
  await slackSend(cfg.teamUrl, {
    text: `Late ${words} on ${items.length} killed test ad(s)`,
    unfurl_links: false,
    blocks: lateSaleBlocks(items, words),
    attachments: [{ color: SLACK_COLORS.fyi, blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'FYI: late conversions after the kill' }] }] }],
  })
}

export type TurnBackOnResult = { ok: true; line: string } | { ok: false; message: string }

/** The button: turn the ad (and its ended ad set) back on, then Watch from today. */
export async function turnBackOn(conceptUuid: string, slackUserId: string): Promise<TurnBackOnResult> {
  const { rows } = await db.query<{ client_id: string; concept_id: string; result: string | null; meta_ad_id: string | null; adset_uuid: string | null; meta_adset_id: string | null; adset_status: string | null }>(
    `SELECT c.client_id, c.concept_id, c.result, c.meta_ad_id, s.id AS adset_uuid, s.meta_adset_id, s.status AS adset_status
     FROM creative_concepts c LEFT JOIN creative_adsets s ON s.id = c.adset_id WHERE c.id = $1`,
    [conceptUuid]
  )
  const c = rows[0]
  if (!c) return { ok: false, message: "Kado can't find this test ad anymore. Nothing was changed." }
  if (c.result !== 'killed') return { ok: false, message: `\`${c.concept_id}\` isn't killed anymore (it's ${c.result ?? 'running'}). Nothing was changed.` }
  if (!c.meta_ad_id) return { ok: false, message: `\`${c.concept_id}\` has no Meta ad. Turn it on in Ads Manager.` }
  try {
    const m = await buildContext(c.client_id)
    await metaGraph('POST', c.meta_ad_id, m.token, { status: 'ACTIVE' })
    if (c.adset_status === 'ended' && c.meta_adset_id) {
      await metaGraph('POST', c.meta_adset_id, m.token, { status: 'ACTIVE' })
      await db.query(`UPDATE creative_adsets SET status = 'live' WHERE id = $1`, [c.adset_uuid])
    }
  } catch (e) {
    return { ok: false, message: `Couldn't turn \`${c.concept_id}\` back on: ${(e as Error).message}. Nothing else was changed.` }
  }
  await db.query(
    `UPDATE creative_concepts SET result = 'watch', watch_since = (NOW() AT TIME ZONE 'America/New_York')::date, result_at = NOW(),
       result_by = $2, revived_at = NOW(), paused_at = NULL WHERE id = $1`,
    [conceptUuid, slackUserId || 'slack']
  )
  return { ok: true, line: `:white_check_mark: \`${c.concept_id}\` is back on, on Watch for 3 days (<@${slackUserId}>).` }
}

type Respond = (url: string | undefined, body: Record<string, unknown>) => Promise<boolean>

/** Slack dispatch: true when this click was a Turn back on (handled here). */
export async function handleCtrev(
  payload: { actions?: { action_id?: string }[]; response_url?: string; message?: { text?: string; blocks?: { block_id?: string }[] } },
  userId: string,
  respond: Respond,
  isApprover: (slackUserId: string) => Promise<boolean>
): Promise<boolean> {
  const uuid = decodeTurnBackOn(payload.actions?.[0]?.action_id ?? '')
  if (!uuid) return (payload.actions?.[0]?.action_id ?? '').startsWith(`${CTREV_PREFIX}:`)
  const say = (text: string) => respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text })
  if (!(await isApprover(userId))) {
    await say('Only admins and media buyers can turn test ads back on.')
    return true
  }
  setImmediate(async () => {
    const r = await turnBackOn(uuid, userId).catch((err) => {
      console.error('[ctrev] turn back on failed', err)
      return { ok: false as const, message: 'Kado hit an error. Try again, or turn it on in Meta.' }
    })
    if (!r.ok) return void (await say(r.message))
    const blocks = (payload.message?.blocks ?? []).map((b) => (b.block_id === `${CTREV_PREFIX}:${uuid}` ? { type: 'section', block_id: b.block_id, text: { type: 'mrkdwn', text: r.line } } : b))
    await respond(payload.response_url, { replace_original: true, text: payload.message?.text ?? '', blocks })
  })
  return true
}
