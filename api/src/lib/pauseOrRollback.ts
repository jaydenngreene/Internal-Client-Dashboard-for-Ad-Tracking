import { db } from '../db'
import { getRuleSettings, type BudgetChange, type RulebookTarget, type RuleSettings } from './rulebook'
import { cardText } from './rulebook/cards'
import type { SavedVerdict } from './rulebook/store'
import { cooldownStatus, guardBudgetChange, loadBudgetChanges } from './rulebook/cooldown'
import { addDays, etToday } from './metrics/etDate'
import { getDailyBudgetBase } from './adBudget'
import { postChange } from './changeLog'
import { actId, actions, button, cardId, context, esc, money, SOP_PREFIX } from './sop/blocks'
import { metaFor, setDailyBudgetCents, setStatus } from './sop/meta'
import type { Actor } from './budgetChanges'
import type { FollowupRow } from './recFollowups'

// "Pause or roll back" (2026-12-14, required by Jayden). The rulebook's
// budget_pause verdict: an ad set or campaign still pauseOverPct (20%) over
// target on settled 7 and 14 days, cutFollowupDays (3) days after a cut.
//
// Every cut (Kado or Ads Manager) books a rec_followups row for 3 ET days
// later. The 5:20 AM ET job (after the 4:45 rulebook_evaluate) reads that
// morning's saved verdicts for the cut object:
//   - budget_pause verdict: this card. Buttons: Roll back the raise (only when
//     the over-target followed a raise, and not inside the 72h cooldown),
//     Pause, Keep and check again in 3 days, Dismiss.
//   - hold verdict (at or above break-even): nothing posted. The hold rule
//     protects it, so it never gets a pause card.
//   - wait / learning: judged again tomorrow.
//   - anything else: recovered. Nothing is posted (the cut was already in the
//     change log); the row is closed with outcome 'recovered'.
// The clicks land here through sopActions.ts (action ids sop:fu:<verb>:<id>).

export type CutDecision =
  | { outcome: 'over'; verdict: SavedVerdict }
  | { outcome: 'held'; verdict: SavedVerdict }
  | { outcome: 'wait' }
  | { outcome: 'recovered' }

/** Pure: what the cut follow-up does, from the cut object's verdicts this morning. */
export function decideCutFollowup(verdicts: SavedVerdict[]): CutDecision {
  const hold = verdicts.find((v) => v.action === 'hold')
  if (hold) return { outcome: 'held', verdict: hold }
  const pause = verdicts.find((v) => v.action === 'pause')
  if (pause) return { outcome: 'over', verdict: pause }
  if (verdicts.some((v) => v.action === 'wait' || v.action === 'learning')) return { outcome: 'wait' }
  return { outcome: 'recovered' }
}

export interface RaiseBefore {
  at: string
  before: number
  after: number
}

/** Pure: the newest raise at or before the cut (within the 14 days Kado keeps). */
export function raiseBeforeCut(changes: BudgetChange[], cutAt: string | Date): RaiseBefore | null {
  const cutT = new Date(cutAt).getTime()
  let best: RaiseBefore | null = null
  for (const c of changes) {
    const t = Date.parse(c.at)
    if (!Number.isFinite(t) || t > cutT || c.before === null || c.after === null || !(c.after > c.before)) continue
    if (!best || t > Date.parse(best.at)) best = { at: c.at, before: c.before, after: c.after }
  }
  return best
}

/** Pure: the roll-back budget (back to before the raise, at most maxChangePct in one change), or null when there's nothing to roll back. */
export function rollbackTo(current: number | null, raise: RaiseBefore | null, maxChangePct: number): number | null {
  if (current === null || !raise || !(current > raise.before + 0.004)) return null
  return Math.round(Math.max(raise.before, current * (1 - maxChangePct)) * 100) / 100
}

const shortEt = (d: Date | string) => new Date(d).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' })

export interface PauseCardInput {
  row: Pick<FollowupRow, 'id' | 'level' | 'object_id' | 'object_name' | 'before_daily' | 'after_daily' | 'created_at'>
  verdict: SavedVerdict
  target: (Pick<RulebookTarget, 'breakEvenKnown'> & Partial<Pick<RulebookTarget, 'source'>>) | null
  settings: Pick<RuleSettings, 'pauseOverPct' | 'cutFollowupDays'>
  current: number | null
  raise: RaiseBefore | null
  rollbackTo: number | null
  /** "Next change allowed ..." while the budget is in its 72h cooldown. */
  cooldownLabel: string | null
}

