import { db } from '../db'

// To-dos in the morning brief (2026-12-09). Each one shows as a line with two
// checkboxes, Done and Dismiss. Ticking one resolves it for everyone (the
// message is updated) and it stops carrying over. Unresolved ones are shown
// again in the next day's brief, oldest first, above that day's new ones.

export interface StoredTodo {
  id: string
  who: string
  text: string
  first_brief_date: string // YYYY-MM-DD
}

export const MAX_SHOWN = 10

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()

/** Adds the agent's new to-dos, skipping any that match one already open. */
export async function addTodos(clientId: string, day: string, todos: { who: string; text: string }[]): Promise<void> {
  if (!todos.length) return
  const open = await listOpenTodos(clientId, 100)
  const seen = new Set(open.map((t) => norm(t.text)))
  for (const t of todos) {
    const key = norm(t.text)
    if (seen.has(key)) continue
    seen.add(key)
    await db.query(`INSERT INTO brief_todos (client_id, who, text, first_brief_date) VALUES ($1, $2, $3, $4)`, [
      clientId,
      t.who.trim(),
      t.text.trim(),
      day,
    ])
  }
}

export async function listOpenTodos(clientId: string, limit = MAX_SHOWN): Promise<StoredTodo[]> {
  const { rows } = await db.query<StoredTodo>(
    `SELECT id, who, text, to_char(first_brief_date, 'YYYY-MM-DD') AS first_brief_date
     FROM brief_todos WHERE client_id = $1 AND status = 'open'
     ORDER BY first_brief_date, created_at LIMIT $2`,
    [clientId, limit]
  )
  return rows
}

export async function countOpenTodos(clientId: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>(`SELECT COUNT(*) n FROM brief_todos WHERE client_id = $1 AND status = 'open'`, [clientId])
  return Number(rows[0]?.n ?? 0)
}

export type TodoStatus = 'open' | 'done' | 'dismissed'

/** Sets a to-do's status. Returns it, or null when the id doesn't exist. */
export async function setTodoStatus(id: string, status: TodoStatus, slackUserId: string | null): Promise<StoredTodo | null> {
  const { rows } = await db.query<StoredTodo>(
    `UPDATE brief_todos
       SET status = $2,
           resolved_by = CASE WHEN $2 = 'open' THEN NULL ELSE $3 END,
           resolved_at = CASE WHEN $2 = 'open' THEN NULL ELSE NOW() END
     WHERE id = $1
     RETURNING id, who, text, to_char(first_brief_date, 'YYYY-MM-DD') AS first_brief_date`,
    [id, status, slackUserId]
  )
  return rows[0] ?? null
}

// ---------- Slack blocks ----------

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function shortDate(iso: string): string {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`))
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isTodoId = (s: string) => UUID_RE.test(s)

function line(t: { who: string; text: string; first_brief_date?: string }, day: string): string {
  const since = t.first_brief_date && t.first_brief_date < day ? `   _since ${shortDate(t.first_brief_date)}_` : ''
  return `*${esc(t.who)}* · ${esc(t.text)}${since}`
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
export function previewTodoBlock(t: { who: string; text: string }): unknown {
  return { type: 'section', text: { type: 'mrkdwn', text: `:white_square: ${line(t, '')}` } }
}
