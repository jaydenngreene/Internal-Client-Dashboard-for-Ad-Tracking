import { etToday } from '../metrics/etDate'
// Pure: dollars for one Claude API call (per 1M tokens). Cache writes are
// 1.25x input (5-minute cache), cache reads as listed.

interface Price {
  input: number
  output: number
  cacheRead: number
}

const PRICES: Record<string, Price> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
}
const FALLBACK_PRICE: Price = { input: 5, output: 25, cacheRead: 0.5 }

export interface UsageLike {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
}

export function callCostUsd(model: string, u: UsageLike): number {
  const p = PRICES[model] ?? FALLBACK_PRICE
  const m = 1_000_000
  const cost =
    ((u.input_tokens ?? 0) * p.input +
      (u.output_tokens ?? 0) * p.output +
      (u.cache_read_input_tokens ?? 0) * p.cacheRead +
      (u.cache_creation_input_tokens ?? 0) * p.input * 1.25) /
    m
  return Math.round(cost * 10000) / 10000
}

/** One-day raises Jayden asked for, by ET date. Each ends on its own at midnight ET. */
export const ONE_DAY_CAPS: Record<string, number> = { '2026-12-26': 6 }

/** AI_TEAM_DAILY_USD: the team's spending cap per ET day. Default $3.30, so $100 of API credits lasts a month. */
export function dailyCapUsd(env: NodeJS.ProcessEnv = process.env, today: string = etToday()): number {
  const raise = ONE_DAY_CAPS[today]
  if (raise) return raise
  const n = Number(env.AI_TEAM_DAILY_USD)
  return Number.isFinite(n) && n > 0 ? n : 3.3
}
