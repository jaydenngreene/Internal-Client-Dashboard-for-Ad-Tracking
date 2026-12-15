import { db } from '../db'
import { getRuleSettings, ruleLine, sourceLine, type RuleContext, type Verdict } from './rulebook'
import { REAL_TARGET_LINE } from './rulebook/explain'
import { addDays, etToday } from './metrics/etDate'
import { cooldownLabels, guardBudgetChange } from './rulebook/cooldown'
import { executeBudgetStep, getDailyBudgetBase } from './adBudget'
import { recordBudgetChange, type Actor } from './budgetChanges'
import { BREAKOUT_MULTIPLIERS, breakoutCopyHeld, judgeBreakout } from './rulebook/rules/breakout'
import { fitFor, getHeadroom, headroomLine } from './budgetAware'
import { postChange } from './changeLog'
import { SLACK_COLORS } from './slackPost'
import { actId, actions, button, cardId, esc, money, postTeamCard, section, SOP_PREFIX } from './sop/blocks'
import { deepCopyAdset, metaFor, setDailyBudgetCents, setStatus } from './sop/meta'
import { loadRuleInputs, type RuleInputs } from './sop/ruleInputs'
import type { Headroom } from './rulebook'

// Breakout cards (SOP 2026-12-14). The rule is rulebook/rules/breakout.ts.
//   1. Daily (ET_JOBS 5:25 AM, after the 4:45 rulebook_evaluate): an ad set
//      30%+ under target CPA over 3 days on 5+ purchases (client settings
//      breakoutUnderPct, breakoutMinPurchases) gets a card: Duplicate at 1.5x / 2x (each asks "Are you
//      sure?") or Dismiss, with the headroom line (funded from headroom).
//   2. The click: Meta deep copy into the same campaign, built PAUSED, daily
//      budget set, then turned on. Logged in the change log.
//   3. From 3 days after the copy went live, Kado checks it daily (up to a
//      week). Once it has held target for 3 days: a card to cut the original
//      20%, turn it off, or keep both.

type Row = {
  id: string
  client_id: string
  source_adset_id: string
  source_name: string | null
  campaign_id: string | null
  source_daily: string | null
  multiplier: string | null
  copy_adset_id: string | null
  copy_daily: string | null
  status: string
  verdict: Verdict | null
  live_at: Date | null
}

const pctText = (m: number) => `${m}x`

/** The first card: rule line, headroom, 1.5x / 2x / Dismiss. */
export function breakoutBlocks(id: string, v: Verdict, sourceDaily: number, h: Headroom, notes: string[] = []): { title: string; text: string; blocks: unknown[] } {
  const key = `bo:${id}`
  const name = v.entityName
  const room = headroomLine(h)
  const extra = notes.map((n) => `\n${esc(n)}`).join('')
  const text = `*Breakout* \`${esc(name)}\` (${money(sourceDaily)}/day)\n${esc(ruleLine(v))}\n_${esc(sourceLine(v))}_${extra}\nDuplicate it at a higher budget (same campaign) and leave the original alone.\n${esc(room)}`
  const buttons = BREAKOUT_MULTIPLIERS.map((m) => {
    const daily = Math.round(sourceDaily * m * 100) / 100
    const fit = fitFor(daily, h)
    const over = fit.fits === false ? ` That is ${money(fit.shortByDaily)}/day more than the monthly budget has left.` : ''
    return button(`${SOP_PREFIX}:bo:go:${id}:${m * 10}`, `Duplicate at ${pctText(m)} (${money(daily)}/day)`, {
      style: m === BREAKOUT_MULTIPLIERS[0] ? 'primary' : undefined,
      confirm: {
        title: 'Duplicate this ad set?',
        text: `Are you sure? Kado copies *${esc(name)}* with its ads into the same campaign, paused, sets the copy to ${money(daily)}/day, then turns it on. The original stays at ${money(sourceDaily)}/day.${over}`,
        yes: 'Yes, duplicate it',
      },
    })
  })
  buttons.push(button(`${SOP_PREFIX}:bo:dismiss:${id}`, 'Dismiss'))
  return { title: `Breakout: ${name}`, text, blocks: [section(cardId(key), text), actions(actId(key), buttons)] }
}

/** The target line when the target is the real 30-day number. */
export function targetNotes(ctx: Pick<RuleContext, 'target'>): string[] {
  return ctx.target.source === 'real_30d' ? [REAL_TARGET_LINE] : []
}

