import { db } from '../../db'
import { atLeast, EffectiveRole, getClientRole } from '../access'
import { kadoActor, slackActor } from '../budgetChanges'
import { getSetup, setManualItem, setupItemDef, SetupItemView } from '../clientSetup'
import { formUrl, ensureIcaRun } from '../ica/pipeline'
import { clientMention, slackCall } from '../slackChannels'
import {
  allSetText, brandName, ChecklistAction, clientDailyMessage, clientItemDefs, ClientLine, clientOpenCount, daysOpen, etDay,
  movedMessage, notYetText, Side, teamMessage, TeamLine, welcomeMessage,
} from './render'

// Onboarding checklists in Slack (2026-12-11): posting, daily carryover and
// clicks. Both lists read and write the same rows as Kado's "Setup: N left"
// panel (client_setup_items), so a tick anywhere shows everywhere: after every
// change the live message on each side is redrawn from the database.
//
// slack_setup_checklists (migration 092) holds the one live message per
// client and side. Each weekday a fresh message is posted and the old one is
// updated to "Moved to today's checklist", so there is only one list to tick.
//   client side: 10 AM ET, only once the client has joined (the welcome post
//                starts it), until every client item is ticked; then "All
//                set, thank you!" once.
//   team side:   right after the morning brief, while anything is left.

export interface LiveRow {
  client_id: string
  side: Side
  channel_id: string
  message_ts: string | null
  intro: string | null
  posted_on: string | null
  started_at: Date
  finished_at: Date | null
  item_keys: string[] | null
}

const ROW_COLS = `client_id, side, channel_id, message_ts, intro, to_char(posted_on, 'YYYY-MM-DD') AS posted_on, started_at, finished_at, item_keys`

export async function loadRow(clientId: string, side: Side): Promise<LiveRow | null> {
  const { rows } = await db.query<LiveRow>(`SELECT ${ROW_COLS} FROM slack_setup_checklists WHERE client_id = $1 AND side = $2`, [clientId, side])
  return rows[0] ?? null
}

async function saveRow(r: { clientId: string; side: Side; channelId: string; ts: string; intro: string | null; postedOn: string; keys: string[] | null }): Promise<void> {
  await db.query(
    `INSERT INTO slack_setup_checklists (client_id, side, channel_id, message_ts, intro, posted_on, item_keys)
     VALUES ($1, $2, $3, $4, $5, $6::date, $7)
     ON CONFLICT (client_id, side) DO UPDATE SET channel_id = EXCLUDED.channel_id, message_ts = EXCLUDED.message_ts, intro = EXCLUDED.intro,
       posted_on = EXCLUDED.posted_on, item_keys = EXCLUDED.item_keys, updated_at = NOW()`,
    [r.clientId, r.side, r.channelId, r.ts, r.intro, r.postedOn, r.keys]
  )
}

interface Basics {
  name: string
  niche: string | null
  clientChannel: string | null
  teamChannel: string | null
}

async function basics(clientId: string): Promise<Basics | null> {
  const { rows } = await db.query<Basics>(
    `SELECT c.name, c.niche, ci.config->>'slack_client_channel_id' AS "clientChannel", ci.config->>'slack_team_channel_id' AS "teamChannel"
     FROM clients c LEFT JOIN client_integrations ci ON ci.client_id = c.id AND ci.platform = 'alerts' WHERE c.id = $1`,
    [clientId]
  )
  return rows[0] ?? null
}

/** The live ICA form link (the open run's token). With create, makes a run when there's none. */
async function icaLink(clientId: string, create: boolean): Promise<string | null> {
  if (create) return ensureIcaRun(clientId).then((r) => r.url).catch(() => null)
  const { rows } = await db.query<{ token: string }>(
    `SELECT token FROM ica_runs WHERE client_id = $1 AND status = 'awaiting_form' ORDER BY created_at DESC LIMIT 1`,
    [clientId]
  )
  return rows[0] ? formUrl(rows[0].token) : null
}

async function whoToAdd(clientId: string, niche: string | null): Promise<string | null> {
  const { clientOwnerAccess, whoToAddLine } = await import('../slackJoin')
  const owner = await clientOwnerAccess(clientId).catch(() => null)
  return owner ? whoToAddLine(owner, niche) : null
}

