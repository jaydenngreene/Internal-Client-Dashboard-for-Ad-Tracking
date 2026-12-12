import { createHash } from 'crypto'
import { db } from '../../db'

// Creative testing alerts go out once (2026-12-11, Jayden): once per batch
// per failure, once per SCALE ad per refresh window. Each alert claims a key
// in creative_alerts before it posts; if the Slack post fails the claim is
// released so the next run tries again.

/** True when this alert hasn't been posted yet (and is now claimed). */
export async function claimAlert(clientId: string, key: string): Promise<boolean> {
  const r = await db.query(`INSERT INTO creative_alerts (client_id, alert_key) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [clientId, key])
  return (r.rowCount ?? 0) > 0
}

export async function releaseAlert(clientId: string, key: string): Promise<void> {
  await db.query(`DELETE FROM creative_alerts WHERE client_id = $1 AND alert_key = $2`, [clientId, key])
}

/** Short stable fingerprint of a failure, so a different failure on the same batch alerts again. */
export function failureKey(parts: string[]): string {
  return createHash('sha1').update([...parts].sort().join('\n')).digest('hex').slice(0, 12)
}

/**
 * The fix for a build failure, from what Meta or Kado said. The ads in a
 * failed ad set always go up by hand (the red post has every detail); this is
 * what to fix so the next batch builds on its own.
 */
export function buildFailureFix(errors: string[]): string {
  const all = errors.join(' ')
  const byHand = 'Upload the ads by hand with the details below and tick the to-do.'
  if (/No Meta ad account/i.test(all)) return `Connect the client's Meta ad account in Kado (Integrations). ${byHand}`
  if (/No Meta pixel/i.test(all)) return `Add the Meta pixel in Integrations > Facebook Conversions API (or Creative testing settings). ${byHand}`
  if (/Set the Facebook page/i.test(all)) return `Set the Facebook page id in Creative testing settings. ${byHand}`
  if (/Link tags in Creative settings/i.test(all)) return `Fix the link tags in Creative testing settings (or clear them to use Kado's standard set). ${byHand}`
  if (/not set up for this client/i.test(all)) return `Save the Creative testing settings for this client. ${byHand}`
  if (/access token|OAuth|session has expired|Error validating/i.test(all)) return `Reconnect Meta in Kado: the access token stopped working. ${byHand}`
  if (/tracking is wrong/i.test(all)) return 'Kado paused the ad because its link tags came back wrong. In Meta, set the URL parameters on that ad to exactly what is below, then turn it on.'
  if (/Missing the 4:5 or 9:16 image|Couldn't download the image/i.test(all)) return `The ad's image is missing or won't download: have the creative agent upload both sizes again. ${byHand}`
  if (/no daily budget/i.test(all)) return `Set a test budget and target CPA in Creative testing settings. ${byHand}`
  return `${byHand} If Meta's message names a setting or a policy, fix that first.`
}

/** Meta's review feedback on a disapproved ad, as one line. */
export function reviewFeedbackText(feedback: unknown): string {
  if (!feedback || typeof feedback !== 'object') return 'no reason given'
  const f = feedback as Record<string, unknown>
  const src = (f.global && typeof f.global === 'object' ? f.global : f) as Record<string, unknown>
  const parts = Object.entries(src).map(([k, v]) => (typeof v === 'string' && v.trim() ? `${k}: ${v.trim()}` : k))
  return parts.join('; ') || 'no reason given'
}

export interface BatchAlert {
  clientName: string
  /** Which batch: ad set name(s) or the launch date that's missing. */
  batch: string
  what: string
  fix: string
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Red alert text: client, batch, what failed, the fix. */
export function batchAlertMessage(a: BatchAlert): { title: string; body: string } {
  return {
    title: `:rotating_light: *Creative test batch problem: ${esc(a.clientName)}*`,
    body: `*Batch:* ${esc(a.batch)}\n*What failed:* ${esc(a.what)}\n*Fix:* ${esc(a.fix)}`,
  }
}