/** Pure: the card. */
export function pauseCardBlocks(i: PauseCardInput): { title: string; text: string; blocks: unknown[] } {
  const { row, verdict: v } = i
  const key = `fu:${row.id}`
  const name = row.object_name ?? v.entityName ?? row.object_id
  const what = row.level === 'campaign' ? 'campaign' : 'ad set'
  const where = row.level === 'adset' && v.campaignName ? ` (ad set in \`${esc(v.campaignName)}\`)` : ''
  const before = row.before_daily !== null ? Number(row.before_daily) : null
  const after = row.after_daily !== null ? Number(row.after_daily) : null
  const cutWhat = before !== null && after !== null ? ` (${money(before)} to ${money(after)}/day)` : ''
  const over = Math.round(i.settings.pauseOverPct * 100)
  const lines = [
    `*Pause or roll back* \`${esc(name)}\`${where}`,
    `Cut on ${shortEt(row.created_at)}${cutWhat}. ${i.settings.cutFollowupDays}+ days later it's still ${over}%+ over target on settled data.`,
  ]
  if (i.raise) lines.push(`It went over target after a raise on ${shortEt(i.raise.at)} (${money(i.raise.before)} to ${money(i.raise.after)}/day).`)
  lines.push(esc(cardText(v, i.target)))
  const text = lines.join('\n')

  const buttons: unknown[] = []
  if (i.rollbackTo !== null && !i.cooldownLabel && i.current !== null) {
    buttons.push(
      button(`${SOP_PREFIX}:fu:rollback:${row.id}`, `Roll back the raise (${money(i.rollbackTo)}/day)`, {
        style: 'primary',
        confirm: { title: 'Roll back the raise?', text: `Are you sure? *${esc(name)}* goes from ${money(i.current)} to ${money(i.rollbackTo)} a day in Meta.`, yes: 'Yes, roll it back' },
      })
    )
  }
  buttons.push(
    button(`${SOP_PREFIX}:fu:pause:${row.id}`, `Pause ${what}`, {
      style: 'danger',
      confirm: { title: `Pause this ${what}?`, text: `Are you sure you want to pause *${esc(name)}*? Kado pauses it in Meta right away.`, yes: 'Yes, pause it' },
    }),
    button(`${SOP_PREFIX}:fu:keep:${row.id}`, `Keep and check again in ${i.settings.cutFollowupDays} days`),
    button(`${SOP_PREFIX}:fu:dismiss:${row.id}`, 'Dismiss')
  )
  const blocks: unknown[] = [{ type: 'section', block_id: cardId(key), text: { type: 'mrkdwn', text } }, actions(actId(key), buttons)]
  if (i.cooldownLabel) blocks.push(context(`${i.cooldownLabel} (72-hour cooldown on budget changes, so no roll back yet). Pausing isn't a budget change.`))
  return { title: `Pause or roll back: ${name}`, text, blocks }
}

/** Builds the card for one due cut follow-up whose verdict says still over. */
export async function buildPauseCard(
  clientId: string,
  row: PauseCardInput['row'],
  verdict: SavedVerdict,
  target: PauseCardInput['target'],
  now: Date = new Date()
): Promise<{ card: { title: string; text: string; blocks: unknown[] }; rollbackTo: number | null }> {
  const settings = await getRuleSettings(clientId)
  const changes = (await loadBudgetChanges(clientId, [row.object_id])).get(row.object_id) ?? []
  const current = verdict.dailyBudget ?? (row.after_daily !== null ? Number(row.after_daily) : null)
  const cutAt = latestCutAt(changes) ?? new Date(row.created_at).toISOString()
  const raise = raiseBeforeCut(changes, cutAt)
  const to = rollbackTo(current, raise, settings.maxChangePct)
  const cd = cooldownStatus(changes, now, settings)
  const card = pauseCardBlocks({ row, verdict, target, settings, current, raise: to !== null ? raise : null, rollbackTo: to, cooldownLabel: cd.inCooldown ? cd.label : null })
  return { card, rollbackTo: to }
}

function latestCutAt(changes: BudgetChange[]): string | null {
  let best: string | null = null
  for (const c of changes) if (c.before !== null && c.after !== null && c.after < c.before && (!best || c.at > best)) best = c.at
  return best
}

// ---------- clicks ----------

export type PauseCardVerb = 'pause' | 'rollback' | 'keep' | 'dismiss'
export type PauseCardResult = { ok: true; line: string } | { ok: false; message: string }

type StoredRow = FollowupRow & { verdict: (SavedVerdict & { rollbackTo?: number | null }) | null }

