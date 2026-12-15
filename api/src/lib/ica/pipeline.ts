import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import Anthropic from '@anthropic-ai/sdk'
import { db } from '../../db'
import { getSlackConfig } from '../slackUpdates'
import { slackSend, SLACK_COLORS, postColored } from '../slackPost'
import { brandSlug, findChannelId, slackCall, uploadFile } from '../slackChannels'
import { setManualItem } from '../clientSetup'
import { createClientDraft } from '../clientDrafts'
import { ICA_QUESTIONS, ICA_SECTIONS } from './questions'
import { renderIcaPdf } from './pdf'

// ICA Intelligence System, automated (2026-12-11).
//   1. A client fills in the ICA questionnaire web form (dashboard /ica/<token>).
//   2. Claude reads it and writes up to 10 clarification questions. They wait
//      until 10 AM ET the next day (Jayden, 2026-12-11), then wait for a team
//      click in the gcg- channel (lib/clientDrafts, 2026-12-14) before they
//      go to the client's client- Slack channel with an "Answer these questions" button
//      (a Slack form opens; anyone in the channel can answer). The team sees
//      them in the gcg- channel straight away.
//   3. Claude writes Parts 1-4 one by one (with web search). No human gates:
//      the "Head Boss" reviewer checks each part against the spec and sends
//      fixes once if anything is missing.
//   4. The finished ICA (PDF + Markdown) goes to the internal gcg- channel.
// Every step is saved, so a restart resumes where it stopped (resumeStuckIcaRuns).

const MODEL = 'claude-opus-5-5'
const PARTS = [
  { n: 1, title: 'Part 1: ICA & Content Strategy' },
  { n: 2, title: 'Part 2: Mosaic Deep Research Layer' },
  { n: 3, title: "Part 3: 12 R's Motivation Framework" },
  { n: 4, title: 'Part 4: Campaign Execution Blueprint' },
] as const
export const ICA_ACTION = 'ica:answer'
export const ICA_VIEW = 'ica_answers'
const MAX_ATTEMPTS = 3

let anthropic: Anthropic | null = null
function claude(): Anthropic {
  if (!anthropic) anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 30 * 60 * 1000 })
  return anthropic
}

/** Files next to the source (they aren't compiled into dist/). */
function asset(...p: string[]): string {
  for (const base of [path.resolve(__dirname), path.resolve(__dirname, '../../../src/lib/ica')]) {
    const f = path.join(base, ...p)
    if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8')
  }
  throw new Error(`ICA asset missing: ${p.join('/')}`)
}
export function mosaicType(code: string): string | null {
  const c = code.toUpperCase().replace(/[^A-Z0-9]/g, '')
  try {
    return asset('mosaic', 'types', `${c}.md`)
  } catch {
    return null
  }
}

function systemPrompt(): Anthropic.Beta.BetaTextBlockParam[] {
  return [
    { type: 'text', text: asset('instructions.md') },
    {
      type: 'text',
      text: `# EXPERIAN MOSAIC USA — SEGMENT INDEX (from the handbook)\n\n${asset('mosaic', 'index.md')}`,
      cache_control: { type: 'ephemeral' },
    },
  ]
}

type Run = {
  id: string
  client_id: string
  client_name: string
  token: string
  status: string
  respondent: string | null
  answered_by: string | null
  answers: Record<string, string> | null
  intake: { understood: string[]; questions: string[] } | null
  clarifications: { question: string; answer: string }[] | null
  messages: Anthropic.Beta.BetaMessageParam[] | null
  parts: Record<string, string>
  reviews: unknown[]
  attempts: number
}

async function loadRun(id: string): Promise<Run | null> {
  const { rows } = await db.query<Run>(
    `SELECT r.*, c.name AS client_name FROM ica_runs r JOIN clients c ON c.id = r.client_id WHERE r.id = $1`,
    [id]
  )
  return rows[0] ?? null
}

