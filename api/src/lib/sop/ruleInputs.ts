import { evaluateDay, type Entities, type StoredVerdict } from '../rulebook/evaluate'
import type { RuleContext, RuleEntity } from '../rulebook'

// Rule inputs for the SOP jobs that judge something the 4:45 AM evaluation
// doesn't save (breakout, the breakout copy check). Same loader and the same
// pure evaluation as rulebook_evaluate (jobs/rulebookEvaluate/run.ts,
// lib/metrics underneath), so the numbers match the morning's verdicts.

export interface RuleInputs {
  ctx: RuleContext
  entities: Entities
  /** Ads, ad sets and campaigns by id. */
  byId: Map<string, RuleEntity>
  verdicts: StoredVerdict[]
}

export async function loadRuleInputs(clientId: string, now: Date = new Date()): Promise<RuleInputs> {
  // Imported when called: the job module pulls in Slack posting, which would
  // make a cycle through budgetChanges at load time.
  const { loadEvaluationInput } = await import('../../jobs/rulebookEvaluate/run')
  const { input } = await loadEvaluationInput(clientId, now)
  const { entities, verdicts, ctx } = evaluateDay(input)
  const byId = new Map<string, RuleEntity>()
  for (const e of [...entities.campaigns, ...entities.adsets, ...entities.ads]) byId.set(e.id, e)
  return { ctx, entities, byId, verdicts }
}