/** The client's list with each item's status and day count. `keys` limits it to the items a message showed. */
export function clientLines(
  setup: { items: SetupItemView[]; niche: string | null },
  startedAt: Date | string,
  icaUrl: string | null,
  today: string,
  keys: string[] | null = null
): ClientLine[] {
  const status = new Map(setup.items.map((i) => [i.key, i.status]))
  const days = daysOpen(startedAt, today)
  const defs = clientItemDefs(setup.niche, icaUrl).filter((d) => status.has(d.key))
  const shown = keys ? defs.filter((d) => keys.includes(d.key)) : defs
  return shown.map((def) => ({ def, status: status.get(def.key)!, days }))
}

export function teamLines(setup: { items: SetupItemView[] }, startedAt: Date | string, today: string): TeamLine[] {
  const days = daysOpen(startedAt, today)
  return setup.items.map((i) => ({ def: i, status: i.status, detail: i.detail, doneBy: i.doneBy, days }))
}

const kadoUrl = (clientId: string) => (process.env.DASHBOARD_URL ? `${process.env.DASHBOARD_URL}/clients/${clientId}` : null)

async function post(channel: string, payload: Record<string, unknown>): Promise<string> {
  const r = await slackCall('chat.postMessage', { channel, unfurl_links: false, unfurl_media: false, ...payload })
  return String(r.ts)
}

async function update(channel: string, ts: string, payload: Record<string, unknown>): Promise<void> {
  await slackCall('chat.update', { channel, ts, ...payload })
}

async function moveOld(row: LiveRow | null): Promise<void> {
  if (!row?.message_ts) return
  await update(row.channel_id, row.message_ts, movedMessage(row.intro)).catch((err) => console.warn('[setup-slack] could not move old list', err))
}

// ---------- Rendering the live messages ----------

async function clientPayload(clientId: string, row: LiveRow, b: Basics, setup: Awaited<ReturnType<typeof getSetup>>): Promise<Record<string, unknown>> {
  const today = etDay()
  const lines = clientLines(setup, row.started_at, await icaLink(clientId, false), today, row.item_keys)
  const who = await whoToAdd(clientId, setup.niche)
  if (row.intro) return welcomeMessage(clientId, row.intro, lines, row.intro.split('\n')[0], who)
  return clientDailyMessage(clientId, await clientMention(clientId), brandName(b.name), lines, who)
}

/** Redraw both live lists from the database, and post "All set" once when the client's items are done. */
export async function onSetupChanged(clientId: string): Promise<void> {
  const [b, setup, client, team] = await Promise.all([basics(clientId), getSetup(clientId), loadRow(clientId, 'client'), loadRow(clientId, 'team')])
  if (!b) return
  if (client?.message_ts) {
    await update(client.channel_id, client.message_ts, await clientPayload(clientId, client, b, setup)).catch((err) => console.warn('[setup-slack] client list update failed', err))
    await settleClient(clientId, client, b, setup)
  }
  if (team?.message_ts) {
    await update(team.channel_id, team.message_ts, teamMessage(clientId, brandName(b.name), teamLines(setup, team.started_at, etDay()), kadoUrl(clientId))).catch(
      (err) => console.warn('[setup-slack] team list update failed', err)
    )
  }
}

/** "All set, thank you!" once when nothing is left for the client; re-arms if an item reopens. */
async function settleClient(clientId: string, row: LiveRow, b: Basics, setup: Awaited<ReturnType<typeof getSetup>>): Promise<boolean> {
  const left = clientOpenCount(clientLines(setup, row.started_at, null, etDay()))
  if (left > 0) {
    if (row.finished_at) await db.query(`UPDATE slack_setup_checklists SET finished_at = NULL WHERE client_id = $1 AND side = 'client'`, [clientId])
    return false
  }
  const { rowCount } = await db.query(
    `UPDATE slack_setup_checklists SET finished_at = NOW() WHERE client_id = $1 AND side = 'client' AND finished_at IS NULL`,
    [clientId]
  )
  if (!rowCount) return false
  const channel = b.clientChannel ?? row.channel_id
  await post(channel, { text: allSetText(await clientMention(clientId), brandName(b.name)) })
  return true
}

// ---------- Welcome (client joins #client-<brand>) ----------