async function save(id: string, fields: Record<string, unknown>) {
  const keys = Object.keys(fields)
  const sets = keys.map((k, i) => `${k} = $${i + 2}${['answers', 'intake', 'clarifications', 'messages', 'parts', 'reviews'].includes(k) ? '::jsonb' : ''}`)
  const vals = keys.map((k) => (fields[k] !== null && typeof fields[k] === 'object' && !Buffer.isBuffer(fields[k]) ? JSON.stringify(fields[k]) : fields[k]))
  await db.query(`UPDATE ica_runs SET ${[...sets, 'updated_at = NOW()'].join(', ')} WHERE id = $1`, [id, ...vals])
}

export function formUrl(token: string): string {
  return `${process.env.DASHBOARD_URL ?? 'http://localhost:3000'}/ica/${token}`
}

// ---------- 1. Form ----------

export async function createIcaRun(clientId: string, createdBy: string | null): Promise<{ id: string; token: string; url: string }> {
  const token = crypto.randomBytes(18).toString('base64url')
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO ica_runs (client_id, token, created_by) VALUES ($1, $2, $3) RETURNING id`,
    [clientId, token, createdBy]
  )
  return { id: rows[0].id, token, url: formUrl(token) }
}

/**
 * The client's open ICA form, made if they have none (or only failed ones).
 * Called when a client is added, so the questionnaire is ready before anything
 * else, and again by the Slack join welcome. url is null once it's been filled out.
 */
export async function ensureIcaRun(clientId: string): Promise<{ url: string | null; created: boolean }> {
  const { rows } = await db.query<{ token: string; status: string }>(
    `SELECT token, status FROM ica_runs WHERE client_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [clientId]
  )
  if (rows[0]?.status === 'awaiting_form') return { url: formUrl(rows[0].token), created: false }
  if (rows[0] && rows[0].status !== 'failed') return { url: null, created: false }
  return { url: (await createIcaRun(clientId, null)).url, created: true }
}

export async function publicForm(token: string) {
  const { rows } = await db.query<{ status: string; client_name: string; answers: Record<string, string> | null }>(
    `SELECT r.status, c.name AS client_name, r.answers FROM ica_runs r JOIN clients c ON c.id = r.client_id WHERE r.token = $1`,
    [token]
  )
  if (!rows[0]) return null
  return { clientName: rows[0].client_name, submitted: rows[0].status !== 'awaiting_form', sections: ICA_SECTIONS }
}

export async function submitForm(token: string, respondent: string, answers: Record<string, string>): Promise<'ok' | 'not_found' | 'already' | 'empty'> {
  const clean: Record<string, string> = {}
  for (const q of ICA_QUESTIONS) {
    const v = typeof answers[q.id] === 'string' ? answers[q.id].trim().slice(0, 8000) : ''
    if (v) clean[q.id] = v
  }
  if (Object.keys(clean).length < 5) return 'empty'
  const { rows } = await db.query<{ id: string; client_id: string }>(
    `UPDATE ica_runs SET answers = $2::jsonb, respondent = $3, status = 'intake', submitted_at = NOW(), updated_at = NOW()
     WHERE token = $1 AND status = 'awaiting_form' RETURNING id, client_id`,
    [token, JSON.stringify(clean), respondent.slice(0, 200)]
  )
  if (!rows[0]) {
    const exists = await db.query(`SELECT 1 FROM ica_runs WHERE token = $1`, [token])
    return exists.rowCount ? 'already' : 'not_found'
  }
  runInBackground(rows[0].id, runIntake)
  // The setup checklist's ICA item ticks itself, in Kado and both Slack lists.
  if (rows[0].client_id) {
    const clientId = rows[0].client_id
    setImmediate(async () => {
      try {
        const { setManualItem } = await import('../clientSetup')
        await setManualItem(clientId, 'ica_questionnaire', 'done', `ICA form (${respondent.slice(0, 80) || 'client'})`)
        const { onSetupChanged } = await import('../setupSlack/run')
        await onSetupChanged(clientId)
      } catch (err) {
        console.warn('[ica] setup checklist tick failed', err)
      }
    })
  }
  return 'ok'
}

function questionnaireText(run: Run): string {
  const lines = [`# CLIENT QUESTIONNAIRE: ${run.client_name}`, run.respondent ? `Completed by: ${run.respondent}` : '']
  for (const s of ICA_SECTIONS) {
    lines.push(`\n## ${s.title}`)
    for (const q of s.questions) lines.push(`\n**${q.id.toUpperCase()}. ${q.label}**\n${run.answers?.[q.id] ?? '[no answer]'}`)
  }
  return lines.join('\n')
}

