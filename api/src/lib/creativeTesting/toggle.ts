import { db } from '../../db'
import { buildContext, metaGraph } from './metaBuilder'
import { nextLaunchDate } from './alerts'
import { claimAlert } from './alertLog'
import { todayIn } from '../recommendations/performance'

// The creative testing switch (2026-12-11, Jayden). Off: no new batches, no
// builds, no judging, and the TEST campaigns are paused in Meta. SCALE
// (graduated winners) is never touched. On: TEST campaigns run again and every
// unfinished test's clock (launch date, watch start) moves forward by the days
// it was off, so a paused week isn't judged as if it ran.

export interface ToggleResult {
  enabled: boolean
  campaigns: { id: string; ok: boolean; error?: string }[]
  shiftedDays: number
}

/**
 * The launch this client can't make when testing is turned on today: its batch
 * night (the Thursday before launch) has already passed. Null = it still can.
 */
export function missedLaunch(today: string, launchWeekday: number): string | null {
  const launch = nextLaunchDate(today, launchWeekday)
  const thursday = new Date(`${launch}T12:00:00Z`)
  do thursday.setUTCDate(thursday.getUTCDate() - 1)
  while (thursday.getUTCDay() !== 4)
  return today > thursday.toISOString().slice(0, 10) ? launch : null
}

/** So a client turned on mid-week never gets a "batch never arrived" alert for a batch nobody asked for. */
async function skipMissedLaunch(clientId: string, launchWeekday: number): Promise<void> {
  const launch = missedLaunch(todayIn('America/New_York'), launchWeekday)
  if (launch) await claimAlert(clientId, `batch_missing:${launch}`)
}

export async function setTestingEnabled(clientId: string, on: boolean): Promise<ToggleResult> {
  const { rows } = await db.query<{ enabled: boolean | null; paused_at: Date | null; test_cold_campaign_id: string | null; test_rt_campaign_id: string | null; launch_weekday: number }>(
    `SELECT enabled, paused_at, launch_weekday, test_cold_campaign_id, test_rt_campaign_id FROM creative_settings WHERE client_id = $1`,
    [clientId]
  )
  const s = rows[0]
  const out: ToggleResult = { enabled: on, campaigns: [], shiftedDays: 0 }
  if (!s) {
    await db.query(`INSERT INTO creative_settings (client_id, enabled) VALUES ($1, $2) ON CONFLICT (client_id) DO UPDATE SET enabled = EXCLUDED.enabled`, [clientId, on])
    if (on) await skipMissedLaunch(clientId, 1)
    return out
  }
  if (Boolean(s.enabled) === on) return out
  if (on) await skipMissedLaunch(clientId, Number(s.launch_weekday ?? 1))

  if (on && s.paused_at) {
    const days = Math.floor((Date.now() - new Date(s.paused_at).getTime()) / 86400000)
    if (days > 0) {
      out.shiftedDays = days
      await db.query(
        `UPDATE creative_adsets SET launch_date = launch_date + $2::int WHERE client_id = $1 AND kind = 'test' AND status = 'live'`,
        [clientId, days]
      )
      await db.query(
        `UPDATE creative_concepts c SET launch_date = c.launch_date + $2::int, watch_since = c.watch_since + $2::int
         FROM creative_adsets s WHERE s.id = c.adset_id AND c.client_id = $1 AND s.kind = 'test' AND s.status = 'live'
           AND (c.result IS NULL OR c.result = 'watch')`,
        [clientId, days]
      )
    }
  }
  await db.query(
    `UPDATE creative_settings SET enabled = $2, paused_at = CASE WHEN $2 THEN NULL ELSE NOW() END, updated_at = NOW() WHERE client_id = $1`,
    [clientId, on]
  )

  const ids = [s.test_cold_campaign_id, s.test_rt_campaign_id].filter((x): x is string => !!x)
  if (ids.length) {
    let token: string | null = null
    try {
      token = (await buildContext(clientId)).token
    } catch (e) {
      for (const id of ids) out.campaigns.push({ id, ok: false, error: (e as Error).message })
      return out
    }
    for (const id of ids) {
      try {
        await metaGraph('POST', id, token, { status: on ? 'ACTIVE' : 'PAUSED' })
        out.campaigns.push({ id, ok: true })
      } catch (e) {
        out.campaigns.push({ id, ok: false, error: (e as Error).message })
      }
    }
  }
  return out
}
