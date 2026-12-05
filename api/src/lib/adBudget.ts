import { getClientCurrency, convertToBaseCurrency } from './currency'

// Reading and changing daily budgets via each platform's API. Facebook only
// for now, same "implement fully for one platform first" precedent as
// adPause.ts. Facebook's daily_budget lives on the CAMPAIGN when it uses
// campaign budget (CBO/Advantage+) and on each AD SET otherwise (ABO); the
// field name and units are the same on both, so one pair of helpers covers
// either object id. Amounts are in the ad account's own currency, in minor
// units (cents).

export interface FacebookBudget {
  dailyCents: number | null
  hasLifetimeBudget: boolean
}

export async function getFacebookBudget(accessToken: string, objectId: string): Promise<FacebookBudget> {
  const res = await fetch(
    `https://graph.facebook.com/v21.0/${objectId}?fields=daily_budget,lifetime_budget&access_token=${encodeURIComponent(accessToken)}`
  )
  if (!res.ok) throw new Error(`Facebook budget lookup failed (${res.status}): ${(await res.text()).slice(0, 300)}`)
  const body = (await res.json()) as { daily_budget?: string; lifetime_budget?: string }
  const daily = body.daily_budget ? parseInt(body.daily_budget, 10) : null
  const lifetime = body.lifetime_budget ? parseInt(body.lifetime_budget, 10) : 0
  return { dailyCents: daily && daily > 0 ? daily : null, hasLifetimeBudget: lifetime > 0 }
}

async function requireDailyBudget(accessToken: string, objectId: string): Promise<number> {
  const b = await getFacebookBudget(accessToken, objectId)
  if (b.dailyCents === null) {
    throw new Error(
      b.hasLifetimeBudget
        ? `${objectId} uses a lifetime budget, not a daily one. Change it manually in Ads Manager.`
        : `${objectId} has no daily budget of its own (the budget is set at the other level: campaign vs ad set).`
    )
  }
  return b.dailyCents
}

async function setFacebookDailyBudget(accessToken: string, objectId: string, newBudgetCents: number): Promise<void> {
  const res = await fetch(`https://graph.facebook.com/v21.0/${objectId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ daily_budget: String(newBudgetCents), access_token: accessToken }),
  })
  if (!res.ok) throw new Error(`Facebook budget update failed (${res.status}): ${(await res.text()).slice(0, 300)}`)
}

function requireFacebook(platform: string) {
  if (platform !== 'facebook_ads') {
    throw new Error(`Changing budgets on ${platform} isn't supported yet. Adjust it manually in that platform's ad manager.`)
  }
}

// Current daily budget in the client's BASE currency (what the dashboard
// shows), or null if the object has no daily budget of its own.
export async function getDailyBudgetBase(
  clientId: string,
  config: Record<string, string>,
  objectId: string
): Promise<{ daily: number | null; hasLifetimeBudget: boolean }> {
  const b = await getFacebookBudget(config.access_token, objectId)
  if (b.dailyCents === null) return { daily: null, hasLifetimeBudget: b.hasLifetimeBudget }
  const baseCurrency = await getClientCurrency(clientId)
  const accountCurrency = config.currency ?? baseCurrency
  return { daily: await convertToBaseCurrency(b.dailyCents / 100, accountCurrency, baseCurrency), hasLifetimeBudget: false }
}

// Increase/decrease one budget-owning object (campaign or ad set) by a
// fraction of its LIVE budget, read at confirm time so a budget someone
// changed since detection isn't overwritten with a stale figure. Never drops
// below $1/day.
export async function executeBudgetStep(
  platform: string,
  config: Record<string, string>,
  objectId: string,
  action: 'increase' | 'decrease',
  step: number
): Promise<{ beforeCents: number; afterCents: number }> {
  requireFacebook(platform)
  const current = await requireDailyBudget(config.access_token, objectId)
  const factor = action === 'increase' ? 1 + step : 1 - step
  const next = Math.max(100, Math.round(current * factor))
  await setFacebookDailyBudget(config.access_token, objectId, next)
  return { beforeCents: current, afterCents: next }
}

// Legacy pairwise shift (pre-2026-12-04 suggestions still pending in the DB).
export async function executeReallocation(
  clientId: string,
  platform: string,
  config: Record<string, string>,
  fromId: string,
  toId: string,
  shiftAmountBaseCurrency: number
): Promise<void> {
  requireFacebook(platform)
  const baseCurrency = await getClientCurrency(clientId)
  const accountCurrency = config.currency ?? baseCurrency
  const shiftAmountAccountCurrency = await convertToBaseCurrency(shiftAmountBaseCurrency, baseCurrency, accountCurrency)
  const shiftCents = Math.round(shiftAmountAccountCurrency * 100)

  const [fromBudget, toBudget] = await Promise.all([
    requireDailyBudget(config.access_token, fromId),
    requireDailyBudget(config.access_token, toId),
  ])
  await setFacebookDailyBudget(config.access_token, fromId, Math.max(100, fromBudget - shiftCents))
  await setFacebookDailyBudget(config.access_token, toId, toBudget + shiftCents)
}
