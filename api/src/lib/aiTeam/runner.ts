import Anthropic from '@anthropic-ai/sdk'
import { callCostUsd } from './cost'
import { systemPrompt } from './prompts'
import { AgentKey } from './roster'
import { runTool, toolDefsFor, ToolContext } from './tools'

// One agent turn: Claude with the agent's tools, in a loop until it has its
// reply. Runs on the Claude API (ANTHROPIC_API_KEY). Model and effort can be
// changed in Railway: AI_TEAM_MODEL (default claude-opus-5-5), AI_TEAM_EFFORT
// (default medium). A safety decline falls back to Opus 4.8 inside the same call.

export const MAX_STEPS = 12
const FALLBACK_BETA = 'server-side-fallback-2026-06-01'

export interface TurnResult {
  text: string
  model: string
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number }
  costUsd: number
  toolCalls: string[]
  stopReason: string | null
}

/** Minimal client shape, so tests can pass a fake. */
export interface MessagesClient {
  beta: { messages: { create: (params: Anthropic.Beta.MessageCreateParamsNonStreaming) => Promise<Anthropic.Beta.BetaMessage> } }
}

let realClient: MessagesClient | null = null
export const NO_API_KEY =
  "Kado has no Anthropic API key (ANTHROPIC_API_KEY isn't set in Railway on the Kado API service). Jayden needs to add it, then message me again."

function defaultClient(): MessagesClient {
  if (!process.env.ANTHROPIC_API_KEY?.trim()) throw new Error(NO_API_KEY)
  realClient ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }) as unknown as MessagesClient
  return realClient
}

type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
function effort(): Effort {
  const e = process.env.AI_TEAM_EFFORT?.trim()
  return e === 'low' || e === 'medium' || e === 'high' || e === 'xhigh' || e === 'max' ? e : 'medium'
}

export function teamModel(): string {
  return process.env.AI_TEAM_MODEL?.trim() || 'claude-opus-5-5'
}

/**
 * A copy of the conversation with one cache breakpoint on its last block, so each
 * loop step reads everything before it from the prompt cache (0.05x the input
 * price) instead of paying full price for every tool result again. With the
 * system prompt's breakpoint that's 2 of the 4 allowed.
 */
export function withRollingCache(messages: Anthropic.Beta.BetaMessageParam[]): Anthropic.Beta.BetaMessageParam[] {
  if (!messages.length) return messages
  const out = messages.slice()
  const last = out[out.length - 1]
  const blocks = typeof last.content === 'string' ? [{ type: 'text' as const, text: last.content }] : last.content.slice()
  if (!blocks.length) return messages
  const end = blocks[blocks.length - 1] as Anthropic.Beta.BetaContentBlockParam
  blocks[blocks.length - 1] = { ...end, cache_control: { type: 'ephemeral' } } as Anthropic.Beta.BetaContentBlockParam
  out[out.length - 1] = { ...last, content: blocks }
  return out
}

export async function runTurn(agent: AgentKey, userPrompt: string, ctx: ToolContext, client: MessagesClient = defaultClient()): Promise<TurnResult> {
  const model = teamModel()
  const tools = toolDefsFor(agent)
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: userPrompt }]
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const toolCalls: string[] = []
  let costUsd = 0
  let lastText = ''
  let stopReason: string | null = null
  let servedBy = model

  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await client.beta.messages.create({
      model,
      max_tokens: 16000,
      betas: [FALLBACK_BETA],
      fallbacks: [{ model: 'claude-opus-4-8' }],
      output_config: { effort: effort() },
      system: [{ type: 'text', text: systemPrompt(agent), cache_control: { type: 'ephemeral' } }],
      tools,
      messages: withRollingCache(messages),
    })
    servedBy = res.model || model
    const u = res.usage
    usage.input += u.input_tokens ?? 0
    usage.output += u.output_tokens ?? 0
    usage.cacheRead += u.cache_read_input_tokens ?? 0
    usage.cacheWrite += u.cache_creation_input_tokens ?? 0
    costUsd += callCostUsd(servedBy, u)
    stopReason = res.stop_reason
    const text = res.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim()
    if (text) lastText = text

    if (res.stop_reason === 'refusal') {
      lastText = "I can't help with that one. @Jayden, can you take a look?"
      break
    }
    if (res.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: res.content })
      continue
    }
    const calls = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')
    if (res.stop_reason !== 'tool_use' || !calls.length) break

    messages.push({ role: 'assistant', content: res.content })
    const results = await Promise.all(
      calls.map(async (c) => {
        toolCalls.push(c.name)
        const r = await runTool(agent, c.name, c.input, ctx)
        return { type: 'tool_result' as const, tool_use_id: c.id, content: r.content, ...(r.isError ? { is_error: true } : {}) }
      })
    )
    messages.push({ role: 'user', content: results })
    if (step === MAX_STEPS - 1) lastText ||= "I ran out of steps on this one before finishing. Can you narrow it down?"
  }

  return { text: lastText, model: servedBy, usage, costUsd: Math.round(costUsd * 10000) / 10000, toolCalls, stopReason }
}
