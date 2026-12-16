import { db } from '../../db'
import { slackSend } from '../slackPost'
import { getSlackConfig } from '../slackUpdates'
import { getClientTarget } from '../recommendations/targets'
import { startAgent, testCpa, versionsDaily } from './variations'
import {
  checkRebuild, CompetitorAd, CompetitorResult, cut, esc, keepImage, kadoBase, MAX_NOTE, Rebuild, rebuildBlocks, tag,
} from './competitorIdeas'

// Redo preview (2026-12-15, Jayden). Under a competitor rebuild the team types
// what to change. The creative agent remakes the preview (same rules as the
// monthly job: client's own product photo, head agent review, up to 10 tries per
// image), and Kado posts the new one with the same three buttons. Nothing is
// tested until someone presses Test this on a version they like.

export const MAX_ROUNDS = 10
const CLAIM_MS = 45 * 60_000

type Row = {
  id: string; client_id: string; client_name?: string; competitor: CompetitorAd; rebuild: Rebuild; status: string
  feedback: string | null; round: number; history: { rebuild: Rebuild; note: string; asked_by: string | null; asked_at: string }[]
  claim_run: string | null; claim_at: string | null; decided_by: string | null
}
const busy = (r: Pick<Row, 'claim_run' | 'claim_at'>, run?: string) =>
  !!r.claim_run && r.claim_run !== run && !!r.claim_at && Date.now() - new Date(r.claim_at).getTime() < CLAIM_MS

/** The press: save the note, wake the agent. The old buttons become this line. */
export async function requestPreviewRedo(clientId: string, rebuildId: string, slackUserId: string | null, note: string): Promise<CompetitorResult> {
  const clean = note.trim().slice(0, MAX_NOTE)
  if (!clean) return { ok: false, message: 'Say what should change.' }
  const { rows } = await db.query<{ round: number }>(
    `UPDATE competitor_rebuilds SET status = 'redo', feedback = $3, decided_by = $4, decided_at = NOW(), claim_run = NULL, claim_at = NULL
      WHERE id = $1 AND client_id = $2 AND status = 'open' AND round < $5 RETURNING round`,
    [rebuildId, clientId, clean, slackUserId, MAX_ROUNDS]
  )
  if (!rows[0]) {
    const { rows: now } = await db.query<{ status: string; round: number }>(`SELECT status, round FROM competitor_rebuilds WHERE id = $1 AND client_id = $2`, [rebuildId, clientId])
    if (!now[0]) return { ok: false, message: "That version isn't in Kado anymore." }
    if (now[0].round >= MAX_ROUNDS) return { ok: false, message: `This idea was already remade ${MAX_ROUNDS} times. Test it or dismiss it.` }
    return { ok: false, message: now[0].status === 'redo' ? 'A new preview is already being made.' : `This version is already ${now[0].status === 'testing' ? 'sent to testing' : 'dismissed'}.` }
  }
  const when = await startAgent()
  return {
    ok: true,
    requestId: '',
    summary: `:repeat: Redo asked${slackUserId ? ` by <@${slackUserId}>` : ''}: ${esc(cut(clean, 1200))}\nThe new preview is posted here ${when}. Nothing is tested until someone presses Test this.`,
  }
}

/** For the creative agent (GET /creative/variation-requests): every preview to remake, all clients. */
export async function listPreviewRedos() {
  const { rows } = await db.query<Row>(
    `SELECT r.*, c.name AS client_name FROM competitor_rebuilds r JOIN clients c ON c.id = r.client_id
      WHERE r.status = 'redo' ORDER BY r.decided_at`
  )
  return rows.map((r) => ({
    in_progress: busy(r),
    rebuild_id: r.id,
    client_id: r.client_id,
    client_name: r.client_name,
    round: r.round + 1,
    note: r.feedback,
    current: r.rebuild,
    competitor: r.competitor,
    earlier: r.history.map((h) => ({ image_url: h.rebuild.image_url, note: h.note })),
  }))
}

async function load(clientId: string, rebuildId: string): Promise<Row | null> {
  const { rows } = await db.query<Row>(`SELECT * FROM competitor_rebuilds WHERE id = $1 AND client_id = $2`, [rebuildId, clientId])
  return rows[0] ?? null
}

export type RedoResult = { ok: true } | { ok: false; status: number; errors: string[] }

export async function claimPreviewRedo(clientId: string, rebuildId: string, run: string | undefined): Promise<RedoResult> {
  if (!run?.trim()) return { ok: false, status: 422, errors: ['run required.'] }
  const { rows } = await db.query<{ id: string }>(
    `UPDATE competitor_rebuilds SET claim_run = $3, claim_at = NOW()
      WHERE id = $1 AND client_id = $2 AND status = 'redo'
        AND (claim_run IS NULL OR claim_run = $3 OR claim_at < NOW() - INTERVAL '45 minutes') RETURNING id`,
    [rebuildId, clientId, run.trim()]
  )
  if (rows[0]) return { ok: true }
  const r = await load(clientId, rebuildId)
  if (!r) return { ok: false, status: 404, errors: ['Rebuild not found.'] }
  return { ok: false, status: 409, errors: [r.status === 'redo' ? 'Another run is remaking this preview. Leave it alone.' : `This rebuild is ${r.status}, not waiting for a redo.`] }
}

