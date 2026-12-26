import { FastifyRequest, FastifyReply } from 'fastify'
import { db } from '../db'
import { deniedMessage, EffectiveRole, getClientRole, neededFor, permits } from './access'

// Step 54 — the resolved client id is stashed here so the generic audit-log
// onResponse hook (index.ts) can log which client a mutation touched without
// re-running the same resolver lookup a second time after the handler runs.
declare module 'fastify' {
  interface FastifyRequest {
    auditClientId?: string | null
    clientRole?: EffectiveRole | null // 2026-12-08: the caller's role on that client
    auditDetails?: string // optional detail for the activity log entry
  }
}

type Resolver = 'client' | 'skip' | ((req: FastifyRequest) => Promise<string | null>)

async function clientIdFrom(table: string, idColumn: string, idValue: string): Promise<string | null> {
  const { rows } = await db.query<{ client_id: string }>(`SELECT client_id FROM ${table} WHERE ${idColumn} = $1`, [
    idValue,
  ])
  return rows[0]?.client_id ?? null
}

// Every dashboard-facing route, keyed by its registered path pattern (method-
// agnostic — every verb on the same path shares the same ownership semantics
// here). 'client' means the :id path param IS the client id, so it's checked
// directly. 'skip' means the route has no single client id to check (create/list/
// agency-aggregate) and scopes itself explicitly in its own handler instead. A
// function means the id in the path belongs to some OTHER row (a call, a tag, a
// webhook subscription...) — one extra lookup finds which client actually owns it.
// This table is deliberately exhaustive and explicit rather than pattern-matched,
// so a new route added later without an entry here fails closed (see the fallback
// in requireOwnership below) instead of silently going unprotected.
export const RESOLVERS: Record<string, Resolver> = {
  '/clients': 'skip',
  '/clients/order': 'skip', // each person's own list order
  '/clients/:id': 'client',
  '/clients/:id/attribution-model': 'client',
  '/clients/:id/niche': 'client',
  '/clients/:id/margin': 'client',
  '/clients/:id/creative-performance': 'client',
  '/clients/:id/creative-performance/ads/:adId': 'client',
  '/clients/:id/share-link': 'client',
  '/clients/:id/utm-mismatches': 'client',
  '/clients/:id/budget-target': 'client',
  '/clients/:id/diagnostic-alerts': 'client',
  '/clients/:id/pre-launch': 'client',
  '/clients/:id/currency': 'client',
  '/clients/:id/report-schedule': 'client',
  '/clients/:id/branding': 'client',
  '/clients/:id/audit-log': 'client',
  '/account/audit-log': 'skip',
  '/clients/:id/identity-links': 'client',
  '/clients/:id/tracking-numbers': 'client',
  '/clients/:id/webhook-subscriptions': 'client',
  '/clients/:id/integrations': 'client',
  '/clients/:id/integrations/:platform': 'client',
  '/clients/:id/integrations/shopify': 'client',
  '/clients/:id/integrations/stripe': 'client',
  '/clients/:id/integrations/facebook-ads': 'client',
  '/clients/:id/integrations/google-ads': 'client',
  '/clients/:id/integrations/facebook-capi': 'client',
  '/clients/:id/integrations/bing-ads': 'client',
  '/clients/:id/integrations/twilio': 'client',
  '/clients/:id/integrations/alerts': 'client',
  '/clients/:id/integrations/paypal': 'client',
  '/clients/:id/integrations/square': 'client',
  '/clients/:id/integrations/gohighlevel': 'client',
  '/clients/:id/integrations/housecallpro': 'client',
  '/clients/:id/integrations/tiktok-ads': 'client',
  '/clients/:id/integrations/snapchat-ads': 'client',
  '/clients/:id/integrations/pinterest-ads': 'client',
  '/clients/:id/integrations/linkedin-ads': 'client',
  '/clients/:id/integrations/reddit-ads': 'client',
  '/clients/:id/integrations/customers-ai': 'client',
  '/clients/:id/integrations/klaviyo': 'client',
  '/clients/:id/integrations/judgeme': 'client',
  '/clients/:id/integrations/bigquery': 'client',
  '/clients/:id/integrations/tag-webhook/generate': 'client',
  '/clients/:id/reports/overview': 'client',
  '/clients/:id/reports/bof': 'client',
  '/clients/:id/reports/mof': 'client',
  '/clients/:id/reports/cart-products': 'client',
  '/clients/:id/reports/leads': 'client',
  '/clients/:id/reports/ltv': 'client',
  '/clients/:id/reports/funnel': 'client',
  '/clients/:id/reports/calls': 'client',
  '/clients/:id/reports/cohorts': 'client',
  '/clients/:id/reports/budget-pacing': 'client',
  '/clients/:id/reports/performance-flags': 'client',
  '/clients/:id/reports/email-sms': 'client',
  '/clients/:id/reports/forecast': 'client',
  '/clients/:id/reports/mmm': 'client',
  '/clients/:id/reports/mmm-scenario': 'client',
  '/clients/:id/reports/best-paths': 'client',
  '/clients/:id/notifications-summary': 'client',
  '/clients/:id/reports/markov-attribution': 'client',
  '/clients/:id/reports/invalid-traffic': 'client',
  '/clients/:id/reports/subscriptions': 'client',
  '/clients/:id/reports/buying-journey': 'client',
  '/clients/:id/reports/attribution-comparison': 'client',
  '/clients/:id/reports/attribution-model-comparison': 'client',
  '/clients/:id/reports/creative-roles': 'client',
  '/clients/:id/reports/journey-paths': 'client',
  '/clients/:id/reports/ad-breakdown': 'client',
  '/clients/:id/reports/orders': 'client',
  '/clients/:id/campaigns/:platform/:campaignName': 'client',
  '/clients/:id/campaigns/:platform/:campaignName/creatives/:creativeName': 'client',
  '/clients/:id/tags': 'client',
  '/clients/:id/leads/:email/tags': 'client',
  '/clients/:id/leads/:email/tags/:tagId': 'client',
  '/clients/:id/leads/:email/journey': 'client',
  '/clients/:id/custom-costs': 'client',
  '/clients/:id/audience-syncs': 'client',
  '/clients/:id/collaborators': 'client',
  '/clients/:id/collaborators/:userId': 'client',
  '/clients/:id/remarketing/candidates': 'client',
  '/clients/:id/pause-candidates': 'client',
  '/clients/:id/creative-testing': 'client',
  '/clients/:id/creative-testing/settings': 'client',
  '/clients/:id/creative-testing/preview': 'client',
  '/clients/:id/creative-testing/scoring': 'client',
  '/clients/:id/creative-testing/ad-health': 'client',
  '/clients/:id/creative-testing/own-campaigns': 'client',
  '/clients/:id/creative-testing/warm-audiences': 'client',
  '/clients/:id/setup': 'client',
  '/clients/:id/ica': 'client',
  '/clients/:id/ica/:runId/retry': 'client',
  '/clients/:id/ica/:runId/file/:kind': 'client',
  '/clients/:id/setup/recheck': 'client',
  '/clients/:id/slack-channels': 'client',
  '/clients/:id/setup/items/:key': 'client',
  '/clients/:id/incrementality-tests': 'client',
  '/clients/:id/creative-fatigue': 'client',
  '/clients/:id/tracking-health': 'client',
  '/clients/:id/creative-tags': 'client',
  '/clients/:id/creative-tags/generate': 'client',
  '/clients/:id/creative-tags/performance': 'client',
  '/clients/:id/budget-reallocations': 'client',
  '/clients/:id/recommendation-target': 'client',
  '/clients/:id/rule-settings': 'client',
  // Real costs per product (fix/costs). PATCH /costs is left off MUTATION_POLICY: admin, like /margin.
  '/clients/:id/costs': 'client',
  '/clients/:id/real-profit': 'client',
  // fix/costs-2: manual cost by title. PUT is left off MUTATION_POLICY: admin, like /costs.
  '/clients/:id/title-costs': 'client',
  '/clients/:id/targets': 'client',
  '/clients/:id/recommendation-outcomes': 'client',
  '/clients/:id/export': 'client',
  '/clients/:id/webhook-receipts': 'client',
  '/clients/:id/pace': 'client',
  '/clients/:id/revenue-goal': 'client',
  '/clients/:id/gcg-start-date': 'client',
  '/clients/:id/slack-update/preview': 'client',
  '/clients/:id/slack-update/test': 'client',
  '/clients/:id/geo-lift-tests': 'client',
  '/clients/:id/shopify-import': 'client',
  // Upload ads tab (2026-12-21): edit access only, like /kado-ad (the GETs check it in the handler).
  '/clients/:id/ad-uploads/form': 'client',
  '/clients/:id/ad-uploads/adsets': 'client',
  '/clients/:id/ad-uploads/files': 'client',
  '/clients/:id/ad-uploads/launch': 'client',
  '/clients/:id/ad-uploads/batches/:batchId': 'client',
  '/clients/:id/ad-uploads/settings': 'client',
  // Budgets card on the Campaigns page (2026-12-21).
  '/clients/:id/budgets': 'client',
  '/clients/:id/budgets/change': 'client',
  '/reports/agency-overview': 'skip',
  // Team page (agency level): handlers check admin themselves.
  '/team': 'skip',
  '/team/invites': 'skip',
  '/team/onboarding-channel': 'skip',
  '/team/allowlist': 'skip',
  '/team/invites/:inviteId': 'skip',
  '/team/invites/:inviteId/resend': 'skip',
  '/team/members/:userId': 'skip',
  '/team/access/:userId': 'skip',
  '/jobs/status': 'skip',
  '/uploads/logo': 'skip',

  '/webhook-subscriptions/:subId': (req) =>
    clientIdFrom('outbound_webhook_subscriptions', 'id', (req.params as { subId: string }).subId),
  '/custom-costs/:costId': (req) => clientIdFrom('custom_costs', 'id', (req.params as { costId: string }).costId),
  '/audience-syncs/:syncId/run': (req) =>
    clientIdFrom('audience_syncs', 'id', (req.params as { syncId: string }).syncId),
  '/calls/:id/qualified': (req) => clientIdFrom('calls', 'id', (req.params as { id: string }).id),
  '/calls/:id/qualification': (req) => clientIdFrom('calls', 'id', (req.params as { id: string }).id),
  '/remarketing/:id/approve': (req) => clientIdFrom('remarketing_candidates', 'id', (req.params as { id: string }).id),
  '/remarketing/:id/reject': (req) => clientIdFrom('remarketing_candidates', 'id', (req.params as { id: string }).id),
  '/remarketing/:id/dispatch': (req) => clientIdFrom('remarketing_candidates', 'id', (req.params as { id: string }).id),
  '/pause-candidates/:id/confirm': (req) => clientIdFrom('pause_candidates', 'id', (req.params as { id: string }).id),
  '/pause-candidates/:id/dismiss': (req) => clientIdFrom('pause_candidates', 'id', (req.params as { id: string }).id),
  '/incrementality-tests/:testId': (req) =>
    clientIdFrom('incrementality_tests', 'id', (req.params as { testId: string }).testId),
  '/geo-lift-tests/:testId': (req) =>
    clientIdFrom('geo_lift_tests', 'id', (req.params as { testId: string }).testId),
  '/creative-fatigue/:id/dismiss': (req) =>
    clientIdFrom('creative_fatigue_signals', 'id', (req.params as { id: string }).id),
  '/tracking-health/:id/dismiss': (req) =>
    clientIdFrom('tracking_health_signals', 'id', (req.params as { id: string }).id),
  '/budget-reallocations/:id/confirm': (req) =>
    clientIdFrom('budget_reallocation_suggestions', 'id', (req.params as { id: string }).id),
  '/budget-reallocations/:id/dismiss': (req) =>
    clientIdFrom('budget_reallocation_suggestions', 'id', (req.params as { id: string }).id),
  '/budget-reallocations/:id/side': (req) =>
    clientIdFrom('budget_reallocation_suggestions', 'id', (req.params as { id: string }).id),
  '/tags/:tagId': (req) => clientIdFrom('tags', 'id', (req.params as { tagId: string }).tagId),
}