/** Posts the welcome with the client's checklist and makes it the live list. Returns its ts. */
export async function postWelcome(a: {
  clientId: string
  channel: string
  intro: string
  fallback: string
  icaUrl: string | null
  whoToAdd: string | null
}): Promise<string> {
  const [setup, row] = await Promise.all([getSetup(a.clientId), loadRow(a.clientId, 'client')])
  const today = etDay()
  const lines = clientLines(setup, row?.started_at ?? new Date(), a.icaUrl, today)
  const ts = await post(a.channel, welcomeMessage(a.clientId, a.intro, lines, a.fallback, a.whoToAdd))
  // A second guest joining: their welcome becomes the live list.
  await moveOld(row)
  await saveRow({ clientId: a.clientId, side: 'client', channelId: a.channel, ts, intro: a.intro, postedOn: today, keys: lines.map((l) => l.def.key) })
  return ts
}

// ---------- Daily carryover ----------

/** 10 AM ET weekdays: today's remaining client items in #client-<brand>. */
export async function runClientChecklists(): Promise<{ posted: number; allSet: number }> {
  const { rows } = await db.query<LiveRow>(`SELECT ${ROW_COLS} FROM slack_setup_checklists WHERE side = 'client'`)
  const today = etDay()
  let posted = 0, allSet = 0
  for (const row of rows) {
    try {
      const b = await basics(row.client_id)
      if (!b) continue
      const setup = await getSetup(row.client_id)
      const icaOpen = setup.items.some((i) => i.key === 'ica_questionnaire' && i.status === 'todo')
      const lines = clientLines(setup, row.started_at, icaOpen ? await icaLink(row.client_id, true) : null, today)
      const open = lines.filter((l) => l.status === 'todo')
      if (!open.length) {
        if (await settleClient(row.client_id, row, b, setup)) allSet++
        continue
      }
      if (row.posted_on === today) continue
      const channel = b.clientChannel ?? row.channel_id
      const payload = clientDailyMessage(row.client_id, await clientMention(row.client_id), brandName(b.name), open, await whoToAdd(row.client_id, setup.niche))
      const ts = await post(channel, payload)
      await moveOld(row)
      await saveRow({ clientId: row.client_id, side: 'client', channelId: channel, ts, intro: null, postedOn: today, keys: open.map((l) => l.def.key) })
      if (row.finished_at) await db.query(`UPDATE slack_setup_checklists SET finished_at = NULL WHERE client_id = $1 AND side = 'client'`, [row.client_id])
      posted++
    } catch (err) {
      console.error(`[setup-slack] client checklist failed for ${row.client_id}`, err)
    }
  }
  return { posted, allSet }
}

/** Weekday mornings, right after the brief: the full setup checklist in #gcg-<brand> while anything is left. */
export async function runTeamChecklists(): Promise<{ posted: number }> {
  const { rows } = await db.query<{ id: string; name: string; channel: string }>(
    `SELECT c.id, c.name, ci.config->>'slack_team_channel_id' AS channel
     FROM clients c JOIN client_integrations ci ON ci.client_id = c.id AND ci.platform = 'alerts'
     WHERE NULLIF(ci.config->>'slack_team_channel_id', '') IS NOT NULL ORDER BY c.name`
  )
  const today = etDay()
  let posted = 0
  for (const c of rows) {
    try {
      const setup = await getSetup(c.id)
      if (setup.left === 0) continue
      const row = await loadRow(c.id, 'team')
      if (row?.posted_on === today) continue
      const ts = await post(c.channel, teamMessage(c.id, brandName(c.name), teamLines(setup, row?.started_at ?? new Date(), today), kadoUrl(c.id)))
      await moveOld(row)
      await saveRow({ clientId: c.id, side: 'team', channelId: c.channel, ts, intro: null, postedOn: today, keys: null })
      posted++
    } catch (err) {
      console.error(`[setup-slack] team checklist failed for ${c.id}`, err)
    }
  }
  return { posted }
}

// ---------- Clicks ----------

export type ActorCheck = { ok: true; userId: string; role: EffectiveRole; label: string } | { ok: false; message: string }