/** One client: offer every breakout ad set not offered in the last week. */
export async function detectBreakouts(clientId: string, now: Date = new Date(), inputs?: RuleInputs): Promise<number> {
  const ins = inputs ?? (await loadRuleInputs(clientId, now))
  let h: Headroom | null = null
  let posted = 0
  const notes = targetNotes(ins.ctx)
  for (const e of ins.entities.adsets) {
    const v = judgeBreakout(e, ins.ctx)
    // The copy needs a daily budget of its own (not a campaign budget).
    if (!v || !e.dailyBudget) continue
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO breakout_copies (client_id, source_adset_id, source_name, campaign_id, source_daily, verdict)
       SELECT $1, $2, $3, $4, $5, $6 WHERE NOT EXISTS (
         SELECT 1 FROM breakout_copies WHERE platform = 'facebook_ads' AND (source_adset_id = $2 OR copy_adset_id = $2)
           AND created_at > NOW() - make_interval(days => $7))
       RETURNING id`,
      [clientId, e.id, e.name, e.campaignId, e.dailyBudget, JSON.stringify(v), ins.ctx.settings.breakoutReofferDays]
    )
    if (!rows[0]) continue
    h = h ?? (await getHeadroom(clientId, now))
    const card = breakoutBlocks(rows[0].id, v, e.dailyBudget, h, notes)
    if (await postTeamCard(clientId, SLACK_COLORS.win, card.title, card.blocks, card.text)) posted++
  }
  return posted
}

export type BreakoutResult = { ok: true; line: string } | { ok: false; message: string }

/** The click: deep copy, paused, budget set, turned on. Claimed first, so a double click copies once. */
export async function duplicateBreakout(id: string, multiplier: number, by: Actor): Promise<BreakoutResult> {
  if (!(BREAKOUT_MULTIPLIERS as readonly number[]).includes(multiplier)) return { ok: false, message: 'Only 1.5x or 2x.' }
  const { rows } = await db.query<Row>(
    `UPDATE breakout_copies SET status = 'building', multiplier = $2, decided_by = $3 WHERE id = $1 AND status = 'offered' RETURNING *`,
    [id, multiplier, by.label]
  )
  const r = rows[0]
  if (!r) return { ok: false, message: 'Someone already answered this breakout card. Nothing was changed this time.' }
  const name = r.source_name ?? r.source_adset_id
  const fail = async (message: string): Promise<BreakoutResult> => {
    await db.query(`UPDATE breakout_copies SET status = 'failed', error = $2, resolved_at = NOW() WHERE id = $1`, [id, message]).catch(() => undefined)
    return { ok: false, message }
  }
  const m = await metaFor(r.client_id)
  if (!m) return fail('This client has no Meta connection in Kado.')
  const daily = Math.round(Number(r.source_daily) * multiplier * 100) / 100
  let copyId: string | null = null
  try {
    copyId = await deepCopyAdset(m, r.source_adset_id, r.campaign_id)
    await setDailyBudgetCents(m, copyId, daily * 100)
    await setStatus(m, copyId, 'ACTIVE')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return fail(copyId ? `Kado made the copy (${copyId}) but Meta refused the next step: ${msg}. The copy may still be paused; check it in Ads Manager.` : `Meta refused the copy: ${msg}. Nothing was changed.`)
  }
  await db.query(`UPDATE breakout_copies SET status = 'live', copy_adset_id = $2, copy_daily = $3, live_at = NOW() WHERE id = $1`, [id, copyId, daily])
  const heldDays = (await getRuleSettings(r.client_id)).breakoutHeldDays
  await db.query(
    `INSERT INTO rec_followups (client_id, kind, platform, level, object_id, object_name, breakout_id, after_daily, due_on)
     VALUES ($1, 'breakout', 'facebook_ads', 'adset', $2, $3, $4, $5, $6)
     ON CONFLICT (kind, platform, object_id) WHERE status = 'pending' DO NOTHING`,
    [r.client_id, copyId, `${name}_Breakout`, id, daily, addDays(etToday(), heldDays)]
  )
  await postChange({ clientId: r.client_id, action: 'duplicate', level: 'adset', objectId: r.source_adset_id, objectName: name, after: daily, by, note: r.verdict ? ruleLine(r.verdict) : null })
  return { ok: true, line: `:busts_in_silhouette: \`${esc(name)}\` *duplicated at ${multiplier}x* by ${esc(by.label)}: the copy runs at ${money(daily)}/day, the original is unchanged (made in Meta). Kado checks the copy in ${heldDays} days.` }
}

