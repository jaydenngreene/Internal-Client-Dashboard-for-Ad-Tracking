import { db } from '../../db'
import { AgentKey } from './roster'

// Cloud jobs (2026-12-26, Jayden): heavy work (images, coded HTML, previews,
// a full review pass) runs as a Claude Code routine on Jayden's Claude
// subscription, not in Kado. Kado only fires the routine with a small JSON
// payload; the routine follows gcg-agents jobs/ava-build.md or
// jobs/marcus-review.md and reports back in the Slack thread through
// POST /api/v1/agents/team/say and /team/upload.
//
// Fire API (research preview): POST
// https://api.anthropic.com/v1/claude_code/routines/<trig_id>/fire with the
// routine's own bearer token. Body {"text": "..."} (65,536 characters max),
// answer {"type":"routine_fire","claude_code_session_id","claude_code_session_url"}.
// No idempotency key, so Kado never retries a fire on its own.
//
// Env (Railway, never in code or chat):
//   AI_TEAM_ROUTINE_AVA_ID, AI_TEAM_ROUTINE_AVA_TOKEN         ava_build routine
//   AI_TEAM_ROUTINE_MARCUS_ID, AI_TEAM_ROUTINE_MARCUS_TOKEN   marcus_review routine
//   AI_TEAM_ROUTINE_DAILY_MAX  fires per ET day for the whole team (default 15)
//
// Every fire is a row in ai_team_tasks (migration 182): title "Cloud job: ...",
// status in_progress, details = the payload. That row is also the daily count.

export const CLOUD_JOBS = { ava_build: 'ava', marcus_review: 'marcus' } as const
export type CloudJob = keyof typeof CLOUD_JOBS

export const JOB_FOR_AGENT: Record<AgentKey, CloudJob> = { ava: 'ava_build', marcus: 'marcus_review' }

const FIRE_URL = 'https://api.anthropic.com/v1/claude_code/routines'
const ROUTINE_BETA = 'experimental-cc-routine-2026-04-01'
const TITLE_PREFIX = 'Cloud job:'
export const MAX_REQUEST_CHARS = 8000
const ROUTINE_ID_RE = /^trig_[A-Za-z0-9]+$/

export const NOT_SET_UP =
  "Cloud jobs aren't set up yet (the routine id and token for this job aren't in Railway). I can still do the copy and the plan here in Slack. Jayden can turn cloud jobs on with AI_TEAM_ROUTINE_* in Railway (docs/ai-team/README.md)."

export interface RoutineConfig {
  id: string
  token: string
}

export function routineConfig(job: CloudJob, env: NodeJS.ProcessEnv = process.env): RoutineConfig | null {
  const key = CLOUD_JOBS[job].toUpperCase()
  const id = env[`AI_TEAM_ROUTINE_${key}_ID`]?.trim()
  const token = env[`AI_TEAM_ROUTINE_${key}_TOKEN`]?.trim()
  if (!id || !token || !ROUTINE_ID_RE.test(id)) return null
  return { id, token }
}

export function dailyMax(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.AI_TEAM_ROUTINE_DAILY_MAX)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 15
}

export interface JobPayload {
  job: CloudJob
  task_id: number | null
  client_id: string
  client_name: string
  /** Folder name in gcg-clients and gcg-agents clients/, or null if Kado couldn't tell. */
  client_slug: string | null
  request: string
  slack: { channel: string; thread_ts: string }
  requested_by: string
  dry_run: boolean
  /** ET time the job was started, for the run's own report. */
  started_at_et: string
}

