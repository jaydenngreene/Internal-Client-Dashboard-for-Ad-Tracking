import { FastifyInstance } from 'fastify'
import { db } from '../db'
import { kadoActor } from '../lib/budgetChanges'
import { RULE_DEFAULTS, RULE_SETTINGS_SPEC } from '../lib/rulebook/defaults'
import { applyPatch, getRuleOverrides, getRuleSettingLog, mergeSettings, saveRuleOverrides } from '../lib/rulebook/settings'
import { getRulebookTarget } from '../lib/rulebook/target'

// The rulebook's per-client settings (2026-12-14). GET shows every threshold
// (default, this client's override, the value in use), the target it judges
// against and the change log. PATCH { overrides: { key: number | null } }
// sets or clears overrides (null = back to the default). Meant for account
// leads and admins. Until its lines land in access.ts (account_lead) and
// ownership.ts ('client'), the dashboard's ownership check fails closed on it.
export async function ruleSettingsRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/clients/:id/rule-settings', async (req, reply) => {
    const { rows } = await db.query(`SELECT 1 FROM clients WHERE id = $1`, [req.params.id])
    if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
    const overrides = await getRuleOverrides(req.params.id)
    const settings = mergeSettings(overrides)
    const [target, log] = await Promise.all([getRulebookTarget(req.params.id, { settings }), getRuleSettingLog(req.params.id)])
    return reply.send({ settings, overrides, defaults: RULE_DEFAULTS, spec: RULE_SETTINGS_SPEC, target, log })
  })

  app.patch<{ Params: { id: string }; Body: unknown }>('/clients/:id/rule-settings', async (req, reply) => {
    const { rows } = await db.query(`SELECT 1 FROM clients WHERE id = $1`, [req.params.id])
    if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
    const current = await getRuleOverrides(req.params.id)
    const result = applyPatch(current, req.body)
    if ('errors' in result) return reply.code(400).send({ error: result.errors.join('; '), errors: result.errors })
    if (result.changes.length) {
      const actor = await kadoActor(req.userId ?? null)
      await saveRuleOverrides(req.params.id, result, { userId: req.userId ?? null, label: actor.label })
      req.auditDetails = result.changes.map((c) => `${c.key}: ${c.from ?? 'default'} to ${c.to ?? 'default'}`).join(', ')
    }
    return reply.send({ settings: mergeSettings(result.next), overrides: result.next, changes: result.changes })
  })
}