export async function dismissBreakout(id: string, by: Actor): Promise<BreakoutResult> {
  const { rows } = await db.query<Row>(`UPDATE breakout_copies SET status = 'dismissed', decided_by = $2, resolved_at = NOW() WHERE id = $1 AND status IN ('offered', 'original_offered') RETURNING *`, [id, by.label])
  if (!rows[0]) return { ok: false, message: 'This card was already answered. Nothing was changed this time.' }
  if (rows[0].copy_adset_id) await db.query(`UPDATE rec_followups SET status = 'dismissed', resolved_at = NOW() WHERE breakout_id = $1 AND status IN ('pending', 'posted')`, [id]).catch(() => undefined)
  return { ok: true, line: `:heavy_minus_sign: Breakout \`${esc(rows[0].source_name ?? rows[0].source_adset_id)}\` dismissed by ${esc(by.label)}.` }
}

/** The second card: the copy held target, now turn the original down or off. */
export function originalBlocks(r: Pick<Row, 'id' | 'source_name' | 'source_adset_id'>, v: Verdict, originalDaily: number | null, cooldownLabel: string | null): { title: string; text: string; blocks: unknown[] } {
  const key = `bo2:${r.id}`
  const name = r.source_name ?? r.source_adset_id
  const text = `*Breakout copy held* \`${esc(v.entityName)}\`\n${esc(ruleLine(v))}\nTurn the original \`${esc(name)}\` down or off?${cooldownLabel ? `\n${cooldownLabel}.` : ''}`
  const cutTo = originalDaily !== null ? Math.round(originalDaily * 0.8 * 100) / 100 : null
  const buttons: unknown[] = []
  if (!cooldownLabel && cutTo !== null) {
    buttons.push(
      button(`${SOP_PREFIX}:bo:origcut:${r.id}`, `Cut the original 20% (${money(cutTo)}/day)`, {
        confirm: { title: 'Cut the original?', text: `Are you sure? *${esc(name)}* goes from ${money(originalDaily!)} to ${money(cutTo)} a day.`, yes: 'Yes, cut it' },
      })
    )
  }
  buttons.push(
    button(`${SOP_PREFIX}:bo:origoff:${r.id}`, 'Turn the original off', {
      style: 'danger',
      confirm: { title: 'Turn the original off?', text: `Are you sure you want to pause *${esc(name)}*? The copy keeps running.`, yes: 'Yes, turn it off' },
    }),
    button(`${SOP_PREFIX}:bo:keep:${r.id}`, 'Keep both')
  )
  return { title: `Breakout copy held: ${name}`, text, blocks: [section(cardId(key), text), actions(actId(key), buttons)] }
}