// ---------- 2. Intake + clarification questions ----------

function firstJson<T>(text: string): T | null {
  const m = text.match(/```json\s*([\s\S]*?)```/) ?? text.match(/(\{[\s\S]*\})/)
  if (!m) return null
  try {
    return JSON.parse(m[1]) as T
  } catch {
    return null
  }
}

async function runIntake(id: string) {
  const run = await loadRun(id)
  if (!run || run.status !== 'intake') return
  const res = await claude().beta.messages
    .stream({
      model: MODEL,
      max_tokens: 16000,
      system: systemPrompt(),
      output_config: { effort: 'high' },
      messages: [
        {
          role: 'user',
          content: `${questionnaireText(run)}\n\n---\nRun PRE-STEP 0 (Questionnaire Intake) now. Reply with ONLY a JSON object in a \`\`\`json block: {"understood": [5-8 short bullets], "questions": [up to 10 clarification questions]}. The questions go straight to the client in Slack: write them in plain, friendly language addressed to the client ("you"), one focus each, no numbering inside the strings.`,
        },
      ],
    })
    .finalMessage()
  const text = res.content.filter((b) => b.type === 'text').map((b) => (b as Anthropic.Beta.BetaTextBlock).text).join('\n')
  const parsed = firstJson<{ understood: string[]; questions: string[] }>(text)
  if (!parsed || !Array.isArray(parsed.questions)) throw new Error('Intake reply had no questions JSON')
  const intake = {
    understood: (parsed.understood ?? []).map(String).slice(0, 8),
    questions: parsed.questions.map(String).filter(Boolean).slice(0, 10),
  }
  if (intake.questions.length === 0) {
    // Nothing to clarify: go straight to the parts.
    await save(id, { intake, clarifications: [], status: 'generating', answered_at: new Date() })
    await postTeam(run.client_id, `ICA questionnaire from ${run.client_name} needed no clarification questions. Writing the full ICA now.`)
    runInBackground(id, runGeneration)
    return
  }
  const { rows } = await db.query<{ send_at: Date }>(
    `UPDATE ica_runs SET intake = $2::jsonb, status = 'questions_scheduled', updated_at = NOW(),
       questions_send_at = (((NOW() AT TIME ZONE 'America/New_York')::date + 1) + TIME '10:00') AT TIME ZONE 'America/New_York'
     WHERE id = $1 RETURNING questions_send_at AS send_at`,
    [id, JSON.stringify(intake)]
  )
  const when = rows[0].send_at.toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  await postTeam(
    run.client_id,
    `${run.client_name} sent in the ICA questionnaire${run.respondent ? ` (${run.respondent})` : ''}. These follow-up questions go to the client on *${when} ET*:\n${intake.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}`
  )
}

/**
 * Every 10 minutes: follow-up questions whose time has come become a client
 * message draft (2026-12-14): the team approves, edits or skips them in the
 * gcg- channel before anything reaches the client (lib/clientDrafts).
 */
export async function sendDueIcaQuestions(): Promise<void> {
  const { rows } = await db.query<{ id: string }>(
    `UPDATE ica_runs SET status = 'questions_pending_approval', updated_at = NOW()
     WHERE status = 'questions_scheduled' AND questions_send_at <= NOW() RETURNING id`
  )
  for (const r of rows) {
    const run = await loadRun(r.id)
    if (!run) continue
    try {
      await draftQuestions(run)
    } catch (err) {
      console.error('[ica] drafting questions failed', r.id, err)
      await db.query(
        `UPDATE ica_runs SET status = 'questions_scheduled', questions_send_at = NOW() + INTERVAL '30 minutes', error = $2, updated_at = NOW() WHERE id = $1`,
        [r.id, String((err as Error)?.message ?? err).slice(0, 1000)]
      )
    }
  }
}