/** One click on the card. Claimed first, so a double click acts once; put back when it fails. */
export async function actOnPauseCard(id: string, verb: PauseCardVerb, by: Actor, now: Date = new Date()): Promise<PauseCardResult> {
  const { rows } = await db.query<StoredRow>(
    `UPDATE rec_followups SET status = 'acted', acted_by = $2, resolved_at = NOW() WHERE id = $1 AND kind = 'cut' AND status = 'posted' RETURNING *`,
    [id, by.label]
  )
  const row = rows[0]
  if (!row) return { ok: false, message: 'Someone already answered this card. Nothing was changed this time.' }
  const name = row.object_name ?? row.object_id
  const undo = async (message: string): Promise<PauseCardResult> => {
    await db.query(`UPDATE rec_followups SET status = 'posted', acted_by = NULL, resolved_at = NULL, error = $2 WHERE id = $1`, [id, message]).catch(() => undefined)
    return { ok: false, message }
  }

  if (verb === 'dismiss') {
    await db.query(`UPDATE rec_followups SET status = 'dismissed', outcome = 'dismissed' WHERE id = $1`, [id])
    return { ok: true, line: `:heavy_minus_sign: Pause or roll back \`${esc(name)}\`: dismissed by ${esc(by.label)}.` }
  }
  if (verb === 'keep') {
    const s = await getRuleSettings(row.client_id)
    const due = addDays(etToday(now), s.cutFollowupDays)
    await db.query(`UPDATE rec_followups SET status = 'done', outcome = 'kept' WHERE id = $1`, [id])
    await db.query(
      `INSERT INTO rec_followups (client_id, kind, platform, level, object_id, object_name, budget_change_id, before_daily, after_daily, due_on)
       SELECT client_id, 'cut', platform, level, object_id, object_name, budget_change_id, before_daily, after_daily, $2 FROM rec_followups WHERE id = $1
       ON CONFLICT (kind, platform, object_id) WHERE status = 'pending' DO UPDATE SET due_on = EXCLUDED.due_on`,
      [id, due]
    )
    return { ok: true, line: `:hourglass_flowing_sand: \`${esc(name)}\` *kept* by ${esc(by.label)}. Kado judges it again on ${shortEt(`${due}T12:00:00Z`)}.` }
  }

  const m = await metaFor(row.client_id)
  if (!m) return undo('This client has no Meta connection in Kado.')
  const note = row.verdict ? `${row.verdict.ruleName}.` : null
  try {
    if (verb === 'pause') {
      await setStatus(m, row.object_id, 'PAUSED')
      await db.query(`UPDATE rec_followups SET outcome = 'paused' WHERE id = $1`, [id])
      await postChange({ clientId: row.client_id, action: 'pause', level: row.level, objectId: row.object_id, objectName: name, by, note })
      return { ok: true, line: `:no_entry: \`${esc(name)}\` *paused* by ${esc(by.label)} (still over target ${shortEt(row.created_at)} cut + 3 days; changed in Meta).` }
    }
    // rollback
    const to = row.verdict?.rollbackTo ?? null
    if (to === null || to === undefined) return undo('There is no raise to roll back on this card.')
    const live = await getDailyBudgetBase(row.client_id, m.config, row.object_id)
    if (live.daily === null) return undo(`${name} has no daily budget of its own any more. Nothing was changed.`)
    if (!(live.daily > to)) return undo(`${name} is already at ${money(live.daily)}/day. Nothing was changed.`)
    const guard = await guardBudgetChange(row.client_id, row.object_id, live.daily, to, { now })
    if (!guard.ok) return undo(guard.message)
    await setDailyBudgetCents(m, row.object_id, Math.round(to * 100))
    await db.query(`UPDATE rec_followups SET outcome = 'rolled_back' WHERE id = $1`, [id])
    // A roll back is a cut: recordBudgetChange logs it and books its own follow-up.
    const { recordBudgetChange } = await import('./budgetChanges')
    await recordBudgetChange({ clientId: row.client_id, platform: row.platform, objectId: row.object_id, objectName: name, level: row.level === 'campaign' ? 'campaign' : 'adset', beforeDaily: live.daily, afterDaily: to, by, note })
    return { ok: true, line: `:rewind: \`${esc(name)}\` *raise rolled back* by ${esc(by.label)}: ${money(live.daily)} to ${money(to)}/day (changed in Meta).` }
  } catch (err) {
    return undo(`Meta refused it: ${err instanceof Error ? err.message : String(err)}`)
  }
}