// Stricter than hasClientAccess above — only the actual owner, never a collaborator.
// Route handlers call this themselves for the handful of actions collaborators
// shouldn't get: deleting the client outright, and managing who else has access.
export async function isClientOwner(clientId: string, userId: string): Promise<boolean> {
  const { rows } = await db.query('SELECT 1 FROM clients WHERE id = $1 AND owner_user_id = $2', [clientId, userId])
  return rows.length > 0
}

// Runs after authenticate() (req.userId is already set). Looks up this route's
// resolver by its registered path; a path with no entry here fails closed with a
// 500 rather than silently allowing the request through unscoped.
export async function requireOwnership(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const path = req.routeOptions.url
  const resolver = path ? RESOLVERS[path] : undefined

  if (resolver === undefined) {
    req.log.error(`No ownership resolver registered for route: ${path}`)
    return reply.code(500).send({ error: 'Server misconfiguration' })
  }
  if (resolver === 'skip') return

  const clientId = resolver === 'client' ? (req.params as { id: string }).id : await resolver(req)
  req.auditClientId = clientId

  // 2026-12-08: access is a role (lib/access.ts). No role = 404 as before; a
  // role too low for this change = 403 with a plain explanation.
  const role = clientId ? await getClientRole(clientId, req.userId!) : null
  if (!clientId || role === null) {
    return reply.code(404).send({ error: 'Not found' })
  }
  req.clientRole = role
  const need = neededFor(req.method, path!)
  if (!permits(role, need)) {
    return reply.code(403).send({ error: deniedMessage(role, need) })
  }
}