/** The questions as the client will see them, with the "Answer these questions" button. */
export function icaQuestionBlocks(runId: string, qs: string[]): unknown[] {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: `*Thanks for filling in the ICA questionnaire!* :raised_hands:\nWe read every answer. A few quick questions so we get your customer exactly right:` } },
    { type: 'section', text: { type: 'mrkdwn', text: qs.map((q, i) => `*${i + 1}.* ${q}`).join('\n').slice(0, 2900) } },
    {
      type: 'actions',
      block_id: `ica:${runId}`,
      elements: [{ type: 'button', style: 'primary', action_id: `${ICA_ACTION}:${runId}`, text: { type: 'plain_text', text: 'Answer these questions' }, value: runId }],
    },
  ]
}

async function draftQuestions(run: Run) {
  const qs = run.intake?.questions ?? []
  const result = await createClientDraft(run.client_id, {
    kind: 'ica_questions',
    dedupeKey: run.id,
    text: qs.join('\n'),
    payload: { icaRunId: run.id },
  })
  if (result === 'no_team_channel') throw new Error('No Slack channel for this client to send the ICA questions to')
  if (result === 'manual') {
    // No client channel (or a webhook team channel): the questions and their
    // answer button go to the team, who forward them or answer themselves.
    const cfg = await getSlackConfig(run.client_id)
    const res = await slackSend(cfg.teamUrl!, { text: 'ICA follow-up questions', blocks: icaQuestionBlocks(run.id, qs) })
    if (!res.ok) throw new Error(`Posting ICA questions failed: ${await res.text().catch(() => res.status)}`)
    await db.query(`UPDATE ica_runs SET status = 'awaiting_answers', updated_at = NOW() WHERE id = $1 AND status = 'questions_pending_approval'`, [run.id])
    return
  }
  await postTeam(run.client_id, `The ICA follow-up questions for ${run.client_name} are waiting for approval in this channel. Once someone presses Approve & send they go to the client; once they're answered, the full ICA is written and lands here as a PDF + Markdown.`)
}

/** After Approve & send (lib/clientDrafts/send.ts): the client has the (maybe edited) questions. */
export async function icaQuestionsSent(runId: string, questions: string[]): Promise<void> {
  const { rows } = await db.query<{ client_id: string }>(
    `UPDATE ica_runs SET intake = jsonb_set(COALESCE(intake, '{}'::jsonb), '{questions}', $2::jsonb), status = 'awaiting_answers', updated_at = NOW()
     WHERE id = $1 AND status = 'questions_pending_approval' RETURNING client_id`,
    [runId, JSON.stringify(questions)]
  )
  if (rows[0]) await postTeam(rows[0].client_id, `The ICA follow-up questions were sent to the client channel. Once they're answered, the full ICA is written and lands here as a PDF + Markdown.`)
}

/** The questions draft was skipped or expired: write the ICA from the form alone. */
export async function icaQuestionsDropped(runId: string, why: 'skipped' | 'expired'): Promise<void> {
  const { rows } = await db.query<{ client_id: string }>(
    `UPDATE ica_runs SET clarifications = '[]'::jsonb, answered_at = NOW(), status = 'generating', updated_at = NOW()
     WHERE id = $1 AND status = 'questions_pending_approval' RETURNING client_id`,
    [runId]
  )
  if (!rows[0]) return
  await postTeam(rows[0].client_id, `The ICA follow-up questions were ${why}, so the client never got them. Writing the full ICA from the form answers alone now.`)
  runInBackground(runId, runGeneration)
}