/** Daily: copies due for their check. Not held yet: look again tomorrow, for up to a week. */
export async function runBreakoutFollowups(now: Date = new Date()): Promise<number> {
  const today = etToday(now)
  const { rows } = await db.query<{ id: string; client_id: string; object_id: string; breakout_id: string; created_at: Date }>(
    `SELECT id, client_id, object_id, breakout_id, created_at FROM rec_followups WHERE status = 'pending' AND kind = 'breakout' AND due_on <= $1`,
    [today]
  )
  let posted = 0
  const cache = new Map<string, Promise<RuleInputs>>()
  const inputsFor = (clientId: string) => {
    if (!cache.has(clientId)) cache.set(clientId, loadRuleInputs(clientId, now))
    return cache.get(clientId)!
  }
  for (const f of rows) {
    try {
      const { rows: b } = await db.query<Row>(`SELECT * FROM breakout_copies WHERE id = $1`, [f.breakout_id])
      const r = b[0]
      if (!r || r.status !== 'live') {
        await db.query(`UPDATE rec_followups SET status = 'done', outcome = 'closed', resolved_at = NOW() WHERE id = $1`, [f.id])
        continue
      }
      const inputs = await inputsFor(f.client_id)
      const copy = inputs.byId.get(f.object_id)
      const v = copy ? breakoutCopyHeld(copy, inputs.ctx) : null
      if (!v) {
        const ageDays = (now.getTime() - new Date(r.live_at ?? f.created_at).getTime()) / 86400000
        if (ageDays < 7) {
          await db.query(`UPDATE rec_followups SET due_on = $2 WHERE id = $1`, [f.id, addDays(today, 1)])
        } else {
          await db.query(`UPDATE rec_followups SET status = 'done', outcome = 'copy_missed', resolved_at = NOW() WHERE id = $1`, [f.id])
          await db.query(`UPDATE breakout_copies SET status = 'done', resolved_at = NOW() WHERE id = $1`, [r.id])
          const text = `*Breakout copy* \`${esc(`${r.source_name ?? r.source_adset_id}_Breakout`)}\` didn't hold target in its first week. The original is unchanged; the copy's own cards come in the brief as usual.`
          await postTeamCard(f.client_id, SLACK_COLORS.fyi, 'Breakout copy check', [section(cardId(`bo3:${r.id}`), text)], text)
        }
        continue
      }
      const original = inputs.byId.get(r.source_adset_id)
      const cd = (await cooldownLabels(f.client_id, [r.source_adset_id], now)).get(r.source_adset_id) ?? null
      const card = originalBlocks(r, v, original?.dailyBudget ?? (r.source_daily !== null ? Number(r.source_daily) : null), cd)
      await postTeamCard(f.client_id, SLACK_COLORS.followUp, card.title, card.blocks, card.text)
      await db.query(`UPDATE rec_followups SET status = 'done', outcome = 'copy_held', verdict = $2, resolved_at = NOW() WHERE id = $1`, [f.id, JSON.stringify(v)])
      await db.query(`UPDATE breakout_copies SET status = 'original_offered' WHERE id = $1`, [r.id])
      posted++
    } catch (err) {
      console.error(`[breakout] follow-up ${f.id} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return posted
}

/** Second card clicks: cut the original 20%, turn it off, or keep both. */
export async function decideOriginal(id: string, verb: 'origcut' | 'origoff' | 'keep', by: Actor): Promise<BreakoutResult> {
  const { rows } = await db.query<Row>(`UPDATE breakout_copies SET status = 'done', decided_by = $2, resolved_at = NOW() WHERE id = $1 AND status = 'original_offered' RETURNING *`, [id, by.label])
  const r = rows[0]
  if (!r) return { ok: false, message: 'This card was already answered. Nothing was changed this time.' }
  const name = r.source_name ?? r.source_adset_id
  const reopen = async (message: string): Promise<BreakoutResult> => {
    await db.query(`UPDATE breakout_copies SET status = 'original_offered', resolved_at = NULL WHERE id = $1`, [id]).catch(() => undefined)
    return { ok: false, message }
  }
  if (verb === 'keep') return { ok: true, line: `:pushpin: Breakout: \`${esc(name)}\` and its copy *both kept* by ${esc(by.label)}.` }
  const m = await metaFor(r.client_id)
  if (!m) return reopen('This client has no Meta connection in Kado.')
  try {
    if (verb === 'origoff') {
      await setStatus(m, r.source_adset_id, 'PAUSED')
      await postChange({ clientId: r.client_id, action: 'pause', level: 'adset', objectId: r.source_adset_id, objectName: name, by, note: 'Its breakout copy held target for 3 days.' })
      return { ok: true, line: `:no_entry: Breakout: original \`${esc(name)}\` *turned off* by ${esc(by.label)} (the copy keeps running; changed in Meta).` }
    }
    const live = await getDailyBudgetBase(r.client_id, m.config, r.source_adset_id)
    if (live.daily === null) return reopen(`${name} has no daily budget of its own any more.`)
    const after = Math.round(live.daily * 0.8 * 100) / 100
    const guard = await guardBudgetChange(r.client_id, r.source_adset_id, live.daily, after)
    if (!guard.ok) return reopen(guard.message)
    const step = await executeBudgetStep('facebook_ads', m.config, r.source_adset_id, 'decrease', 0.2)
    await recordBudgetChange({ clientId: r.client_id, platform: 'facebook_ads', objectId: r.source_adset_id, objectName: name, level: 'adset', beforeDaily: step.beforeCents / 100, afterDaily: step.afterCents / 100, by, note: 'Its breakout copy held target for 3 days.' })
    return { ok: true, line: `:chart_with_downwards_trend: Breakout: original \`${esc(name)}\` *cut 20%* by ${esc(by.label)} (${money(step.beforeCents / 100)} to ${money(step.afterCents / 100)}/day, changed in Meta).` }
  } catch (err) {
    return reopen(`Meta refused it: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Every client the rulebook judged this morning (daily, ET). */
export async function runBreakouts(now: Date = new Date()): Promise<number> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT e.client_id FROM rule_evaluations e JOIN clients c ON c.id = e.client_id
     WHERE e.as_of = $1 AND e.status = 'ok' AND NOT COALESCE(c.is_demo, false)`,
    [etToday(now)]
  )
  let n = await runBreakoutFollowups(now).catch((err) => {
    console.error('[breakout] follow-ups failed', err)
    return 0
  })
  for (const r of rows) {
    try {
      n += await detectBreakouts(r.client_id, now)
    } catch (err) {
      console.error(`[breakout] ${r.client_id} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return n
}
