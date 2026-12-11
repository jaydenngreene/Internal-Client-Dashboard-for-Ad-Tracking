import { db } from '../db'

// To-dos in the morning brief (2026-12-09). Each one shows as a line with two
// checkboxes, Done and Dismiss. Ticking one resolves it for everyone (the
// message is updated) and it stops carrying over. Unresolved ones are shown
// again in the next day's brief, above that day's new ones.
//
// Priority (2026-12-10): the agent ranks each day's to-dos (high, medium,
// low, plus its order). Carried-over ones come first, highest priority and
// oldest first, with the date they're from and a red dot (was high priority)
// or yellow dot (medium or low). Today's follow in the agent's order.

export const PRIORITIES = ['high', 'medium', 'low'] as const
export type TodoPriority = (typeof PRIORITIES)[number]

export interface StoredTodo {
  id: string
  who: string
  text: string
  first_brief_date: string // YYYY-MM-DD
  priority: TodoPriority
}

export interface NewTodo {
  who: string
  text: string
  priority?: TodoPriority
}

// Slack allows 50 blocks per message; the rest of the brief uses under 20.
export const MAX_SHOWN = 25

const COLS = `id, who, text, to_char(first_brief_date, 'YYYY-MM-DD') AS first_brief_date, priority`
const ORDER = `CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, first_brief_date, rank, created_at`

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()

/** Adds the agent's new to-dos, skipping any that match one already open. */
export async function addTodos(clientId: string, day: string, todos: NewTodo[]): Promise<void> {
  if (!todos.length) return
  const open = await listOpenTodos(clientId, 100)
  const seen = new Set(open.map((t) => norm(t.text)))
  for (const [rank, t] of todos.entries()) {
    const key = norm(t.text)
    if (seen.has(key)) continue
    seen.add(key)
    await db.query(
      `INSERT INTO brief_todos (client_id, who, text, first_brief_date, priority, rank) VALUES ($1, $2, $3, $4, $5, $6)`,
      [clientId, t.who.trim(), t.text.trim(), day, t.priority ?? 'medium', rank]
    )
  }
}

/** One to-do, always added (no de-duplication), returned so a message can show its checkbox. */
export async function addTodo(clientId: string, day: string, t: NewTodo): Promise<StoredTodo> {
  const { rows } = await db.query<StoredTodo>(
    `INSERT INTO brief_todos (client_id, who, text, first_brief_date, priority, rank) VALUES ($1, $2, $3, $4, $5, 0) RETURNING ${COLS}`,
    [clientId, t.who.trim(), t.text.trim(), day, t.priority ?? 'high']
  )
  return rows[0]
}

/** Open to-dos. With `day` (the brief's date), ones from before it come first. */
export async function listOpenTodos(clientId: string, limit = MAX_SHOWN, day: string | null = null): Promise<StoredTodo[]> {
  const { rows } = await db.query<StoredTodo>(
    `SELECT ${COLS} FROM brief_todos WHERE client_id = $1 AND status = 'open'
     ORDER BY ($3::date IS NOT NULL AND first_brief_date >= $3::date), ${ORDER}
     LIMIT $2`,
    [clientId, limit, day]
  )
  return rows
}

export async function countOpenTodos(clientId: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>(`SELECT COUNT(*) n FROM brief_todos WHERE client_id = $1 AND status = 'open'`, [clientId])
  return Number(rows[0]?.n ?? 0)
}

export type TodoStatus = 'open' | 'done' | 'dismissed'

/**
 * Sets a to-do's status. Returns it plus today's brief day in the client's
 * timezone (yesterday's date, which is what the brief reports on) so an Undo
 * redraws it the way the brief showed it. Null when the id doesn't exist.
 */
export async function setTodoStatus(
  id: string,
  status: TodoStatus,
  slackUserId: string | null
): Promise<(StoredTodo & { latest_brief_date: string }) | null> {
  const { rows } = await db.query<StoredTodo & { latest_brief_date: string }>(
    `UPDATE brief_todos t
       SET status = $2,
           resolved_by = CASE WHEN $2 = 'open' THEN NULL ELSE $3 END,
           resolved_at = CASE WHEN $2 = 'open' THEN NULL ELSE NOW() END
     WHERE id = $1
     RETURNING t.id, t.who, t.text, to_char(t.first_brief_date, 'YYYY-MM-DD') AS first_brief_date, t.priority,
       (SELECT to_char((NOW() AT TIME ZONE COALESCE(c.timezone, 'America/New_York'))::date - 1, 'YYYY-MM-DD')
          FROM clients c WHERE c.id = t.client_id) AS latest_brief_date`,
    [id, status, slackUserId]
  )
  return rows[0] ?? null
}

// ---------- Slack blocks ----------

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function shortDate(iso: string): string {
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(
    new Date(`${iso}T00:00:00Z`)
  )
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isTodoId = (s: string) => UUID_RE.test(s)

export const isCarried = (t: { first_brief_date?: string }, day: string) => !!t.first_brief_date && t.first_brief_date < day

function mark(t: { priority?: TodoPriority; first_brief_date?: string }, day: string): string {
  if (isCarried(t, day)) return t.priority === 'high' ? ':red_circle: ' : ':large_yellow_circle: '
  return t.priority === 'high' ? ':small_red_triangle: ' : ''
}

function line(t: { who: string; text: string; first_brief_date?: string; priority?: TodoPriority }, day: string): string {
  const from = t.first_brief_date && isCarried(t, day) ? `   _from ${shortDate(t.first_brief_date)}_` : ''
  return `${mark(t, day)}*${esc(t.who)}* · ${esc(t.text)}${from}`
}

/** An open to-do: its line plus Done / Dismiss checkboxes. */
export function openTodoBlock(t: StoredTodo, day: string): unknown {
  return {
    type: 'section',
    block_id: `todo:${t.id}`,
    text: { type: 'mrkdwn', text: line(t, day) },
    accessory: {
      type: 'checkboxes',
      action_id: `todo:${t.id}`,
      options: [
        { text: { type: 'mrkdwn', text: '*Done*' }, value: `done:${t.id}` },
        { text: { type: 'mrkdwn', text: 'Dismiss' }, value: `dismiss:${t.id}` },
      ],
    },
  }
}

/** A to-do someone resolved: struck through, who did it, and an Undo button. */
export function resolvedTodoBlock(t: StoredTodo, status: 'done' | 'dismissed', slackUserId: string): unknown {
  const mark = status === 'done' ? `:white_check_mark: Done by <@${slackUserId}>` : `:heavy_minus_sign: Dismissed by <@${slackUserId}>`
  return {
    type: 'section',
    block_id: `todo:${t.id}`,
    text: { type: 'mrkdwn', text: `~*${esc(t.who)}* · ${esc(t.text)}~\n${mark}` },
    accessory: { type: 'button', action_id: `undo:${t.id}`, text: { type: 'plain_text', text: 'Undo' }, value: `undo:${t.id}` },
  }
}

/** Preview line for a to-do that isn't saved yet (dry runs). */
export function previewTodoBlock(t: NewTodo): unknown {
  return { type: 'section', text: { type: 'mrkdwn', text: `:white_square: ${line(t, '')}` } }
}