/** Slack form with one box per question (opened from the button). */
export function answersModal(run: { id: string; client_name: string; intake: Run['intake'] }, responseUrl: string | undefined): Record<string, unknown> {
  const qs = run.intake?.questions ?? []
  return {
    type: 'modal',
    callback_id: `${ICA_VIEW}:${run.id}`,
    private_metadata: JSON.stringify({ responseUrl: responseUrl ?? null }),
    title: { type: 'plain_text', text: 'ICA questions' },
    submit: { type: 'plain_text', text: 'Send answers' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: qs.map((q, i) => ({
      type: 'input',
      block_id: `q${i}`,
      optional: true,
      label: { type: 'plain_text', text: `${i + 1}. ${q}`.slice(0, 1990) },
      element: { type: 'plain_text_input', action_id: 'a', multiline: true, max_length: 3000 },
    })),
  }
}

export async function openAnswersModal(runId: string, triggerId: string, responseUrl: string | undefined): Promise<string | null> {
  const run = await loadRun(runId)
  if (!run) return 'This questionnaire no longer exists.'
  if (run.status !== 'awaiting_answers') return 'These questions were already answered. Thank you!'
  await slackCall('views.open', { trigger_id: triggerId, view: answersModal(run, responseUrl) })
  return null
}

export async function receiveAnswers(runId: string, values: Record<string, Record<string, { value?: string | null }>>, slackUserName: string, responseUrl: string | null) {
  const run = await loadRun(runId)
  if (!run || run.status !== 'awaiting_answers') return
  const clarifications = (run.intake?.questions ?? []).map((question, i) => ({ question, answer: (values[`q${i}`]?.a?.value ?? '').trim() || '[no answer]' }))
  const { rowCount } = await db.query(
    `UPDATE ica_runs SET clarifications = $2::jsonb, answered_by = $3, answered_at = NOW(), status = 'generating', updated_at = NOW()
     WHERE id = $1 AND status = 'awaiting_answers'`,
    [runId, JSON.stringify(clarifications), slackUserName]
  )
  if (!rowCount) return
  if (responseUrl && /^https:\/\/hooks\.slack\.com\//.test(responseUrl)) {
    await fetch(responseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        replace_original: true,
        text: 'ICA questions answered',
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `:white_check_mark: *Answered by ${slackUserName}. Thank you!* We're building your full customer profile now.` } }],
      }),
    }).catch(() => undefined)
  }
  await postTeam(run.client_id, `${run.client_name} answered the ICA clarification questions. Writing Parts 1-4 now (about 30-60 minutes).`)
  runInBackground(runId, runGeneration)
}

// ---------- 3. Parts 1-4 + Head Boss ----------

/** One streamed turn; handles server-tool pauses and long outputs. Returns the turn's text. */
async function turn(run: Run, messages: Anthropic.Beta.BetaMessageParam[], userText: string): Promise<string> {
  messages.push({ role: 'user', content: userText })
  let text = ''
  for (let step = 0; step < 8; step++) {
    const res = await claude()
      .beta.messages.stream({
        model: MODEL,
        max_tokens: 128000,
        system: systemPrompt(),
        output_config: { effort: 'high' },
        tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 20 }],
        messages,
      })
      .finalMessage()
    messages.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] })
    text += res.content.filter((b) => b.type === 'text').map((b) => (b as Anthropic.Beta.BetaTextBlock).text).join('')
    await save(run.id, {}) // heartbeat
    if (res.stop_reason === 'pause_turn') continue
    if (res.stop_reason === 'max_tokens') {
      messages.push({ role: 'user', content: 'Continue exactly where you stopped. Do not repeat anything already written.' })
      continue
    }
    if (res.stop_reason === 'refusal') throw new Error('Claude declined to write this part')
    break
  }
  return text.trim()
}

async function headBoss(run: Run, partN: number, partText: string): Promise<{ approved: boolean; fixes: string[] }> {
  const res = await claude()
    .beta.messages.stream({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: 'medium' },
      system: `You are the Head Boss: GCG's final reviewer for the automated ICA Intelligence System. You check one part against the system's spec (below) and approve it or send it back. Approve unless something material is missing or wrong: a required step/section skipped or thin, required counts not met (hooks, queries, rows, emails), tags or web-verified data missing where the spec requires them, invented Mosaic data, contradictions with the questionnaire, or truncation. Do not nitpick style.\n\n${asset('instructions.md')}`,
      messages: [
        {
          role: 'user',
          content: `Client: ${run.client_name}\n\nReview PART ${partN} below. Reply with ONLY a \`\`\`json block: {"approved": true|false, "fixes": ["specific fix", ...]} (fixes empty when approved, at most 12).\n\n---\n\n${partText}`,
        },
      ],
    })
    .finalMessage()
  const text = res.content.filter((b) => b.type === 'text').map((b) => (b as Anthropic.Beta.BetaTextBlock).text).join('\n')
  const v = firstJson<{ approved: boolean; fixes: string[] }>(text)
  return v ? { approved: !!v.approved, fixes: (v.fixes ?? []).map(String) } : { approved: true, fixes: [] }
}

