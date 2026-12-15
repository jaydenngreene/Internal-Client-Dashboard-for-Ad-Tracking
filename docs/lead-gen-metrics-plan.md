# Lead gen metrics: plan (not built)

Written 2026-12-14 (SOP features, item 9). This is a plan only. Nothing here is built yet.

The Media Buying SOP judges lead gen and info offers on the client's real conversion event, and wants the full chain watched: leads, booked calls, show rate, close rate. It also wants **cost per showed call** next to cost per booked call. Kado has the first two links today. Show rate and close rate need new data from GoHighLevel (GHL).

## What Kado already has

| Metric | Where it comes from today |
|---|---|
| Leads | `leads` table (pixel opt-ins and lead webhooks), plus Meta's `platform_leads` on `ad_costs` |
| Booked calls | Meta's `platform_schedules` on `ad_costs`; GHL tags through `/webhooks/tags/:client_id` into `lead_tags` (for example a `booked` funnel-stage tag) |
| Phone calls | `calls` table (Twilio call tracking, transcription and scoring) |
| Good-lead tag | `creative_settings.quality_tag` (the GHL tag that marks a good lead) |
| Payments | GHL `charge` / `refund` through `/webhooks/gohighlevel/:client_id`, Stripe, Square, PayPal into `purchases` |

## What's missing

1. **Show rate** = calls that happened / calls booked.
2. **Close rate** = deals won / calls that happened.
3. **Cost per showed call** = ad spend / calls that happened.

GHL tags alone can't give these reliably: tags have no appointment time, no "no-show" state, and get removed or renamed per client.

## Plan

### 1. Appointments from GHL (show rate)

- New table `appointments`:
  - `id`, `client_id`, `ghl_appointment_id` (unique per client), `email`, `phone`, `calendar_id`, `calendar_name`
  - `starts_at` (timestamptz), `booked_at`
  - `status`: `booked`, `confirmed`, `showed`, `noshow`, `cancelled`, `rescheduled`
  - `status_changed_at`, `raw` (jsonb)
- New webhook route `/webhooks/gohighlevel/:client_id/appointments`, same shared-secret check as the payment route. The client's GHL workflow sends one call on "Appointment booked" and one on "Appointment status changed" (GHL's `showed` / `noshow` / `cancelled` statuses).
- Link to the visitor and the ad the same way purchases are linked: email first, then phone (`autoLinkByPhone`), so each appointment carries the ad, ad set and campaign of the lead.
- A call is "due" once `starts_at` has passed. Show rate counts only due appointments, so this week's future calls don't drag it down.

### 2. Close rate

Two sources, in order:

1. **GHL opportunity won.** Webhook `/webhooks/gohighlevel/:client_id/opportunities` on "Opportunity status changed". Store `opportunities` (`ghl_opportunity_id`, `email`, `pipeline`, `stage`, `status` won/lost/open, `value`, `status_changed_at`). Won = closed.
2. **Payment matched by email.** When there's no opportunity data, a showed appointment counts as closed when a `purchases` row for the same email lands within 30 days of the call (any processor). This is the fallback and is labelled as such.

### 3. Metrics and where they show

- `lib/metrics/leadGen.ts` (Agent 3's module family), ET days, per client, per campaign / ad set / ad:
  - leads, booked calls, due calls, showed, no-shows, closed
  - show rate, no-show rate, close rate
  - cost per lead, cost per booked call, **cost per showed call**, cost per close
- Morning brief and `/daily`: for `lead_gen`, `call` and `info_product` clients, the funnel line shows booked, showed and closed with the three costs.
- Weekly team update: the funnel table gets lead gen rows (lead to booked, show rate, close rate) and names the weakest step, like the ecommerce table.
- Rulebook: for these niches the decision event stays the client's chosen conversion (`creative_settings.conversion_event`). Cost per showed call is shown beside it, not used to judge, until we have a few weeks of data.

### 4. Alerts (SOP section 5, funnel signals)

- Show rate under 65% (no-show over 35%) on 10+ due calls in 7 days: "Fix before scaling" card with the show rate fixes from the Funnel Bottleneck Diagnosis SOP.
- Cheap leads, few booked calls (lead to booked under a per-client bar): lead quality or speed to lead.
- Many showed calls, few closes: framing, lead quality or closer issue.

Thresholds go into the rulebook settings so each client can tune them.

### 5. Setup per client

- Add the two GHL workflow webhooks (appointments, opportunities) with the client's shared secret.
- Pick which calendars count as sales calls (others ignored).
- Confirm the GHL statuses the client's team actually uses for showed and no-show.

## Open questions

- Do our lead gen clients mark `showed` / `noshow` in GHL consistently today? If not, the setup step includes a GHL habit change for their team.
- Which pipeline stage counts as "won" for clients with more than one pipeline?
- Housecall Pro clients (local services): jobs booked come from Housecall Pro, not GHL. Same tables, a second source.
