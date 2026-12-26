import { db } from '../../db'
import { AgentKey } from './roster'

// Notes, tasks and the reply log for the AI team (migration 182).

/** First time this agent sees this message? (false = already answered or being answered) */
export async function claimMessage(agent: AgentKey, channel: string, ts: string): Promise<boolean> {
  const r = await db.query(`INSERT INTO ai_team_seen (agent, channel, ts) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [agent, channel, ts])
  return (r.rowCount ?? 0) > 0
}

/** Claims made in [from, to) that never got a turn logged: a reply cut off by a restart. */
export async function orphanedClaims(from: Date, to: Date): Promise<Array<{ agent: string; channel: string; ts: string }>> {
  const { rows } = await db.query<{ agent: string; channel: string; ts: string }>(
    `SELECT s.agent, s.channel, s.ts FROM ai_team_seen s
     WHERE s.created_at >= $1 AND s.created_at < $2
       AND NOT EXISTS (SELECT 1 FROM ai_team_turns t WHERE t.agent = s.agent AND t.channel = s.channel AND t.trigger_ts = s.ts)
     ORDER BY s.created_at`,
    [from, to]
  )
  return rows
}

/** Frees a claim so the message can be handled again. True only for the one caller that freed it. */
export async function releaseClaim(agent: AgentKey, channel: string, ts: string): Promise<boolean> {
  const r = await db.query(`DELETE FROM ai_team_seen WHERE agent = $1 AND channel = $2 AND ts = $3`, [agent, channel, ts])
  return (r.rowCount ?? 0) > 0
}

export interface Note {
  id: number
  agent: string | null
  client_id: string | null
  client_name: string | null
  note: string
  source: string | null
  created_at: string
}

export async function listNotes(agent: AgentKey, clientId?: string | null): Promise<Note[]> {
  const { rows } = await db.query<Note>(
    `SELECT n.id, n.agent, n.client_id, c.name AS client_name, n.note, n.source,
            to_char(n.created_at AT TIME ZONE 'America/New_York', 'Mon DD, YYYY') AS created_at
     FROM ai_team_notes n LEFT JOIN clients c ON c.id = n.client_id
     WHERE n.active AND (n.agent IS NULL OR n.agent = $1)
       AND ($2::uuid IS NULL OR n.client_id IS NULL OR n.client_id = $2::uuid)
     ORDER BY n.client_id NULLS FIRST, n.created_at`,
    [agent, clientId ?? null]
  )
  return rows
}

export async function saveNote(input: { agent: AgentKey | null; clientId: string | null; note: string; source: string | null }): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO ai_team_notes (agent, client_id, note, source) VALUES ($1, $2, $3, $4) RETURNING id`,
    [input.agent, input.clientId, input.note, input.source]
  )
  return rows[0].id
}

export async function retireNote(id: number): Promise<boolean> {
  const r = await db.query(`UPDATE ai_team_notes SET active = FALSE, retired_at = NOW() WHERE id = $1 AND active`, [id])
  return (r.rowCount ?? 0) > 0
}

export const TASK_STATUSES = ['open', 'in_progress', 'blocked', 'done', 'cancelled'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

export interface Task {
  id: number
  assignee: string
  assigned_by: string
  client_id: string | null
  client_name: string | null
  title: string
  details: string | null
  status: TaskStatus
  due_date: string | null
  channel: string | null
  thread_ts: string | null
  result: string | null
  updated_at: string
}

export async function listTasks(filter: { assignee?: AgentKey | null; openOnly?: boolean }): Promise<Task[]> {
  const { rows } = await db.query<Task>(
    `SELECT t.id, t.assignee, t.assigned_by, t.client_id, c.name AS client_name, t.title, t.details, t.status,
            to_char(t.due_date, 'YYYY-MM-DD') AS due_date, t.channel, t.thread_ts, t.result,
            to_char(t.updated_at AT TIME ZONE 'America/New_York', 'Mon DD, HH12:MI AM') AS updated_at
     FROM ai_team_tasks t LEFT JOIN clients c ON c.id = t.client_id
     WHERE ($1::text IS NULL OR t.assignee = $1)
       AND (NOT $2 OR t.status IN ('open', 'in_progress', 'blocked'))
     ORDER BY t.due_date NULLS LAST, t.created_at
     LIMIT 50`,
    [filter.assignee ?? null, filter.openOnly ?? true]
  )
  return rows
}

export async function createTask(input: {
  assignee: AgentKey
  assignedBy: string
  clientId: string | null
  title: string
  details: string | null
  dueDate: string | null
  channel: string | null
  threadTs: string | null
}): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO ai_team_tasks (assignee, assigned_by, client_id, title, details, due_date, channel, thread_ts)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [input.assignee, input.assignedBy, input.clientId, input.title, input.details, input.dueDate, input.channel, input.threadTs]
  )
  return rows[0].id
}

export async function updateTask(id: number, patch: { status?: TaskStatus; result?: string | null }): Promise<boolean> {
  const r = await db.query(
    `UPDATE ai_team_tasks SET status = COALESCE($2, status), result = COALESCE($3, result), updated_at = NOW() WHERE id = $1`,
    [id, patch.status ?? null, patch.result ?? null]
  )
  return (r.rowCount ?? 0) > 0
}

export interface TurnLog {
  agent: AgentKey
  channel: string
  threadTs: string | null
  triggerTs: string | null
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
  toolCalls: string[]
  error: string | null
}

export async function logTurn(t: TurnLog): Promise<void> {
  await db.query(
    `INSERT INTO ai_team_turns (agent, channel, thread_ts, trigger_ts, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, tool_calls, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [t.agent, t.channel, t.threadTs, t.triggerTs, t.model, t.inputTokens, t.outputTokens, t.cacheReadTokens, t.cacheWriteTokens, t.costUsd, JSON.stringify(t.toolCalls), t.error]
  )
}

/** What the whole team has spent today (ET), in dollars. */
export async function spentTodayUsd(): Promise<number> {
  const { rows } = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM ai_team_turns
     WHERE (created_at AT TIME ZONE 'America/New_York')::date = (NOW() AT TIME ZONE 'America/New_York')::date`
  )
  return Number(rows[0]?.total ?? 0)
}

/** Has this agent already answered in this channel (a DM a listed person opened with it)? */
export async function agentHasTalkedIn(agent: AgentKey, channel: string): Promise<boolean> {
  const { rows } = await db.query(`SELECT 1 FROM ai_team_turns WHERE agent = $1 AND channel = $2 AND error IS NULL LIMIT 1`, [agent, channel])
  return rows.length > 0
}