async function pickSegments(run: Run, part1: string): Promise<string[]> {
  const res = await claude()
    .beta.messages.stream({
      model: MODEL,
      max_tokens: 8000,
      system: systemPrompt(),
      output_config: { effort: 'medium' },
      messages: [
        {
          role: 'user',
          content: `${part1}\n\n---\nFrom the Mosaic segment index, pick the PRIMARY Type and 1-2 SECONDARY Types that best match this avatar. Reply with ONLY a \`\`\`json block: {"primary": "A01", "secondary": ["B07"]}.`,
        },
      ],
    })
    .finalMessage()
  const text = res.content.filter((b) => b.type === 'text').map((b) => (b as Anthropic.Beta.BetaTextBlock).text).join('\n')
  const v = firstJson<{ primary: string; secondary?: string[] }>(text)
  return [v?.primary, ...(v?.secondary ?? [])].filter((c): c is string => !!c && !!mosaicType(c)).slice(0, 3)
}

function kickoff(run: Run): string {
  const clar = (run.clarifications ?? []).map((c, i) => `${i + 1}. ${c.question}\nAnswer: ${c.answer}`).join('\n\n')
  const intake = run.intake ? `## Intake summary\n${run.intake.understood.map((u) => `- ${u}`).join('\n')}` : ''
  return `${questionnaireText(run)}\n\n${intake}\n\n## Clarification questions and the client's answers${run.answered_by ? ` (answered by ${run.answered_by})` : ''}\n${clar || '(none needed)'}\n\n---\nPRE-STEP APPROVED. Write PART 1 (ICA & Content Strategy) now, complete, starting with the heading "# Part 1: ICA & Content Strategy".`
}

async function runGeneration(id: string) {
  const run = await loadRun(id)
  if (!run || run.status !== 'generating') return
  const messages: Anthropic.Beta.BetaMessageParam[] = run.messages ?? []
  const parts: Record<string, string> = { ...run.parts }
  const reviews = [...(run.reviews ?? [])]

  for (const p of PARTS) {
    if (parts[`p${p.n}`]) continue
    let prompt: string
    if (p.n === 1) prompt = kickoff(run)
    else if (p.n === 2) {
      const codes = await pickSegments(run, parts.p1)
      const profiles = codes.map((c) => mosaicType(c)).filter(Boolean).join('\n\n---\n\n')
      prompt = `PART 1 APPROVED. Write PART 2 (Mosaic Deep Research Layer) now, complete, starting with "# Part 2: Mosaic Deep Research Layer". MOSAIC APPROVED is already granted: continue straight through the Ogilvy questions Q1-Q12 and the Copy Platform Brief in this same response.\n\nFull handbook profiles for the segments that best match (${codes.join(', ') || 'none found: choose from the index'}):\n\n${profiles}`
    } else prompt = `PART ${p.n - 1} APPROVED. Write PART ${p.n} now, complete, starting with "# ${p.title}".`

    // Resume safety: drop a half-finished turn left from a crash.
    while (messages.length && messages[messages.length - 1].role === 'user') messages.pop()
    let text = await turn(run, messages, prompt)
    const review = await headBoss(run, p.n, text)
    reviews.push({ part: p.n, ...review, at: new Date().toISOString() })
    if (!review.approved && review.fixes.length) {
      text = await turn(run, messages, `HEAD BOSS REVIEW: Part ${p.n} needs these fixes:\n${review.fixes.map((f) => `- ${f}`).join('\n')}\n\nOutput the COMPLETE corrected Part ${p.n} (the whole part, not just the changes), starting with "# ${p.title}".`)
      reviews.push({ part: p.n, revised: true, at: new Date().toISOString() })
    }
    parts[`p${p.n}`] = text
    await save(id, { messages, parts, reviews })
  }

  // Executive summary page, then the PDF + Markdown.
  const summary = await turn(
    run,
    messages,
    `PART 4 APPROVED. Write the one-page EXECUTIVE SUMMARY for the PDF (Markdown, starting with "# Executive Summary"), pulled from the most critical insights across all 4 parts: Avatar in 1 paragraph; Primary Mosaic Segment; #1 Hot Button; The Enemy; Core Promise; Top 3 Motivational Drivers (from Part 3); Hawkins level now -> target; 7-Day Launch Priority; Critical Action Items. One page maximum.`
  )
  const today = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric', year: 'numeric' })
  const md = [
    `# ${run.client_name} ICA`,
    `Generated: ${today} (ET) · Prepared by: Greene Consulting Group · Confidential: Internal Use Only`,
    summary,
    ...PARTS.map((p) => parts[`p${p.n}`]),
  ].join('\n\n---\n\n')
  const pdf = await renderIcaPdf({
    clientName: run.client_name,
    generatedOn: `${today} (ET)`,
    executiveSummary: summary,
    parts: PARTS.map((p) => ({ title: p.title, markdown: parts[`p${p.n}`] })),
  })
  await save(id, { final_md: md, pdf, messages, status: 'done', finished_at: new Date(), error: null })
  await deliver(run, md, pdf)
  await setManualItem(run.client_id, 'ica_questionnaire', 'done', 'Kado (ICA finished)').catch(() => undefined)
  await pingOwnerForRules(run.client_id, run.client_name, id).catch((err) => console.warn('[ica] owner rules ping failed', err))
}