async function dailyFor(clientId: string): Promise<number | null> {
  const cpa = await testCpa(clientId, await getClientTarget(clientId))
  return cpa ? versionsDaily(1, cpa) : null
}

async function post(clientId: string, head: string, r: Row, rebuild: Rebuild, round: number): Promise<void> {
  const { teamUrl } = await getSlackConfig(clientId)
  if (!teamUrl) throw new Error('No team Slack channel set for this client')
  const res = await slackSend(teamUrl, {
    unfurl_links: false,
    unfurl_media: false,
    text: `Competitor idea · ${r.competitor.brand} · preview ${round + 1}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: head } },
      ...rebuildBlocks(clientId, r.competitor.brand, { ...rebuild, id: r.id }, await dailyFor(clientId), `Our version, preview ${round + 1}`),
    ],
    attachments: tag('Competitor idea · test it, redo it or dismiss it'),
  })
  if (!res.ok) throw new Error(`Slack post failed (${res.status})`)
}

const ref = (r: Row) => `*${esc(r.competitor.brand)}* · <${r.competitor.ad_library_url}|Their ad in the Ad Library>`

/** The agent's new preview: keep it, swap it in, post it with the buttons. */
export async function savePreviewRedo(clientId: string, rebuildId: string, body: Partial<Rebuild> & { run?: string }): Promise<RedoResult> {
  const errors: string[] = []
  checkRebuild(body, 'Preview', errors)
  if (!body.run?.trim()) errors.push('run required.')
  if (errors.length) return { ok: false, status: 422, errors }
  const r = await load(clientId, rebuildId)
  if (!r) return { ok: false, status: 404, errors: ['Rebuild not found.'] }
  if (r.status !== 'redo') return { ok: false, status: 409, errors: [`This rebuild is ${r.status}, not waiting for a redo.`] }
  if (busy(r, body.run!.trim())) return { ok: false, status: 409, errors: ['Another run is remaking this preview.'] }
  let image: string
  try {
    image = await keepImage(body.image_url!, kadoBase())
  } catch (err) {
    return { ok: false, status: 422, errors: [(err as Error).message] }
  }
  const next: Rebuild = {
    image_url: image, angle: body.angle!.trim(), primary_text: body.primary_text!.trim(), ad_headline: body.ad_headline!.trim(),
    ad_description: body.ad_description!.trim(), landing_url: body.landing_url!.trim(),
    // Step 4c: a redo keeps following the competitor's format; keep the old line if none is sent.
    ...(body.format_match?.trim() || r.rebuild.format_match ? { format_match: body.format_match?.trim() || r.rebuild.format_match } : {}),
  }
  const earlier = { rebuild: r.rebuild, note: r.feedback ?? '', asked_by: r.decided_by, asked_at: new Date().toISOString() }
  const { rows } = await db.query<{ id: string }>(
    `UPDATE competitor_rebuilds SET rebuild = $3, history = history || $4::jsonb, round = round + 1, status = 'open', feedback = NULL, claim_run = NULL, claim_at = NULL
      WHERE id = $1 AND client_id = $2 AND status = 'redo' RETURNING id`,
    [rebuildId, clientId, JSON.stringify(next), JSON.stringify([earlier])]
  )
  if (!rows[0]) return { ok: false, status: 409, errors: ['This rebuild changed while saving. Nothing was posted.'] }
  await post(clientId, `:repeat: *New preview* of the ${ref(r)} idea, with the changes asked for:\n>${esc(cut(r.feedback ?? '', 1200)).replace(/\n/g, '\n>')}`, r, next, r.round + 1)
  return { ok: true }
}

/** The agent couldn't remake it: say why and put the current version's buttons back. */
export async function failPreviewRedo(clientId: string, rebuildId: string, body: { reason?: string; run?: string }): Promise<RedoResult> {
  const reason = (body.reason ?? '').trim()
  if (!reason) return { ok: false, status: 422, errors: ['reason required.'] }
  const r = await load(clientId, rebuildId)
  if (!r) return { ok: false, status: 404, errors: ['Rebuild not found.'] }
  if (r.status !== 'redo') return { ok: false, status: 409, errors: [`This rebuild is ${r.status}, not waiting for a redo.`] }
  if (busy(r, body.run?.trim())) return { ok: false, status: 409, errors: ['Another run is remaking this preview.'] }
  const { rows } = await db.query<{ id: string }>(
    `UPDATE competitor_rebuilds SET status = 'open', claim_run = NULL, claim_at = NULL WHERE id = $1 AND client_id = $2 AND status = 'redo' RETURNING id`,
    [rebuildId, clientId]
  )
  if (!rows[0]) return { ok: false, status: 409, errors: ['This rebuild changed. Nothing was posted.'] }
  await post(clientId, `:warning: Couldn't remake the ${ref(r)} preview: ${esc(cut(reason, 800))}\nHere is the current version again. Redo it with a different note, test it or dismiss it.`, r, r.rebuild, r.round)
  return { ok: true }
}