export function nowEt(d = new Date()): string {
  return d.toLocaleString('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET'
}

/** Pure: the compact payload the routine reads. */
export function buildPayload(input: Omit<JobPayload, 'started_at_et' | 'request'> & { request: string; now?: Date }): JobPayload {
  const { now, ...rest } = input
  return {
    job: rest.job,
    task_id: rest.task_id,
    client_id: rest.client_id,
    client_name: rest.client_name,
    client_slug: rest.client_slug,
    request: rest.request.trim().slice(0, MAX_REQUEST_CHARS),
    slack: { channel: rest.slack.channel, thread_ts: rest.slack.thread_ts },
    requested_by: rest.requested_by,
    dry_run: rest.dry_run,
    started_at_et: nowEt(now),
  }
}

/** Pure: the fire text. The routine prompt reads the JSON inside the routine-fire-payload block. */
export function fireText(p: JobPayload): string {
  return JSON.stringify(p)
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

export interface FireResult {
  ok: boolean
  status: number
  sessionUrl: string | null
  error: string | null
}

export async function fireRoutine(cfg: RoutineConfig, text: string, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<FireResult> {
  const res = await fetchImpl(`${FIRE_URL}/${cfg.id}/fire`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': ROUTINE_BETA,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ text }),
  })
  const body = (await res.json().catch(() => ({}))) as { claude_code_session_url?: string; error?: { message?: string } }
  if (!res.ok) {
    const why =
      res.status === 429
        ? 'the routine hit its hourly limit, try again in an hour'
        : res.status === 401
          ? 'the routine token was refused (it may have been regenerated)'
          : res.status === 404
            ? 'no routine with that id'
            : body.error?.message?.slice(0, 200) ?? `HTTP ${res.status}`
    return { ok: false, status: res.status, sessionUrl: null, error: why }
  }
  return { ok: true, status: res.status, sessionUrl: typeof body.claude_code_session_url === 'string' ? body.claude_code_session_url : null, error: null }
}

/** Cloud jobs started today (ET), not counting ones that never fired. */
export async function firesToday(): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT COUNT(*) AS n FROM ai_team_tasks
     WHERE title LIKE $1 AND status <> 'cancelled'
       AND (created_at AT TIME ZONE 'America/New_York')::date = (NOW() AT TIME ZONE 'America/New_York')::date`,
    [`${TITLE_PREFIX}%`]
  )
  return Number(rows[0]?.n ?? 0)
}

export interface StartInput {
  agent: AgentKey
  clientId: string
  clientName: string
  clientSlug: string | null
  request: string
  channel: string
  threadTs: string
  requestedBy: string
  dryRun: boolean
}

export interface StartResult {
  started: boolean
  message: string
  task_id?: number
  session_url?: string | null
  job?: CloudJob
}

export async function startCloudJob(input: StartInput, opts: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike; now?: Date } = {}): Promise<StartResult> {
  const env = opts.env ?? process.env
  const job = JOB_FOR_AGENT[input.agent]
  const cfg = routineConfig(job, env)
  if (!cfg) return { started: false, message: NOT_SET_UP }
  if (!input.threadTs || !/^\d+\.\d+$/.test(input.threadTs)) {
    return { started: false, message: 'A cloud job has to start from a Slack thread or DM, so it knows where to report. Start it from Slack.' }
  }
  if (!input.request.trim()) return { started: false, message: 'Say what the job is: the request and the approved brief.' }

  const max = dailyMax(env)
  const used = await firesToday()
  if (used >= max) {
    return {
      started: false,
      message: `The team has used all ${max} cloud jobs for today (ET). I won't start another one until tomorrow. Jayden can raise AI_TEAM_ROUTINE_DAILY_MAX in Railway, but every run also uses his Claude plan.`,
    }
  }

  const draft = buildPayload({
    job,
    task_id: null,
    client_id: input.clientId,
    client_name: input.clientName,
    client_slug: input.clientSlug,
    request: input.request,
    slack: { channel: input.channel, thread_ts: input.threadTs },
    requested_by: input.requestedBy,
    dry_run: input.dryRun,
    now: opts.now,
  })
  const title = `${TITLE_PREFIX} ${job} for ${input.clientName}${input.dryRun ? ' (dry run)' : ''}`.slice(0, 300)
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO ai_team_tasks (assignee, assigned_by, client_id, title, details, status, channel, thread_ts)
     VALUES ($1, $2, $3, $4, $5, 'in_progress', $6, $7) RETURNING id`,
    [CLOUD_JOBS[job], input.requestedBy.slice(0, 100), input.clientId, title, JSON.stringify(draft), input.channel, input.threadTs]
  )
  const taskId = rows[0].id
  const payload = { ...draft, task_id: taskId }

  let fired: FireResult
  try {
    fired = await fireRoutine(cfg, fireText(payload), opts.fetchImpl)
  } catch (e) {
    fired = { ok: false, status: 0, sessionUrl: null, error: e instanceof Error ? e.message.slice(0, 200) : 'network error' }
  }
  if (!fired.ok) {
    await db.query(`UPDATE ai_team_tasks SET status = 'cancelled', result = $2, updated_at = NOW() WHERE id = $1`, [taskId, `Fire failed: ${fired.error}`])
    return { started: false, job, task_id: taskId, message: `I couldn't start the cloud job: ${fired.error}. Nothing ran.` }
  }
  await db.query(`UPDATE ai_team_tasks SET details = $2, result = $3, updated_at = NOW() WHERE id = $1`, [
    taskId,
    JSON.stringify(payload),
    `Started ${nowEt(opts.now)}${fired.sessionUrl ? `: ${fired.sessionUrl}` : ''}`,
  ])
  return {
    started: true,
    job,
    task_id: taskId,
    session_url: fired.sessionUrl,
    message: `Cloud job started (task ${taskId}, ${used + 1} of ${max} today). It will post progress and previews in this thread.${input.dryRun ? ' Dry run: it posts nothing and writes only to a scratch branch.' : ''}`,
  }
}