// ---------- 4. Delivery ----------

/** The rules-file reminder for the owner (plain Slack mrkdwn). */
export function rulesPingText(o: { slackUserId: string | null; clientName: string; clientId: string; slug: string; channelId: string | null }): string {
  const at = o.slackUserId ? `<@${o.slackUserId}> ` : ''
  const channel = `#gcg-${o.slug}${o.channelId ? ` (${o.channelId})` : ''}`
  return [
    `${at}The ${o.clientName} ICA is in. The rules file and the gcg-agents folder are yours to do (Jayden only):`,
    `1. Save the rules file to \`E:\\Clients\\${o.slug}\\context\\rules.md\``,
    `2. Copy it to gcg-agents \`clients/${o.slug}/rules.md\` with \`client.json\` (Kado client id ${o.clientId}, ${channel})`,
    'Then tick "Client rules added to gcg-agents" in the Kado setup checklist.',
  ].join('\n')
}

/**
 * When a client's ICA finishes (2026-12-11): one post in the client's #gcg-
 * channel tagging the account owner (Slack user found by email; no tag if not
 * found) saying the rules file and the gcg-agents folder are his to do. Once
 * per ICA run, claimed in the alerts config so a retry can't post twice.
 */
export async function pingOwnerForRules(clientId: string, clientName: string, runId: string): Promise<boolean> {
  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) return false
  const { rowCount } = await db.query(
    `UPDATE client_integrations SET config = jsonb_set(config, '{ica_rules_ping}', to_jsonb($2::text))
     WHERE client_id = $1 AND platform = 'alerts' AND config->>'ica_rules_ping' IS DISTINCT FROM $2`,
    [clientId, runId]
  )
  if (!rowCount) return false
  const { rows } = await db.query<{ email: string | null; access_email: string | null; slug: string | null; channel_id: string | null }>(
    `SELECT u.email, u.access_email, ci.config->>'slack_slug' AS slug, ci.config->>'slack_team_channel_id' AS channel_id
     FROM clients c JOIN users u ON u.id = c.owner_user_id
     LEFT JOIN client_integrations ci ON ci.client_id = c.id AND ci.platform = 'alerts'
     WHERE c.id = $1`,
    [clientId]
  )
  const r = rows[0]
  let slackUserId: string | null = null
  for (const email of [r?.email, r?.access_email]) {
    if (!email || slackUserId) continue
    const found = await slackCall('users.lookupByEmail', { email }, true).catch(() => null)
    slackUserId = (found?.user as { id?: string } | undefined)?.id ?? null
  }
  const text = rulesPingText({ slackUserId, clientName, clientId, slug: r?.slug || brandSlug(clientName), channelId: r?.channel_id ?? null })
  await postColored(cfg.teamUrl, { color: SLACK_COLORS.followUp, title: '*ICA is in: rules file to do*', body: text })
  return true
}

async function postTeam(clientId: string, text: string, color: string = SLACK_COLORS.fyi) {
  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) return
  await postColored(cfg.teamUrl, { color, title: '*ICA Intelligence System*', body: text }).catch((err) => console.warn('[ica] team post failed', err))
}

