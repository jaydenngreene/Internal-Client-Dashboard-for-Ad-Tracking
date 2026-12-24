import { db } from '../../db'
import { addDays, etToday, weekStartMonday } from '../../lib/metrics/etDate'
import { getDailyAdRows } from '../../lib/metrics/adStats'
import { getDecisionSourceState, latestEvaluation } from '../../lib/rulebook/store'
import { testingProfile, type ConversionEvent } from '../../lib/creativeTesting/businessType'
import { getSlackConfig } from '../../lib/slackUpdates'
import { postColored, SLACK_COLORS } from '../../lib/slackPost'
import { accountDays, CPM_JUMP_KIND, evaluateSpikeFlags, saveSpikeFlags, sendSpikeFlags, SPIKE } from '../../lib/spikeFlags'
import { adCostSyncDoneToday } from '../rulebookEvaluate/run'
import { claim } from '../slackUpdates/run'

// spike_flags (2026-12-23): 7:45 AM ET, after the 4:00 AM ET ad cost sync and
// the 4:45 AM rulebook (its target CPA and decision source), and before the
// 8:00 AM Slack updates so the weekly cpm_jump can step aside for a CPM flag
// that already posted. Stores every flag for the Overview card and posts the
// fresh ones to the client's team channel, one message per client per day.

interface SpikeClient {
  id: string
  name: string
  niche: string | null
  conversion_event: ConversionEvent | null
  diagnostic_alerts: boolean | null
}

async function release(clientId: string, kind: string, periodStart: string): Promise<void> {
  await db.query(`DELETE FROM pace_alerts WHERE client_id = $1 AND kind = $2 AND period_start = $3`, [clientId, kind, periodStart])
}

export async function runSpikeFlagsFor(client: SpikeClient, today: string): Promise<number> {
  const yesterday = addDays(today, -1)
  // 14-day baselines before the last 7 days need 21 days in all.
  const from = addDays(yesterday, -(SPIKE.baselineDays + SPIKE.patternDays - 1))
  const [rows, ownTests, state, evaluation] = await Promise.all([
    getDailyAdRows(client.id, from, yesterday),
    // Imported when called: ownTests pulls in Slack and Meta helpers.
    import('../../lib/creativeTesting/ownTests').then((m) => m.ownTestCampaignIds(client.id)),
    getDecisionSourceState(client.id),
    latestEvaluation(client.id),
  ])
  const source = state?.source ?? 'kado'
  const profile = testingProfile(client.niche, client.conversion_event)
  const targetCpa = evaluation?.target?.cpa ?? null
  const flags = evaluateSpikeFlags(accountDays(rows, source, ownTests), yesterday, {
    targetCpa: typeof targetCpa === 'number' && targetCpa > 0 ? targetCpa : null,
    purchaseBased: profile.conversion === 'purchase',
  })
  await saveSpikeFlags(client.id, yesterday, flags, source)
  if (flags.length === 0 || client.diagnostic_alerts === false) return 0
  const cfg = await getSlackConfig(client.id)
  if (!cfg.teamUrl) return 0
  const teamUrl = cfg.teamUrl
  return sendSpikeFlags(client.id, client.name, flags, source, yesterday, today, {
    claim,
    release,
    cpmJumpPosted: async () => {
      const { rows: hit } = await db.query(`SELECT 1 FROM pace_alerts WHERE client_id = $1 AND kind = $2 AND period_start = $3`, [
        client.id,
        CPM_JUMP_KIND,
        weekStartMonday(today),
      ])
      return hit.length > 0
    },
    post: (title, body) => postColored(teamUrl, { color: SLACK_COLORS.urgent, title, body }),
  })
}

/** The scheduled entry. Fails (job_runs) when today's ad cost sync hasn't finished. */
export async function runSpikeFlags(deps: { syncDone?: () => Promise<boolean>; today?: string } = {}): Promise<number> {
  if (!(await (deps.syncDone ?? (() => adCostSyncDoneToday()))())) {
    throw new Error('ad_cost_sync has not finished today (after 3:30 AM ET): no performance flags today')
  }
  const today = deps.today ?? etToday()
  const { rows: clients } = await db.query<SpikeClient>(
    `SELECT c.id, c.name, c.niche, s.conversion_event, c.diagnostic_alerts
     FROM clients c LEFT JOIN creative_settings s ON s.client_id = c.id
     WHERE NOT c.is_demo AND EXISTS (
       SELECT 1 FROM ad_costs a WHERE a.client_id = c.id AND a.platform = 'facebook_ads' AND a.spend > 0
         AND a.date BETWEEN $1 AND $2)`,
    [addDays(today, -SPIKE.baselineDays), addDays(today, -1)]
  )
  let sent = 0
  for (const c of clients) {
    try {
      sent += await runSpikeFlagsFor(c, today)
    } catch (err) {
      console.error(`[spikeFlags] client ${c.id} failed:`, (err as Error).message)
    }
  }
  return sent
}