/** The Kado user behind a Slack user (matched by email, like /kado-ad), with edit access on this client. */
export async function teamActor(slackUserId: string, clientId: string): Promise<ActorCheck> {
  if (!slackUserId) return { ok: false, message: "Kado couldn't tell who you are in Slack." }
  const info = await slackCall('users.info', { user: slackUserId }, true).catch(() => null)
  const u = info?.user as { is_bot?: boolean; deleted?: boolean; is_restricted?: boolean; is_ultra_restricted?: boolean; profile?: { email?: string } } | undefined
  if (!u) return { ok: false, message: "Kado couldn't look you up in Slack. Try again in a minute." }
  if (u.is_bot || u.deleted || u.is_restricted || u.is_ultra_restricted) return { ok: false, message: 'Only the GCG team can tick this list.' }
  const email = (u.profile?.email ?? '').trim().toLowerCase()
  if (!email) return { ok: false, message: "Kado can't see your Slack email, so it can't match you to a Kado login." }
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1`, [email])
  if (!rows[0]) return { ok: false, message: `No Kado login uses ${email}. Ask an admin to add you in Kado (Team).` }
  const role = await getClientRole(clientId, rows[0].id)
  if (!role || !atLeast(role, 'media_buyer')) return { ok: false, message: 'You need edit access on this client in Kado (media buyer, account lead or admin) to tick setup items.' }
  return { ok: true, userId: rows[0].id, role, label: (await kadoActor(rows[0].id)).label }
}

/** In the client's thread: GCG checked a client tick and it isn't there yet. */
export async function notifyNotYet(clientId: string, key: string): Promise<void> {
  const [b, row] = await Promise.all([basics(clientId), loadRow(clientId, 'client')])
  const channel = b?.clientChannel ?? row?.channel_id
  if (!b || !channel) return
  const def = clientItemDefs(b.niche, await icaLink(clientId, false)).find((d) => d.key === key)
  if (!def) return
  await post(channel, { text: notYetText(await clientMention(clientId), def), ...(row?.message_ts && row.channel_id === channel ? { thread_ts: row.message_ts } : {}) })
}

/**
 * A change from Kado (the dashboard panel). Unticking something the client
 * said was done tells the client in their thread. Both Slack lists redraw.
 */
export async function setItemFromKado(clientId: string, key: string, status: 'done' | 'not_needed' | 'todo', by: string): Promise<boolean> {
  const before = (await getSetup(clientId)).items.find((i) => i.key === key)?.status
  if (!(await setManualItem(clientId, key, status, by))) return false
  setImmediate(async () => {
    if (before === 'client_done' && status === 'todo') await notifyNotYet(clientId, key).catch((err) => console.warn('[setup-slack] not-yet note failed', err))
    await onSetupChanged(clientId).catch((err) => console.warn('[setup-slack] redraw failed', err))
  })
  return true
}

export type ClickResult = { ok: true; changed: boolean } | { ok: false; message: string }

/** A tick or untick on either list. The caller redraws (onSetupChanged) either way. */
export async function handleChecklistAction(a: ChecklistAction, slackUserId: string, channelId: string): Promise<ClickResult> {
  const row = await loadRow(a.clientId, a.side)
  if (!row || row.channel_id !== channelId) return { ok: false, message: 'This checklist belongs to another channel.' }
  const setup = await getSetup(a.clientId)
  const item = setup.items.find((i) => i.key === a.key)
  const def = setupItemDef(a.key)
  if (!item || !def || def.kind !== 'manual') return { ok: false, message: 'Kado checks that one itself.' }
  const cur = item.status

  if (a.side === 'client') {
    if (!clientItemDefs(setup.niche, null).some((d) => d.key === a.key)) return { ok: false, message: "That item isn't on your list." }
    if (a.pick === 'done') {
      if (cur !== 'todo') return { ok: true, changed: false }
      await setManualItem(a.clientId, a.key, 'client_done', `${(await slackActor(slackUserId)).label} (client)`)
      return { ok: true, changed: true }
    }
    if (cur === 'client_done') {
      await setManualItem(a.clientId, a.key, 'todo', '')
      return { ok: true, changed: true }
    }
    if (cur === 'done') return { ok: false, message: "The GCG team already checked this one. If something changed, post here and we'll take a look." }
    return { ok: true, changed: false }
  }

  const actor = await teamActor(slackUserId, a.clientId)
  if (!actor.ok) return actor
  if (def.ownerOnly && actor.role !== 'owner') return { ok: false, message: 'Jayden only: only the account owner can tick this.' }
  const want: 'done' | 'not_needed' | 'todo' | null =
    a.pick === 'confirm' || a.pick === 'done'
      ? 'done'
      : a.pick === 'not_needed'
        ? def.canSkip ? 'not_needed' : null
        : a.pick === 'reject'
          ? 'todo'
          : cur === 'client_done' ? null : 'todo'
  if (!want || want === cur) return { ok: true, changed: false }
  await setManualItem(a.clientId, a.key, want, actor.label)
  if (cur === 'client_done' && want === 'todo') await notifyNotYet(a.clientId, a.key).catch((err) => console.warn('[setup-slack] not-yet note failed', err))
  return { ok: true, changed: true }
}