async function deliver(run: Run, md: string, pdf: Buffer) {
  const fileBase = `${run.client_name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')}_ICA`
  const { rows } = await db.query<{ ch: string | null; slug: string | null }>(
    `SELECT config->>'slack_team_channel_id' AS ch, config->>'slack_slug' AS slug FROM client_integrations WHERE client_id = $1 AND platform = 'alerts'`,
    [run.client_id]
  )
  let channel = rows[0]?.ch ?? null
  try {
    if (!channel) channel = await findChannelId(`gcg-${rows[0]?.slug || brandSlug(run.client_name)}`)
    if (!channel) throw new Error('Kado is not in the gcg- channel')
    await uploadFile(channel, `${fileBase}.pdf`, `${run.client_name} ICA (PDF)`, pdf, `:white_check_mark: *${run.client_name} ICA is done.* PDF for the team, Markdown for Claude (drop it into the client's context folder).`)
    await uploadFile(channel, `${fileBase}.md`, `${run.client_name} ICA (Markdown for Claude)`, Buffer.from(md, 'utf8'))
  } catch (err) {
    console.warn('[ica] file upload failed, posting a link instead', err)
    await postTeam(run.client_id, `:white_check_mark: *${run.client_name} ICA is done.* Download the PDF and the Markdown in Kado: ${process.env.DASHBOARD_URL ?? ''}/clients/${run.client_id}/ica\n(Kado couldn't upload the files here: ${(err as Error).message}.)`, SLACK_COLORS.win)
  }
}

// ---------- Running + recovery ----------

function runInBackground(id: string, fn: (id: string) => Promise<void>) {
  setImmediate(() => {
    fn(id).catch(async (err) => {
      console.error('[ica] run failed', id, err)
      const { rows } = await db.query<{ attempts: number; client_id: string }>(
        `UPDATE ica_runs SET attempts = attempts + 1, error = $2, updated_at = NOW() WHERE id = $1 RETURNING attempts, client_id`,
        [id, String((err as Error)?.message ?? err).slice(0, 1000)]
      )
      if (rows[0] && rows[0].attempts >= MAX_ATTEMPTS) {
        await db.query(`UPDATE ica_runs SET status = 'failed' WHERE id = $1`, [id])
        await postTeam(rows[0].client_id, `The ICA run stopped after ${MAX_ATTEMPTS} tries: ${(err as Error)?.message}. Restart it from the client's ICA page in Kado.`, SLACK_COLORS.urgent)
      }
    })
  })
}

/** Every 10 minutes: pick up runs that stopped (deploy/restart) and carry on. */
export async function resumeStuckIcaRuns(): Promise<void> {
  const { rows } = await db.query<{ id: string; status: string }>(
    `UPDATE ica_runs SET updated_at = NOW()
     WHERE status IN ('intake', 'generating') AND attempts < $1 AND updated_at < NOW() - INTERVAL '20 minutes'
     RETURNING id, status`,
    [MAX_ATTEMPTS]
  )
  for (const r of rows) runInBackground(r.id, r.status === 'intake' ? runIntake : runGeneration)
}

/** Kado page: start again after a failure (keeps finished parts). */
export async function retryIcaRun(id: string): Promise<boolean> {
  const { rows } = await db.query<{ status: string; intake: unknown; clarifications: unknown }>(
    `UPDATE ica_runs SET attempts = 0, error = NULL, updated_at = NOW(),
       status = CASE WHEN clarifications IS NOT NULL THEN 'generating' WHEN intake IS NOT NULL THEN 'questions_scheduled' ELSE 'intake' END,
       questions_send_at = CASE WHEN clarifications IS NULL AND intake IS NOT NULL THEN COALESCE(questions_send_at, NOW()) ELSE questions_send_at END
     WHERE id = $1 AND status = 'failed' RETURNING status, intake, clarifications`,
    [id]
  )
  if (!rows[0]) return false
  if (rows[0].status === 'generating') runInBackground(id, runGeneration)
  else if (rows[0].status === 'intake') runInBackground(id, runIntake)
  return true
}

export const _test = {
  questionnaireText,
  firstJson,
  kickoff,
  /** Tests swap in a fake Claude client. */
  setClient(c: unknown) {
    anthropic = c as Anthropic
  },
}
