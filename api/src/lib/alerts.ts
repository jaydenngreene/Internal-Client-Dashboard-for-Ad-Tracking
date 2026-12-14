import { db } from '../db'
import { sendEmail } from './email'
import { postColored, SLACK_COLORS, slackUrls } from './slackPost'
import { alertDestinations } from './teamAllowlist'

export interface AlertConfig {
  slack_webhook_url?: string
  slack_team_channel_id?: string // a #gcg- channel Kado built (no webhook)
  alert_email?: string
  alert_phone?: string
}

interface TwilioConfig {
  account_sid: string
  auth_token: string
}

async function getAlertConfig(clientId: string): Promise<AlertConfig | null> {
  const { rows } = await db.query<{ config: AlertConfig }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'alerts'`,
    [clientId]
  )
  return rows[0]?.config ?? null
}

async function sendSlackAlert(url: string, title: string, message: string, color: string): Promise<void> {
  await postColored(url, { color, title: `*${title}*`, body: message })
}

// Reuses whatever Twilio account_sid/auth_token the client already has configured
// for call tracking (Step 11) and one of their own registered tracking numbers as
// the "from" — this app never provisions its own Twilio account, same boundary as
// everywhere else Twilio is touched. Silently skipped if either is missing.
async function sendSmsAlert(clientId: string, toPhone: string, message: string): Promise<void> {
  const [twilioRow, numberRow] = await Promise.all([
    db.query<{ config: TwilioConfig }>(
      `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'twilio'`,
      [clientId]
    ),
    db.query<{ phone_number: string }>(`SELECT phone_number FROM tracking_numbers WHERE client_id = $1 LIMIT 1`, [
      clientId,
    ]),
  ])
  const twilioConfig = twilioRow.rows[0]?.config
  const fromNumber = numberRow.rows[0]?.phone_number
  if (!twilioConfig || !fromNumber) {
    console.warn(`[alerts] SMS skipped for client ${clientId} — no Twilio config or tracking number registered.`)
    return
  }

  const auth = Buffer.from(`${twilioConfig.account_sid}:${twilioConfig.auth_token}`).toString('base64')
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${twilioConfig.account_sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: toPhone, From: fromNumber, Body: message }),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Twilio SMS send failed (${res.status}): ${text}`)
  }
}

// Dispatches an alert to whichever channels a client has configured (Slack/email/
// SMS, any subset). Same never-throw, log-and-continue-per-channel convention as
// sendConversionSignals/dispatchEvent — an alert-delivery failure must never break
// whatever anomaly-detection or auto-pause flow triggered it.
// Slack color defaults to red (needs attention); wins pass SLACK_COLORS.win.
export async function sendAlert(clientId: string, title: string, message: string, color: string = SLACK_COLORS.urgent): Promise<void> {
  const config = await getAlertConfig(clientId)
  if (!config) return

  const tasks: Promise<void>[] = []
  // 2026-12-11: the team webhook if set, otherwise the #gcg- channel Kado
  // built (same resolution as every other team post, slackPost.slackUrls).
  const { teamUrl } = slackUrls(config)
  if (teamUrl) {
    tasks.push(
      sendSlackAlert(teamUrl, title, message, color).catch((err) =>
        console.error(`[alerts] Slack send failed for client ${clientId}:`, (err as Error).message)
      )
    )
  }
  // 2026-12-14: email and SMS go to the GCG team only (lib/teamAllowlist.ts),
  // checked again here so a value saved before the rule never gets through.
  const to = await alertDestinations(clientId, config)
  if (to.email) {
    tasks.push(
      sendEmail(to.email, title, `<p>${message.replace(/\n/g, '<br/>')}</p>`).catch((err) =>
        console.error(`[alerts] email send failed for client ${clientId}:`, (err as Error).message)
      )
    )
  }
  if (to.phone) {
    tasks.push(
      sendSmsAlert(clientId, to.phone, `${title}: ${message}`).catch((err) =>
        console.error(`[alerts] SMS send failed for client ${clientId}:`, (err as Error).message)
      )
    )
  }
  await Promise.all(tasks)
}
