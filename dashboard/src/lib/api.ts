import { getToken, setToken, redirectToLogin, getTokenExpiryMs } from "./auth";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

const REFRESH_THRESHOLD_MS = 3 * 24 * 60 * 60 * 1000; // renew once under 3 days from expiry
let refreshInFlight = false;

// "Remember me" in practice: a session token is good for 30 days (see
// api/src/lib/auth.ts's signToken), but rather than letting an active user's
// login silently expire mid-use, every authenticated request opportunistically
// renews the token once it's down to its last few days — so anyone opening this
// dashboard at least once every few weeks is never forced back to /login, while a
// genuinely abandoned token still expires on schedule instead of living forever.
function maybeRefreshToken(token: string): void {
  if (refreshInFlight) return;
  const expiresAt = getTokenExpiryMs(token);
  if (expiresAt === null || expiresAt - Date.now() > REFRESH_THRESHOLD_MS) return;
  refreshInFlight = true;
  fetch(`${API_URL}/auth/refresh`, { method: "POST", headers: { Authorization: `Bearer ${token}` } })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (data?.token) setToken(data.token);
    })
    .catch(() => {})
    .finally(() => {
      refreshInFlight = false;
    });
}

// Drop-in replacement for fetch() — every call site in this file uses this instead
// so the auth token is attached automatically and a 401 (expired/invalid/missing
// token) bounces to /login in one place rather than needing every caller to check.
function apiRequest(input: string, init?: RequestInit): Promise<Response> {
  const token = getToken();
  const headers = new Headers(init?.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return fetch(input, { ...init, headers }).then((res) => {
    if (res.status === 401) redirectToLogin();
    else if (token) maybeRefreshToken(token);
    return res;
  });
}

export interface AuthUser {
  id: string;
  email: string;
  agency_name: string;
  agency_logo_url: string | null;
  email_verified: boolean;
  totp_enabled?: boolean;
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
}

// Step 55 — a login now returns either a real session directly, or (if the
// account has 2FA enabled) a short-lived mfaToken that only /auth/mfa/verify
// will accept, alongside a flag telling the UI to show the code-entry step.
export type LoginResult = { token: string; user: AuthUser } | { mfaRequired: true; mfaToken: string };

export async function login(email: string, password: string): Promise<LoginResult> {
  const res = await fetch(`${API_URL}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}));
    throw new Error(errorBody.error ?? `Request failed (${res.status})`);
  }
  return res.json();
}

export async function verifyMfaCode(mfaToken: string, code: string): Promise<{ token: string; user: AuthUser }> {
  const res = await fetch(`${API_URL}/auth/mfa/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mfaToken, code }),
  });
  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}));
    throw new Error(errorBody.error ?? `Request failed (${res.status})`);
  }
  return res.json();
}

export interface MfaSetupResponse {
  secret: string;
  qrCodeDataUrl: string;
}

export function startMfaSetup(): Promise<MfaSetupResponse> {
  return apiRequest(`${API_URL}/auth/mfa/setup`, { method: "POST" }).then(async (res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function confirmMfaSetup(code: string): Promise<{ enabled: boolean; backupCodes: string[] }> {
  return apiRequest(`${API_URL}/auth/mfa/confirm`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  }).then(async (res) => {
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
    return body;
  });
}

export function disableMfa(password: string): Promise<{ enabled: boolean }> {
  return apiRequest(`${API_URL}/auth/mfa/disable`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  }).then(async (res) => {
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
    return body;
  });
}

async function publicPost(path: string, body: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error as string) ?? `Request failed (${res.status})`);
  return data;
}

export const forgotPassword = (email: string) => publicPost("/auth/forgot-password", { email });
export const resetPassword = (token: string, newPassword: string) =>
  publicPost("/auth/reset-password", { token, new_password: newPassword });
export const verifyEmail = (token: string) => publicPost("/auth/verify-email", { token });

export function resendVerificationEmail(): Promise<void> {
  return apiRequest(`${API_URL}/auth/resend-verification`, { method: "POST" }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
  });
}

export function getMe(): Promise<AuthUser> {
  return apiRequest(`${API_URL}/auth/me`).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function updateMe(body: {
  agency_name?: string;
  email?: string;
  agency_logo_url?: string | null;
  first_name?: string;
  last_name?: string;
  username?: string | null;
}): Promise<AuthUser> {
  return apiRequest(`${API_URL}/auth/me`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (res) => {
    if (!res.ok) {
      const errorBody = await res.json().catch(() => ({}));
      throw new Error(errorBody.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

// Uploads a logo image from the user's own device (agency branding, client
// branding) — returns a URL on this API's own /uploads/:id route, which then
// gets saved into whichever brand_logo_url-style field needs it. Alongside,
// not replacing, the existing "paste a URL you host yourself" option.
export function uploadLogo(file: File): Promise<{ url: string }> {
  const formData = new FormData();
  formData.append("file", file);
  return apiRequest(`${API_URL}/uploads/logo`, { method: "POST", body: formData }).then(async (res) => {
    if (!res.ok) {
      const errorBody = await res.json().catch(() => ({}));
      throw new Error(errorBody.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export function updatePassword(body: { current_password: string; new_password: string }): Promise<void> {
  return apiRequest(`${API_URL}/auth/password`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (res) => {
    if (!res.ok) {
      const errorBody = await res.json().catch(() => ({}));
      throw new Error(errorBody.error ?? `Request failed (${res.status})`);
    }
  });
}

export function deleteAccount(): Promise<void> {
  return apiRequest(`${API_URL}/auth/me`, { method: "DELETE" }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
  });
}

export interface JobRun {
  job_name: string;
  status: "success" | "failure";
  error: string | null;
  started_at: string;
  finished_at: string;
}

export function getJobStatus(): Promise<JobRun[]> {
  return fetchJson<JobRun[]>("/jobs/status");
}

export type Niche = "ecommerce" | "call" | "lead_gen" | "saas" | "info_product" | "other";

export interface Client {
  id: string;
  name: string;
  pixel_key: string;
  timezone: string;
  attribution_model: "first_click" | "last_click" | "linear" | "time_decay" | "u_shaped";
  niche: Niche;
  created_at: string;
  // True-profit inputs (Step 31) — % of revenue for cogs/payment_fee, flat $ per
  // order for fulfillment. All null until a client's Settings page configures them,
  // in which case every report's "profit" tile falls back to ad-cost-only profit.
  cogs_percent: number | null;
  payment_fee_percent: number | null;
  fulfillment_cost_flat: number | null;
  // 2026-12-04 — optional manual targets every recommendation is judged
  // against; when both are null, break-even ROAS from the margins above is used.
  target_roas: number | string | null;
  target_cpa: number | string | null;
  // Step 40 — null until Settings generates one; regenerating overwrites/revokes
  // the previous link.
  public_share_token: string | null;
  // Step 43 — account-wide, not per-campaign, matching this app's existing
  // "one number per client" simplicity (same level as the margin fields above).
  monthly_budget_target: number | null;
  // 2026-12-16: $X/day the monthly budget is worked out from (null = typed as a monthly figure).
  daily_budget_target?: number | string | null;
  monthly_revenue_goal?: number | string | null;
  // 2026-12-10: the day GCG started with this client (YYYY-MM-DD, or an ISO
  // timestamp from the API). Only orders from then count toward the agency's
  // "revenue since GCG" total.
  gcg_start_date?: string | null;
  // Step 48 — the client's reporting/base currency; ad spend and purchase
  // revenue in a different currency are converted to this at ingestion.
  currency: string;
  // Step 57 — opt-in periodic report email, sent to the owning user's address.
  report_schedule_frequency: "none" | "weekly" | "monthly";
  // 2026-12-11: diagnostic alerts + warm campaign monitor in the team Slack
  // channel (fatigue, CPM jumps, Learning Limited, weak hooks). On by default.
  diagnostic_alerts?: boolean;
  // 2026-12-14: pre-launch brand. Tracking alerts are muted while there's no
  // ad spend in the last 7 days (api lib/prelaunch.ts).
  pre_launch?: boolean;
  // Step 58 — white-label branding shown on the public share link (Step 40).
  brand_logo_url: string | null;
  brand_accent_color: string | null;
  // False for a client shared with this login rather than owned by it (migration
  // 028) — gates owner-only UI (collaborator management, delete) client-side; the
  // backend enforces the same restriction independently, this is just so the
  // dashboard doesn't show controls that would 403.
  is_owner: boolean;
  // 2026-12-08: the logged-in person's role on this client.
  my_role?: EffectiveRole | null;
}

// Which funnel-stage metrics matter depends on what the client is actually selling.
// A call/lead_gen/saas/info_product business is optimizing for cost per lead
// (info products: leads who book a call, then buy; moved here 2026-12-26);
// ecommerce/other are optimizing for cost per purchase and order value.
const LEAD_GOAL_NICHES: Niche[] = ["call", "lead_gen", "saas", "info_product"];

export function campaignGoalForNiche(niche: Niche): "leads" | "sales" {
  return LEAD_GOAL_NICHES.includes(niche) ? "leads" : "sales";
}

export const NICHES: Niche[] = ["ecommerce", "call", "lead_gen", "saas", "info_product", "other"];

// Add Client wizard — ports the scripts/setup-*.ts CLI wizards into the dashboard.
// Every one of these calls an endpoint that already existed for the CLI scripts;
// no backend changes needed, this is purely a new frontend surface on top of them.
export function createClient(input: { name: string; niche: Niche; timezone?: string }): Promise<Client> {
  return apiRequest(`${API_URL}/clients`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export type ProcessorPlatform = "shopify" | "stripe" | "paypal" | "square" | "gohighlevel";

function postIntegration(clientId: string, platform: string, body: Record<string, unknown>): Promise<unknown> {
  return apiRequest(`${API_URL}/clients/${clientId}/integrations/${platform}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (res) => {
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

// Generic version of the above for Settings — every ad-platform/CRM integration
// (17 of them) already shares the same upsertIntegration() shape on the backend,
// so one function covers all of them instead of a bespoke wrapper per platform.
export const saveIntegration = postIntegration;

// 2026-07-25 — first real need was a client running Shopify's own official
// Facebook & Instagram app (its own separate pixel + Conversions API), where
// this app's own facebook_capi integration double-reports every purchase to
// Meta since the two systems can't share an event id to de-dupe against each
// other. Generic like saveIntegration above, not facebook-capi-specific.
export function deleteIntegration(clientId: string, platform: string): Promise<void> {
  return apiRequest(`${API_URL}/clients/${clientId}/integrations/${platform}`, { method: "DELETE" }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
  });
}

export interface IntegrationSummary {
  platform: string;
  created_at: string;
  config: Record<string, unknown>;
}

export function getIntegrations(clientId: string): Promise<IntegrationSummary[]> {
  return apiRequest(`${API_URL}/clients/${clientId}/integrations`).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export interface ShopifyImportResult {
  ordersInFile: number;
  imported: number;
  skipped: number;
  refundsApplied: number;
  errors: string[];
}

// No Content-Type header set deliberately — the browser fills in
// "multipart/form-data; boundary=..." itself from the FormData body, and setting
// it manually strips the boundary the server needs to actually parse the parts.
export function importShopifyOrders(clientId: string, file: File): Promise<ShopifyImportResult> {
  const formData = new FormData();
  formData.append("file", file);
  return apiRequest(`${API_URL}/clients/${clientId}/shopify-import`, {
    method: "POST",
    body: formData,
  }).then(async (res) => {
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
    return body;
  });
}

export function updateClientName(clientId: string, name: string): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function updateClientNiche(clientId: string, niche: Niche): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/niche`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ niche }),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function updateAttributionModel(
  clientId: string,
  attribution_model: Client["attribution_model"]
): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/attribution-model`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ attribution_model }),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function updateClientMargin(
  clientId: string,
  margin: { cogs_percent: number | null; payment_fee_percent: number | null; fulfillment_cost_flat: number | null }
): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/margin`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(margin),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export function updateClientCurrency(clientId: string, currency: string): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/currency`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ currency }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export function updateDiagnosticAlerts(clientId: string, diagnostic_alerts: boolean): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/diagnostic-alerts`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ diagnostic_alerts }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export function updatePreLaunch(clientId: string, pre_launch: boolean): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/pre-launch`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pre_launch }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export function updateReportSchedule(
  clientId: string,
  report_schedule_frequency: Client["report_schedule_frequency"]
): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/report-schedule`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ report_schedule_frequency }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export function updateClientBranding(
  clientId: string,
  branding: { brand_logo_url?: string | null; brand_accent_color?: string | null }
): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/branding`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(branding),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export function updateBudgetTarget(clientId: string, monthly_budget_target: number | null): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/budget-target`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ monthly_budget_target }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export interface DailyBudgetMath {
  month: string;
  daily: number;
  spentBeforeToday: number;
  daysLeft: number;
  daysInMonth: number;
  monthly: number;
  explanation: string;
}

async function jsonOrThrow<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `Request failed (${res.status})`);
  }
  return res.json();
}

/** What a daily budget makes this month's budget. Saves nothing. */
export function previewDailyBudget(clientId: string, daily: number): Promise<DailyBudgetMath> {
  return apiRequest(`${API_URL}/clients/${clientId}/daily-budget/preview?daily=${encodeURIComponent(daily)}`).then((r) => jsonOrThrow<DailyBudgetMath>(r));
}

export function updateDailyBudget(clientId: string, daily_budget: number | null): Promise<{ client: Client; explanation: string | null }> {
  return apiRequest(`${API_URL}/clients/${clientId}/daily-budget`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ daily_budget }),
  }).then((r) => jsonOrThrow(r));
}

// Turn campaigns, ad sets and ads on or off (2026-12-17). Read live from Meta.
export type MetaLevel = "campaign" | "adset" | "ad";
export type MetaOnOff = "ACTIVE" | "PAUSED";
export interface MetaObject { id: string; name: string; status: MetaOnOff; effective: string }
export interface MetaAdsetNode extends MetaObject { ads: MetaObject[] }
export interface MetaCampaignNode extends MetaObject { adsets: MetaAdsetNode[] }

export function getMetaObjects(clientId: string): Promise<{ connected: boolean; campaigns: MetaCampaignNode[] }> {
  return apiRequest(`${API_URL}/clients/${clientId}/meta-objects`).then((r) => jsonOrThrow(r));
}

export function setMetaStatus(clientId: string, objectId: string, level: MetaLevel, status: MetaOnOff): Promise<{ id: string; name: string; status: MetaOnOff; changed: boolean }> {
  return apiRequest(`${API_URL}/clients/${clientId}/meta-status`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ objectId, level, status }),
  }).then((r) => jsonOrThrow(r));
}

// Products page and Overview's Top products card (2026-12-20). Shopify order
// lines; sales are after discounts, gift cards and refunded orders left out.
export type ProductCostBasis = "real" | "partly_cogs_pct" | "cogs_pct" | "unknown";
export interface ProductRow {
  key: string;
  title: string;
  units: number;
  orders: number;
  sales: number;
  productCost: number | null;
  profitAfterCost: number | null;
  shareOfSales: number;
  costBasis: ProductCostBasis;
}
export interface RecentSale {
  purchasedAt: string;
  when: string;
  title: string;
  variantTitle: string | null;
  quantity: number;
  sales: number;
  source: { platform: string; campaignName: string | null; adName: string | null; matchLevel: string } | null;
}
export interface ProductsReport {
  shopify: boolean;
  from: string;
  to: string;
  totals: { units: number; orders: number; sales: number; products: number };
  top: ProductRow[];
  recent: RecentSale[];
}

export function getProducts(clientId: string, range?: DateRange): Promise<ProductsReport> {
  return apiRequest(`${API_URL}/clients/${clientId}/products${rangeQuery(range)}`).then((r) => jsonOrThrow(r));
}

// Performance spike flags (api lib/spikeFlags.ts): CPA up, ROAS down or CPM
// up far outside the client's own last 14 days. Read only, from stored data.
export interface PerformanceFlag {
  metric: "sales" | "cpa" | "roas" | "cpm";
  kind: "spike" | "pattern";
  windowLabel: string;
  current: number;
  normal: number;
  changePct: number;
  driver: "cpm" | "ctr" | "cvr" | "aov" | null;
  trackingSuspect: boolean;
  headline: string;
  line: string;
}

export interface PerformanceFlagsReport {
  asOf: string | null;
  flags: PerformanceFlag[];
}

export function getPerformanceFlags(clientId: string): Promise<PerformanceFlagsReport> {
  return fetchJson<PerformanceFlagsReport>(`/clients/${clientId}/reports/performance-flags`);
}

export interface BudgetPacingReport {
  month: string;
  daysInMonth: number;
  dayOfMonth: number;
  target: number | null;
  spendToDate: number;
  expectedSpendToDate: number | null;
  projectedMonthEndSpend: number;
  paceStatus: "over" | "under" | "on_track" | null;
}

export function getBudgetPacing(clientId: string): Promise<BudgetPacingReport> {
  return fetchJson<BudgetPacingReport>(`/clients/${clientId}/reports/budget-pacing`);
}

// Step 49 — revenue/ROAS/CAC forecasting via a simple linear trend over the
// trailing 60 days, deliberately not a real time-series model.
export interface ForecastWindow {
  days: number;
  projectedRevenue: number;
  projectedCost: number;
  projectedRoas: number | null;
  projectedNewCustomers: number;
  projectedCac: number | null;
}

export interface ForecastReport {
  lookbackDays: number;
  from: string;
  to: string;
  forecast7d: ForecastWindow;
  forecast30d: ForecastWindow;
}

export function getForecast(clientId: string): Promise<ForecastReport> {
  return fetchJson<ForecastReport>(`/clients/${clientId}/reports/forecast`);
}

// Powers the header bar's notification bell - counts across the four advisory
// signals this app already has (Pause Candidates, Creative Fatigue, Tracking
// Health, Budget Reallocation) instead of a generic notifications inbox, since
// each already has its own dedicated review page this just points at.
export interface NotificationsSummary {
  pauseCandidates: number;
  creativeFatigue: number;
  trackingHealth: number;
  budgetReallocation: number;
  total: number;
}

export function getNotificationsSummary(clientId: string): Promise<NotificationsSummary> {
  return fetchJson<NotificationsSummary>(`/clients/${clientId}/notifications-summary`);
}

// Named, curated "best path" callouts (Rockerbox's Marketing Paths pattern) -
// built from this client's own attribution history, see api/src/lib/bestPaths.ts
// for the full methodology and why it's honest across every attribution model.
export interface BestPaths {
  bestRevenuePath: { path: string; revenue: number; conversions: number } | null;
  fastestPath: { path: string; avgDaysToConvert: number; conversions: number } | null;
  reason: string | null;
}

export function getBestPaths(clientId: string, range: DateRange): Promise<BestPaths> {
  return fetchJson<BestPaths>(`/clients/${clientId}/reports/best-paths${rangeQuery(range)}`);
}

// Step 45 — time-based pause/holdout incrementality testing. The user manually
// pauses the campaign in their ad platform for the test window; this app only
// defines the test and computes the before/after analysis.
export interface IncrementalityTest {
  id: string;
  client_id: string;
  platform: string;
  campaign_name: string;
  pre_period_days: number;
  pause_start: string;
  pause_end: string;
  created_at: string;
}

export interface IncrementalityResult {
  status: "pending" | "running" | "completed";
  preperiodDailyTotalRevenue: number;
  preperiodDailyCampaignAttributedRevenue: number;
  projectedBaselineTotalRevenue: number | null;
  actualTotalRevenueDuringPause: number | null;
  incrementalRevenueEstimate: number | null;
  incrementalityRatio: number | null;
}

export interface IncrementalityTestWithResult {
  test: IncrementalityTest;
  result: IncrementalityResult;
}

// Step 46 — email/SMS marketing attribution via Klaviyo's own campaign reporting.
export interface EmailCampaignRow {
  campaignId: string;
  campaignName: string;
  channel: "email" | "sms";
  recipients: number;
  opens: number;
  clicks: number;
  revenue: number;
  orders: number;
  openRate: number | null;
  clickRate: number | null;
  revenuePerRecipient: number | null;
}

export interface EmailSmsReport {
  campaigns: EmailCampaignRow[];
  totals: { recipients: number; revenue: number; orders: number };
}

export function getEmailSmsReport(clientId: string): Promise<EmailSmsReport> {
  return fetchJson<EmailSmsReport>(`/clients/${clientId}/reports/email-sms`);
}

// Step 47 — creative fatigue: a declining-CTR-trend signal, advisory only (no
// confirm-and-pause action like pause candidates have).
export type FatigueStatus = "active" | "dismissed";

export interface FatigueMetricTrend {
  recentShort: number | null;
  priorShort: number | null;
  recentLong: number | null;
  priorLong: number | null;
  triggered: boolean;
}

export interface CreativeFatigueSignal {
  id: string;
  client_id: string;
  platform: string;
  ad_id: string;
  ad_name: string | null;
  campaign_name: string | null;
  // recent_ctr/prior_ctr/decline_pct are legacy column names (predate the
  // multi-metric rebuild) — since the 2026-07-28 review fix they hold
  // whichever metric actually triggered the flag, not always CTR.
  // primary_metric says which; null on rows from before that fix.
  recent_ctr: number;
  prior_ctr: number;
  decline_pct: number;
  primary_metric: "roas" | "cpa" | "ctr" | null;
  status: FatigueStatus;
  created_at: string;
  resolved_at: string | null;
  // Phase 1 guardrails (2026-07-27) — the gate this signal cleared, and the
  // full multi-metric/multi-window breakdown that triggered it.
  days_live: number | null;
  confidence: "low" | "medium" | "high" | null;
  gate_opened_by: "days_live" | "spend" | null;
  cost_per_purchase_basis: number | null;
  spend_threshold: number | null;
  spend: number | null;
  metrics_triggered: Record<"roas" | "ctr" | "cpa" | "cpm" | "frequency", FatigueMetricTrend> | null;
}

export function getCreativeFatigueSignals(
  clientId: string,
  status: FatigueStatus = "active"
): Promise<CreativeFatigueSignal[]> {
  return fetchJson<CreativeFatigueSignal[]>(`/clients/${clientId}/creative-fatigue${rangeQuery(undefined, { status })}`);
}

export function dismissCreativeFatigueSignal(id: string): Promise<CreativeFatigueSignal> {
  return mutateJson<CreativeFatigueSignal>(`/creative-fatigue/${id}/dismiss`, "PATCH");
}

// Tracking/pixel health — watches the data pipeline itself (silent pixel, a
// traffic collapse, a platform's ad spend with no matching sessions), distinct
// from creative fatigue's performance-trend signal. Same active/dismissed,
// advisory-only shape.
export interface TrackingHealthSignal {
  id: string;
  client_id: string;
  signal_type: "pixel_silent" | "traffic_drop" | "platform_orphaned_spend";
  platform: string | null;
  severity: "warning" | "critical";
  message: string;
  status: FatigueStatus;
  created_at: string;
  resolved_at: string | null;
}

export function getTrackingHealthSignals(
  clientId: string,
  status: FatigueStatus = "active"
): Promise<TrackingHealthSignal[]> {
  return fetchJson<TrackingHealthSignal[]>(`/clients/${clientId}/tracking-health${rangeQuery(undefined, { status })}`);
}

export function dismissTrackingHealthSignal(id: string): Promise<TrackingHealthSignal> {
  return mutateJson<TrackingHealthSignal>(`/tracking-health/${id}/dismiss`, "PATCH");
}

// AI creative tagging — classifies a creative's ad copy into hook type/angle/tone
// (text-based, not computer-vision image analysis), plus the performance
// correlation view answering "what KIND of creative wins." On-demand+cached, same
// convention as AI Insights.
export interface CreativeTags {
  hook_type: string;
  angle: string;
  tone: string;
  format: string;
  error: string | null;
  generated_at: string;
}

export function getCreativeTags(clientId: string, platform: string, adName: string): Promise<CreativeTags | null> {
  return fetchJson<CreativeTags | null>(
    `/clients/${clientId}/creative-tags${rangeQuery(undefined, { platform, adName })}`
  );
}

export function generateCreativeTagsFor(
  clientId: string,
  platform: string,
  adName: string
): Promise<{ hookType: string; angle: string; tone: string; format: string }> {
  return apiRequest(`${API_URL}/clients/${clientId}/creative-tags/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ platform, adName }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(body?.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export interface CreativeTagPerformanceRow {
  dimension: "hook_type" | "angle" | "tone";
  value: string;
  creativeCount: number;
  totalSpend: number;
  totalRevenue: number;
  avgRoas: number | null;
}

export function getCreativeTagPerformance(clientId: string): Promise<CreativeTagPerformanceRow[]> {
  return fetchJson<CreativeTagPerformanceRow[]>(`/clients/${clientId}/creative-tags/performance`);
}

// Step 50 — confirm-first budget reallocation suggestions.
export type BudgetReallocationStatus = "pending" | "confirmed" | "dismissed" | "failed" | "expired";

export type OutcomeVerdict = "helped" | "hurt" | "neutral";

// Fields shared by pause + budget rows: the outcome of a confirmed
// recommendation, measured 7 days before vs 7 days after (null until then).
interface OutcomeFields {
  outcome_verdict: OutcomeVerdict | null;
  outcome_pre_profit: number | null;
  outcome_post_profit: number | null;
  outcome_evaluated_at: string | null;
}

// 2026-12-04 rebuild: 'increase'/'decrease' on one budget-owning object
// (campaign for CBO, ad set for ABO). Legacy 'shift' rows pair two campaigns.
// from_campaign_id/to_campaign_id hold the owning object's id (campaign or ad
// set, per `level`); the unused side is null for increase/decrease.
export interface BudgetReallocationSuggestion extends OutcomeFields {
  id: string;
  client_id: string;
  platform: string;
  kind: "shift" | "increase" | "decrease" | "pair";
  level: "campaign" | "adset";
  /** Pairs: each ad set's budget when suggested, Kado's suggested cut, and what was done per side. */
  from_daily_budget?: number | null;
  to_daily_budget?: number | null;
  from_step_percent?: number | null;
  from_decision?: string | null;
  to_decision?: string | null;
  from_campaign_id: string | null;
  from_campaign_name: string | null;
  from_roas: number | null;
  from_parent_name: string | null;
  from_spend: number | null;
  to_campaign_id: string | null;
  to_campaign_name: string | null;
  to_roas: number | null;
  to_parent_name: string | null;
  to_spend: number | null;
  suggested_shift_amount: number;
  current_daily_budget: number | null;
  suggested_daily_budget: number | null;
  step_percent: number | null;
  target_roas: number | null;
  target_source: TargetSource | null;
  confidence: "medium" | "high" | null;
  reasoning: string;
  status: BudgetReallocationStatus;
  error: string | null;
  created_at: string;
  updated_at: string | null;
  resolved_at: string | null;
}

export function getBudgetReallocations(
  clientId: string,
  status: BudgetReallocationStatus = "pending"
): Promise<BudgetReallocationSuggestion[]> {
  return fetchJson<BudgetReallocationSuggestion[]>(`/clients/${clientId}/budget-reallocations${rangeQuery(undefined, { status })}`);
}

export function dismissBudgetReallocation(id: string): Promise<BudgetReallocationSuggestion> {
  return mutateJson<BudgetReallocationSuggestion>(`/budget-reallocations/${id}/dismiss`, "PATCH");
}

// Bespoke (not mutateJson), same reasoning as confirmPauseCandidate — a failed
// execution still returns a real body (the suggestion marked 'failed', with the
// actual platform error) on a non-2xx status.
export function confirmBudgetReallocation(id: string): Promise<BudgetReallocationSuggestion> {
  return apiRequest(`${API_URL}/budget-reallocations/${id}/confirm`, { method: "POST" }).then(async (res) => {
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
    return body;
  });
}

// Step 52 — Media Mix Modeling via a straightforward multiple linear regression
// (not Bayesian MMM+ with adstock/saturation curves). rSquared/sampleSizeDays are
// always shown alongside the coefficients so a low-confidence fit is visible.
export interface MmmChannel {
  platform: string;
  coefficientPerDollar: number;
  avgDailySpend: number;
}

export interface MmmResult {
  available: boolean;
  reason?: string;
  sampleSizeDays?: number;
  rSquared?: number;
  intercept?: number;
  channels?: MmmChannel[];
}

export function getMmm(clientId: string): Promise<MmmResult> {
  return fetchJson<MmmResult>(`/clients/${clientId}/reports/mmm`);
}

// Saturation-curve budget scenario simulator — a separate fit (ln(1+spend), not
// raw spend) from the linear MMM above, so moving budget between platforms
// reflects diminishing returns instead of a naive straight-line projection. See
// api/src/lib/mmmScenario.ts for the full methodology.
export interface MmmScenarioChannel {
  platform: string;
  currentDailySpend: number;
  scenarioDailySpend: number;
  saturationCoefficient: number;
}

export interface MmmScenarioResult {
  available: boolean;
  reason?: string;
  rSquared?: number;
  sampleSizeDays?: number;
  currentProjectedDailyRevenue?: number;
  scenarioProjectedDailyRevenue?: number;
  projectedDailyRevenueDelta?: number;
  channels?: MmmScenarioChannel[];
}

export function getMmmScenario(
  clientId: string,
  adjustments: { platform: string; spendDelta: number }[]
): Promise<MmmScenarioResult> {
  return apiRequest(`${API_URL}/clients/${clientId}/reports/mmm-scenario`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ adjustments }),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

// Step 59 — data-driven ("algorithmic") attribution via a Markov chain removal-
// effect model — a channel-level comparison view, computed over the account's
// aggregate history, deliberately separate from whichever rule-based model
// actually drives the revenue numbers shown everywhere else in the dashboard.
export interface MarkovChannelResult {
  channel: string;
  touchpoints: number;
  removalEffect: number;
  creditShare: number;
  attributedRevenue: number;
}

export interface MarkovAttributionResult {
  available: boolean;
  reason?: string;
  from?: string;
  to?: string;
  totalConversionProbability?: number;
  visitorsAnalyzed?: number;
  totalRevenue?: number;
  channels?: MarkovChannelResult[];
}

export function getMarkovAttribution(clientId: string, range?: DateRange): Promise<MarkovAttributionResult> {
  return fetchJson<MarkovAttributionResult>(`/clients/${clientId}/reports/markov-attribution${rangeQuery(range)}`);
}

// Step 56 — invalid-traffic visibility, advisory only.
export interface InvalidTrafficReport {
  from: string;
  to: string;
  totalSessions: number;
  suspectedBotSessions: number;
  suspectedBotRate: number | null;
  topReasons: { reason: string; count: number }[];
}

export function getInvalidTraffic(clientId: string, range?: DateRange): Promise<InvalidTrafficReport> {
  return fetchJson<InvalidTrafficReport>(`/clients/${clientId}/reports/invalid-traffic${rangeQuery(range)}`);
}

// Step 53 — true geo-lift/holdout testing via difference-in-differences. The
// user excludes holdout_regions from the campaign's own ad-platform targeting;
// this app only defines the test and runs the DiD analysis.
export interface GeoLiftTest {
  id: string;
  client_id: string;
  platform: string;
  campaign_name: string;
  holdout_regions: string[];
  pre_period_days: number;
  test_start: string;
  test_end: string;
  created_at: string;
}

export interface GeoLiftResult {
  status: "pending" | "running" | "completed";
  preHoldoutRevenuePerSession: number;
  preTreatmentRevenuePerSession: number;
  duringHoldoutRevenuePerSession: number | null;
  duringTreatmentRevenuePerSession: number | null;
  didEstimate: number | null;
  holdoutSessions: number;
  treatmentSessions: number;
}

export interface GeoLiftTestWithResult {
  test: GeoLiftTest;
  result: GeoLiftResult;
}

export function getGeoLiftTests(clientId: string): Promise<GeoLiftTestWithResult[]> {
  return fetchJson<GeoLiftTestWithResult[]>(`/clients/${clientId}/geo-lift-tests`);
}

export function createGeoLiftTest(
  clientId: string,
  body: { platform: string; campaignName: string; holdoutRegions: string[]; testStart: string; testEnd: string; prePeriodDays?: number }
): Promise<GeoLiftTestWithResult> {
  return apiRequest(`${API_URL}/clients/${clientId}/geo-lift-tests`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (res) => {
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export function deleteGeoLiftTest(testId: string): Promise<void> {
  return apiRequest(`${API_URL}/geo-lift-tests/${testId}`, { method: "DELETE" }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
  });
}

// Step 54 — audit log. Generic (route + method + status), populated by a shared
// onResponse hook rather than a bespoke row shape per action type.
export interface AuditLogEntry {
  id: string;
  method: string;
  route: string;
  status_code: number;
  details: string | null;
  ip: string | null;
  created_at: string;
  user_email: string | null;
  user_name?: string | null;
  client_name?: string | null;
}

export function getClientAuditLog(clientId: string): Promise<AuditLogEntry[]> {
  return fetchJson<AuditLogEntry[]>(`/clients/${clientId}/audit-log`);
}

export function getAccountAuditLog(): Promise<AuditLogEntry[]> {
  return fetchJson<AuditLogEntry[]>(`/account/audit-log`);
}

export function getIncrementalityTests(clientId: string): Promise<IncrementalityTestWithResult[]> {
  return fetchJson<IncrementalityTestWithResult[]>(`/clients/${clientId}/incrementality-tests`);
}

export function createIncrementalityTest(
  clientId: string,
  body: { platform: string; campaignName: string; pauseStart: string; pauseEnd: string; prePeriodDays?: number }
): Promise<IncrementalityTestWithResult> {
  return apiRequest(`${API_URL}/clients/${clientId}/incrementality-tests`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (res) => {
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export function deleteIncrementalityTest(testId: string): Promise<void> {
  return apiRequest(`${API_URL}/incrementality-tests/${testId}`, { method: "DELETE" }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
  });
}

export function generateShareLink(clientId: string): Promise<Client> {
  return mutateJson<Client>(`/clients/${clientId}/share-link`, "POST");
}

export function revokeShareLink(clientId: string): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/share-link`, { method: "DELETE" }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

// Step 40 — the public share report itself needs no auth header (the token IS
// the credential), so this deliberately does NOT go through apiRequest()'s
// Authorization-header-attaching wrapper the way every other call in this file does.
export interface PublicShareOverview {
  clientName: string;
  brandLogoUrl: string | null;
  brandAccentColor: string | null;
  from: string;
  to: string;
  cost: number; // ad spend (ad platforms only)
  revenue: number; // store sales, refunds excluded
  roas: number | null; // return on ad spend: sales / ad spend
  orders: number;
  series: { date: string; cost: number; revenue: number }[];
}

// Step 41 — likely-typo UTM naming mismatches.
export interface UtmMismatch {
  sessionCampaign: string;
  platform: string;
  closestAdCostsCampaign: string;
  editDistance: number;
}

export function getUtmMismatches(clientId: string): Promise<UtmMismatch[]> {
  return fetchJson<UtmMismatch[]>(`/clients/${clientId}/utm-mismatches`);
}

export function getPublicShareOverview(token: string): Promise<PublicShareOverview> {
  return fetch(`${API_URL}/public/share/${token}/overview`).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export function deleteClient(clientId: string): Promise<void> {
  return apiRequest(`${API_URL}/clients/${clientId}`, { method: "DELETE" }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
  });
}

// ---------- Team & roles (2026-12-08) ----------
export type Role = "admin" | "account_lead" | "media_buyer" | "creative_strategist" | "viewer";
export type EffectiveRole = Role | "owner";

export const ROLE_OPTIONS: { value: Role; label: string; description: string }[] = [
  { value: "admin", label: "Admin", description: "Everything, including settings and inviting people." },
  { value: "account_lead", label: "Account lead", description: "Everything a media buyer can do, plus adding and removing people on the clients they're on." },
  { value: "media_buyer", label: "Media buyer", description: "All data. Can confirm pauses and budget changes, edit targets, goals and costs." },
  { value: "creative_strategist", label: "Creative strategist", description: "All data. Can manage creative tags and fatigue. Can't touch ad accounts or settings." },
  { value: "viewer", label: "Viewer", description: "Sees everything, changes nothing." },
];

export const ROLE_LABEL: Record<EffectiveRole, string> = {
  owner: "Owner",
  admin: "Admin",
  account_lead: "Account lead",
  media_buyer: "Media buyer",
  creative_strategist: "Creative strategist",
  viewer: "Viewer",
};

const ROLE_RANK: Record<EffectiveRole, number> = { viewer: 0, creative_strategist: 1, media_buyer: 2, account_lead: 3, admin: 4, owner: 5 };
export function roleAtLeast(role: EffectiveRole | null | undefined, needed: EffectiveRole): boolean {
  return !!role && ROLE_RANK[role] >= ROLE_RANK[needed];
}

// Mirrors canManageRole in api/src/lib/access.ts: admins and the owner manage
// anyone but the owner; account leads (2026-12-11) manage roles up to their own.
export function canManageRole(actor: EffectiveRole | null | undefined, target: EffectiveRole): boolean {
  if (!actor || target === "owner") return false;
  if (roleAtLeast(actor, "admin")) return true;
  return actor === "account_lead" && ROLE_RANK[target] <= ROLE_RANK.account_lead;
}

async function sendJson<T>(path: string, method: string, body?: unknown): Promise<T> {
  const res = await apiRequest(`${API_URL}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error ?? `Request failed (${res.status})`);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}

// People with access to one client: the owner, agency-wide team members
// (source "team"), and people added to just this client (source "client").
export interface Collaborator {
  user_id: string;
  email: string;
  name: string;
  role: EffectiveRole;
  source: "owner" | "team" | "client";
  added_at: string;
}

export function getCollaborators(clientId: string): Promise<Collaborator[]> {
  return fetchJson<Collaborator[]>(`/clients/${clientId}/collaborators`);
}

export function addCollaborator(
  clientId: string,
  body: { email: string; role: Role; first_name?: string; last_name?: string }
): Promise<{ email: string; role: Role; invited: boolean; link?: string }> {
  return sendJson(`/clients/${clientId}/collaborators`, "POST", body);
}

export function updateCollaboratorRole(clientId: string, userId: string, role: Role): Promise<void> {
  return sendJson(`/clients/${clientId}/collaborators/${userId}`, "PATCH", { role });
}

export function removeCollaborator(clientId: string, userId: string): Promise<void> {
  return sendJson(`/clients/${clientId}/collaborators/${userId}`, "DELETE");
}

export interface TeamMember {
  user_id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  name: string;
  role: Role;
  all_clients: boolean;
  added_at: string;
  clients: { client_id: string; name: string; role: Role }[];
}

export interface TeamInvite {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  role: Role;
  all_clients: boolean;
  client_ids: string[];
  created_at: string;
  expires_at: string;
  /** Past its 7 days: listed for 30 more so it can be sent again. */
  expired?: boolean;
}

export interface TeamData {
  my_role: EffectiveRole;
  my_user_id: string;
  can_manage: boolean;
  owner: {
    user_id: string;
    email: string;
    name: string;
    agency_name: string | null;
    access_email: string | null;
    meta_business_id: string | null;
  } | null;
  members: TeamMember[];
  invites: TeamInvite[];
  clients: { id: string; name: string }[];
}

export interface WebhookReceipts {
  receipts: { source: string; topic: string; last_status: number; last_received_at: string; received_count: number }[];
  shopify_analytics: { last_sync: string | null; days: number };
  shopify_journey: { status: "ok" | "no_permission" | "not_connected" | "error"; updated_at: string; credited: number } | null;
}
export const getWebhookReceipts = (clientId: string) => fetchJson<WebhookReceipts>(`/clients/${clientId}/webhook-receipts`);

// Saves this person's drag-and-drop order of their client list.
export const saveClientOrder = (clientIds: string[]) =>
  sendJson<{ ok: true }>("/clients/order", "POST", { client_ids: clientIds });

export const getTeam = () => fetchJson<TeamData>("/team");

export const inviteTeamMember = (body: {
  email: string;
  first_name: string;
  last_name: string;
  role: Role;
  all_clients: boolean;
  client_ids: string[];
}) => sendJson<{ id: string; link: string; expires_at: string }>("/team/invites", "POST", body);

export const cancelTeamInvite = (id: string) => sendJson<void>(`/team/invites/${id}`, "DELETE");

// A fresh link and email for the same invite (the old link stops working).
export const resendTeamInvite = (id: string) =>
  sendJson<{ id: string; link: string; expires_at: string }>(`/team/invites/${id}/resend`, "POST", {});

// Team allowlist (2026-12-14): the email domains that may have a Kado login or
// get alert emails, and the phones alert SMS may go to. Admins and the owner.
export interface TeamAllowlist {
  domains: string[];
  phones: string[];
}
export const getTeamAllowlist = () => sendJson<TeamAllowlist>("/team/allowlist", "GET");
export const saveTeamAllowlist = (body: Partial<TeamAllowlist>) => sendJson<TeamAllowlist>("/team/allowlist", "PUT", body);

export const updateTeamMember = (userId: string, body: { role?: Role; all_clients?: boolean; client_ids?: string[] }) =>
  sendJson<{ ok: true }>(`/team/members/${userId}`, "PATCH", body);

export const removeTeamMember = (userId: string) => sendJson<void>(`/team/members/${userId}`, "DELETE");

// The email clients invite on their platforms and the Meta Business ID for
// partner requests. Only the owner has these (clients add only him). Blank clears.
export const updateAccessIds = (userId: string, body: { access_email?: string | null; meta_business_id?: string | null }) =>
  sendJson<{ access_email: string | null; meta_business_id: string | null }>(`/team/access/${userId}`, "PATCH", body);

// Public (no login): the invite link.
export interface InviteInfo {
  email: string;
  first_name: string;
  last_name: string;
  role: Role;
  role_label: string;
  agency_name: string | null;
  all_clients: boolean;
  has_account: boolean;
}

export async function getInvite(token: string): Promise<InviteInfo> {
  const res = await fetch(`${API_URL}/auth/invite?token=${encodeURIComponent(token)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

export const acceptInvite = (body: { token: string; password: string; first_name: string; last_name: string }) =>
  publicPost("/auth/accept-invite", body) as Promise<LoginResult>;

export function generateTagWebhookSecret(clientId: string): Promise<IntegrationSummary & { config: { webhook_secret: string } }> {
  return apiRequest(`${API_URL}/clients/${clientId}/integrations/tag-webhook/generate`, { method: "POST" }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export interface OutboundWebhookEventType {
  value: "sale.attributed" | "lead.opted.in" | "call.qualified";
  label: string;
}

export const OUTBOUND_WEBHOOK_EVENT_TYPES: OutboundWebhookEventType[] = [
  { value: "sale.attributed", label: "Sale attributed" },
  { value: "lead.opted.in", label: "Lead opted in" },
  { value: "call.qualified", label: "Call qualified" },
];

export interface OutboundWebhookSubscription {
  id: string;
  client_id: string;
  target_url: string;
  event_types: string[];
  active: boolean;
  created_at: string;
}

export function getWebhookSubscriptions(clientId: string): Promise<OutboundWebhookSubscription[]> {
  return apiRequest(`${API_URL}/clients/${clientId}/webhook-subscriptions`).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function createWebhookSubscription(
  clientId: string,
  body: { target_url: string; event_types: string[] }
): Promise<OutboundWebhookSubscription & { signing_secret: string }> {
  return apiRequest(`${API_URL}/clients/${clientId}/webhook-subscriptions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function deleteWebhookSubscription(subId: string): Promise<void> {
  return apiRequest(`${API_URL}/webhook-subscriptions/${subId}`, { method: "DELETE" }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
  });
}

export interface TrackingNumber {
  id: string;
  phone_number: string;
  forward_to: string;
  status: "available" | "assigned";
  assigned_at: string | null;
  created_at: string;
}

export function getTrackingNumbers(clientId: string): Promise<TrackingNumber[]> {
  return apiRequest(`${API_URL}/clients/${clientId}/tracking-numbers`).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function createTrackingNumber(
  clientId: string,
  body: { phone_number: string; forward_to: string }
): Promise<TrackingNumber> {
  return apiRequest(`${API_URL}/clients/${clientId}/tracking-numbers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export interface IdentityLink {
  id: string;
  primary_identity_id: string;
  linked_identity_id: string;
  primary_email: string;
  linked_email: string;
  mechanism: "session_id" | "phone_number" | "ip" | "manual";
  confidence: number;
  created_at: string;
}

export function getIdentityLinks(clientId: string): Promise<IdentityLink[]> {
  return apiRequest(`${API_URL}/clients/${clientId}/identity-links`).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function createIdentityLink(
  clientId: string,
  body: { primary_email: string; linked_email: string }
): Promise<IdentityLink> {
  return apiRequest(`${API_URL}/clients/${clientId}/identity-links`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (res) => {
    if (!res.ok) {
      const errorBody = await res.json().catch(() => ({}));
      throw new Error(errorBody.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export const saveShopifyIntegration = (clientId: string, body: { webhook_secret: string; shop_domain: string }) =>
  postIntegration(clientId, "shopify", body);

export const saveStripeIntegration = (clientId: string, body: { webhook_secret: string }) =>
  postIntegration(clientId, "stripe", body);

export const savePaypalIntegration = (
  clientId: string,
  body: { client_id: string; client_secret: string; webhook_id: string; sandbox?: boolean }
) => postIntegration(clientId, "paypal", body);

export const saveSquareIntegration = (clientId: string, body: { signature_key: string; notification_url: string }) =>
  postIntegration(clientId, "square", body);

export const saveGoHighLevelIntegration = (clientId: string, body: { webhook_secret: string }) =>
  postIntegration(clientId, "gohighlevel", body);

export interface DateRange {
  from: string;
  to: string;
}

export interface OverviewSeriesPoint {
  date: string;
  cost: number;
  revenue: number;
  attributedRevenue: number;
  profit: number;
  trueProfit: number;
  trueProfitAttributed: number;
  attributionRate: number;
}

export interface OverviewReport {
  from: string;
  to: string;
  cost: number;
  revenue: number;
  // Revenue from purchases with a matched ad session — the subset of `revenue`
  // ROAS/ROI are actually measured against (2026-07-24: split out after a
  // historical CSV backfill showed $0 revenue despite thousands in real sales,
  // because revenue used to mean attributed-only).
  attributedRevenue: number;
  profit: number;
  roas: number | null;
  // Total revenue / total ad spend ("Blended ROAS") — trusts the store's real
  // revenue over Meta/Google's own attribution, but account-wide only (mixes in
  // organic/email/direct revenue too, can't be broken down per campaign/creative).
  blendedRoas: number | null;
  roi: number | null;
  // True profit (Step 31) — profit after cogs_percent/payment_fee_percent/
  // fulfillment_cost_flat, falls back to equaling `profit` when a client hasn't
  // configured any margin inputs (hasMarginConfig tells the UI which is showing).
  trueProfit: number;
  trueRoi: number | null;
  hasMarginConfig: boolean;
  leads: number;
  sales: number;
  // How many of `sales` have a matched ad-click/session, and what percent
  // (2026-07-25) — a tracking-health signal, not a performance one: a real
  // live incident (Nothing But Buckets showing 8 attributed sales when 16
  // real orders existed, traced to a checkout identify-vs-webhook race) is
  // exactly what a dropping rate here should surface immediately.
  attributedSales: number;
  attributionRate: number | null;
  series: OverviewSeriesPoint[];
}

export interface AovBySourceRow {
  source: string;
  aov: number;
  sales: number;
}

export interface BofSeriesPoint {
  date: string;
  totalOrders: number;
  refundRate: number;
  repeatPurchaseRate: number;
}

export interface BofReport {
  from: string;
  to: string;
  totalLeads: number;
  convertedLeads: number;
  leadToBuyerRate: number | null;
  avgDaysToConvert: number | null;
  totalOrders: number;
  refundedOrders: number;
  refundRate: number | null;
  // Ecommerce BOF (2026-07-25) — "lead -> buyer" doesn't mean much for a store
  // where the only "lead" is the checkout-identify call itself. New vs
  // returning and time-to-first-purchase are the real ecommerce BOF questions.
  newCustomerOrders: number;
  returningCustomerOrders: number;
  repeatPurchaseRate: number | null;
  avgDaysFirstClickToPurchase: number | null;
  medianDaysFirstClickToPurchase?: number | null;
  firstClickBuyers?: number;
  aovBySource: AovBySourceRow[];
  series: BofSeriesPoint[];
}

export interface TofReport {
  from: string;
  to: string;
  totalLeads: number;
  cpl: number | null;
  // Ecommerce/info-product clients don't think in "leads" — TOF for them means
  // purchases, not opt-ins. Populated the same way regardless of niche; which
  // pair the UI shows is a frontend decision.
  totalPurchases: number;
  costPerPurchase: number | null;
}

export interface MofSeriesPoint {
  date: string;
  sessions: number;
  pageviews: number;
  avgPageviewsPerSession: number;
  viewContentCount: number;
  addToCartCount: number;
  initiateCheckoutCount: number;
}

export interface MofReport {
  from: string;
  to: string;
  totalSessions: number;
  totalPageviews: number;
  engagedSessions: number;
  avgPageviewsPerSession: number | null;
  engagementRate: number | null;
  viewContentCount: number;
  addToCartCount: number;
  initiateCheckoutCount: number;
  // "shopify" = real checkout starts from Shopify's webhook; "estimated" = at
  // least the day's orders; "mixed" = webhook started partway through the range.
  checkoutSource?: "shopify" | "estimated" | "mixed";
  // Headline conversion %: Shopify's own when synced, else Kado's orders ÷ visits.
  conversionRate?: number | null;
  conversionSource?: "shopify" | "kado";
  // Where sessions / add-to-cart / abandonment come from: Shopify's own counts
  // on synced days, Kado's elsewhere.
  sessionSource?: "shopify" | "kado" | "mixed";
  // Unique people who visited (bots excluded), split new vs returning.
  people?: { source: "shopify" | "kado"; people: number; newPeople: number; returningPeople: number };
  // Shopify's abandonment before removing carts Kado saw bought within 7 days.
  rawCartAbandonmentRate?: number | null;
  boughtLaterPct?: number | null;
  kadoVisits?: number;
  kadoConversionRate?: number | null;
  // Shopify's own storefront numbers when an Admin API token is connected.
  shopify?: {
    days: number;
    sessions: number;
    cartSessions: number;
    checkoutSessions: number;
    completedSessions: number;
    conversionRate: number | null;
  } | null;
  abandonedCartCount: number;
  abandonedCartValue: number;
  cartAbandonmentRate: number | null;
  series: MofSeriesPoint[];
}

export interface CartProductRow {
  productId: string;
  productName: string;
  viewCount: number;
  addToCartCount: number;
  initiateCheckoutCount: number;
  cartValue: number;
  abandonedCount: number;
  abandonmentRate: number | null;
}

export interface CartProductsReport {
  from: string;
  to: string;
  products: CartProductRow[];
}

export interface CallsByCampaignRow {
  campaign_name: string;
  calls: number;
}

export interface CallsByDispositionRow {
  disposition: string;
  calls: number;
}

export interface CallsReport {
  from: string;
  to: string;
  totalCalls: number;
  qualifiedCalls: number;
  qualifiedRate: number | null;
  avgDurationSeconds: number | null;
  avgQualificationScore: number | null;
  byCampaign: CallsByCampaignRow[];
  byDisposition: CallsByDispositionRow[];
}

export interface LtvCampaignRow {
  campaign_name: string;
  customers: number;
  avgLtv30d: number;
  avgLtv60d: number;
  avgLtv90d: number;
  avgLtv180d: number;
  avgLtvLifetime: number;
  totalLtvLifetime: number;
  // Step 37 — cohort-curve extrapolation from this client's own matured customers,
  // null per-row if there weren't enough predicted values in that campaign, or
  // account-wide if the client doesn't have enough history yet (see
  // predictiveLtvAvailable below).
  predictedAvgLtv: number | null;
}

export interface LtvReport {
  from: string;
  to: string;
  predictiveLtvAvailable: boolean;
  campaigns: LtvCampaignRow[];
}

export type FunnelBreakdown = "campaign" | "source" | "keyword" | "creative";

export interface FunnelRow {
  name: string;
  platform: string | null;
  // Only ever set for the "creative" breakdown (which campaign this ad belongs
  // to) — null for every other breakdown, and null for a creative row with no
  // ad-platform spend backing it (nothing to link a detail page to).
  campaignName?: string | null;
  cost: number;
  impressions: number;
  clicks: number;
  leads: number;
  cpl: number | null;
  sales: number;
  costPerPurchase: number | null;
  aov: number | null;
  revenue: number;
  profit: number;
  trueProfit: number;
  roas: number | null;
  // The ad platform's own reported purchases / value / ROAS (Meta only for
  // now; null where the platform doesn't report it).
  platformPurchases?: number | null;
  platformRevenue?: number | null;
  platformRoas?: number | null;
  ctr: number | null;
  cpc: number | null;
  matched: boolean;
}

export interface FunnelReport {
  from: string;
  to: string;
  breakdown: FunnelBreakdown;
  campaigns: FunnelRow[];
}

export interface AgencyClientRow {
  id: string;
  name: string;
  cost: number;
  revenue: number;
  profit: number;
  trueProfit: number;
  trueRoi: number | null;
  roas: number | null;
  roi: number | null;
  revenueChangePct: number | null;
}

// Revenue since each client's GCG start date (2026-12-10). All-time, not the
// date picker; clients without a start date are left out until one is set.
export interface AgencySinceGcg {
  revenue: number;
  orders: number;
  clientsCounted: number;
  clientsMissingStartDate: { id: string; name: string }[];
  // source: "shopify" = Shopify's own gross sales report (full history);
  // "kado" = orders Kado recorded (store not connected to the Kado app).
  clients: { id: string; name: string; startDate: string; revenue: number; orders: number; source: "shopify" | "kado" }[];
  sources?: { shopify: number; kado: number };
  // Ad spend over the same windows (Meta first, Kado as fallback) and revenue / spend.
  spend?: number;
  roas?: number | null;
}

export interface AgencyOverviewReport {
  from: string;
  to: string;
  clients: AgencyClientRow[];
  totals: { cost: number; revenue: number; profit: number; trueProfit: number };
  sinceGcg?: AgencySinceGcg;
}

async function fetchJson<T>(path: string): Promise<T> {
  const res = await apiRequest(`${API_URL}${path}`);
  if (!res.ok) {
    throw new Error(`Request failed (${res.status}): ${path}`);
  }
  return res.json() as Promise<T>;
}

async function mutateJson<T>(path: string, method: "PATCH" | "POST"): Promise<T> {
  const res = await apiRequest(`${API_URL}${path}`, { method });
  if (!res.ok) {
    throw new Error(`Request failed (${res.status}): ${path}`);
  }
  return res.json() as Promise<T>;
}

function rangeQuery(range?: DateRange, extra?: Record<string, string>): string {
  const params = new URLSearchParams({ ...(range ? { from: range.from, to: range.to } : {}), ...extra });
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function getClient(clientId: string): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}`).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function getClients(): Promise<Client[]> {
  return fetchJson<Client[]>("/clients");
}

export function getOverview(clientId: string, range?: DateRange): Promise<OverviewReport> {
  return fetchJson<OverviewReport>(`/clients/${clientId}/reports/overview${rangeQuery(range)}`);
}

export function getBof(clientId: string, range?: DateRange): Promise<BofReport> {
  return fetchJson<BofReport>(`/clients/${clientId}/reports/bof${rangeQuery(range)}`);
}

export function getCalls(clientId: string, range?: DateRange): Promise<CallsReport> {
  return fetchJson<CallsReport>(`/clients/${clientId}/reports/calls${rangeQuery(range)}`);
}

export function getTof(clientId: string, range?: DateRange): Promise<TofReport> {
  return fetchJson<TofReport>(`/clients/${clientId}/reports/leads${rangeQuery(range)}`);
}

export function getMof(clientId: string, range?: DateRange): Promise<MofReport> {
  return fetchJson<MofReport>(`/clients/${clientId}/reports/mof${rangeQuery(range)}`);
}

// Every distinct product that was viewed/added-to-cart/abandoned in the range,
// not a top-N slice — matches MOF's own add-to-cart/abandonment definitions,
// just broken out per product instead of aggregated across all of them.
export function getCartProducts(clientId: string, range?: DateRange): Promise<CartProductsReport> {
  return fetchJson<CartProductsReport>(`/clients/${clientId}/reports/cart-products${rangeQuery(range)}`);
}

export function getLtv(clientId: string, range?: DateRange): Promise<LtvReport> {
  return fetchJson<LtvReport>(`/clients/${clientId}/reports/ltv${rangeQuery(range)}`);
}

export function getFunnel(
  clientId: string,
  range?: DateRange,
  breakdown: FunnelBreakdown = "campaign"
): Promise<FunnelReport> {
  return fetchJson<FunnelReport>(`/clients/${clientId}/reports/funnel${rangeQuery(range, { breakdown })}`);
}

export function getAgencyOverview(range?: DateRange): Promise<AgencyOverviewReport> {
  return fetchJson<AgencyOverviewReport>(`/reports/agency-overview${rangeQuery(range)}`);
}

export type AdBreakdownLevel = "campaign" | "ad";
export type AdBreakdownType = "age" | "gender" | "placement";

export interface AdBreakdownRow {
  id: string | null;
  name: string;
  breakdownValue: string;
  purchases: number;
}

export interface AdBreakdownReport {
  from: string;
  to: string;
  level: AdBreakdownLevel;
  type: AdBreakdownType;
  rows: AdBreakdownRow[];
}

export function getAdBreakdown(
  clientId: string,
  range: DateRange | undefined,
  level: AdBreakdownLevel,
  type: AdBreakdownType
): Promise<AdBreakdownReport> {
  return fetchJson<AdBreakdownReport>(`/clients/${clientId}/reports/ad-breakdown${rangeQuery(range, { level, type })}`);
}

export interface OrderRow {
  id: string;
  orderId: string | null;
  purchasedAt: string;
  email: string;
  revenue: number;
  refunded: boolean;
  product: string | null;
  campaign: string | null;
  source: string | null;
  matched: boolean;
}

export interface OrdersReport {
  from: string;
  to: string;
  total: number;
  // True when `total` exceeds the 500-row cap the API applies — `orders` is
  // the most-recent 500, not necessarily every order in range.
  truncated: boolean;
  orders: OrderRow[];
}

export function getOrders(clientId: string, range?: DateRange): Promise<OrdersReport> {
  return fetchJson<OrdersReport>(`/clients/${clientId}/reports/orders${rangeQuery(range)}`);
}

export interface CampaignDetailKpis {
  cost: number;
  impressions: number;
  clicks: number;
  leads: number;
  sales: number;
  revenue: number;
  profit: number;
  trueProfit: number;
  roas: number | null;
  cpl: number | null;
  cpm: number | null;
  ctr: number | null;
}

// Blended = all real Shopify revenue/orders, spread by each row's share of
// ad-traced sales (see campaignDetail.ts). null when nothing is ad-traced yet.
export interface BlendedMetrics {
  blendedRevenue: number | null;
  blendedSales: number | null;
  blendedTrueProfit: number | null;
  blendedRoas: number | null;
  blendedCostPerSale: number | null;
}

export interface CampaignAdsetRow extends BlendedMetrics {
  key: string;
  id: string | null;
  name: string;
  adCount: number;
  cost: number;
  impressions: number;
  clicks: number;
  leads: number;
  sales: number;
  revenue: number;
  profit: number;
  trueProfit: number;
  roas: number | null;
  cpl: number | null;
  costPerSale: number | null;
  cpm: number | null;
  ctr: number | null;
  matched: boolean;
}

export interface CampaignCreativeRow extends BlendedMetrics {
  name: string;
  // Matches CampaignAdsetRow.key of the ad set this ad runs in.
  adsetKey: string;
  cost: number;
  impressions: number;
  clicks: number;
  leads: number;
  sales: number;
  revenue: number;
  thumbnailUrl: string | null;
  assetUrl: string | null;
  assetType: "image" | "video" | null;
  cpl: number | null;
  roas: number | null;
  cpm: number | null;
  ctr: number | null;
  matched: boolean;
}

export interface CampaignDetail {
  platform: string;
  campaignName: string;
  from: string;
  to: string;
  kpis: CampaignDetailKpis & BlendedMetrics;
  blendedBasis: { storeRevenue: number; storeOrders: number; paidRevenue: number; paidSales: number };
  adsets: CampaignAdsetRow[];
  creatives: CampaignCreativeRow[];
}

export function getCampaignDetail(clientId: string, platform: string, campaignName: string, range?: DateRange): Promise<CampaignDetail> {
  return fetchJson<CampaignDetail>(
    `/clients/${clientId}/campaigns/${encodeURIComponent(platform)}/${encodeURIComponent(campaignName)}${rangeQuery(range)}`
  );
}

export interface CreativeDetailAsset {
  thumbnailUrl: string | null;
  assetUrl: string | null;
  assetType: "image" | "video" | null;
}

export interface CreativeDetailCustomer {
  email: string;
  purchasedAt: string;
  revenue: number;
}

export interface CreativeDetailCopy {
  headline: string | null;
  primaryText: string | null;
  description: string | null;
  landingPageUrl: string | null;
}

// Step 42 — Facebook only for now (null everywhere else), same disclosure as
// asset/copy. Rates are all "of everyone who pressed play," not "of impressions"
// (that's what hookRate already covers).
export interface CreativeVideoMetrics {
  plays: number;
  hookRate: number | null;
  p25Rate: number | null;
  p50Rate: number | null;
  p75Rate: number | null;
  p100Rate: number | null;
}

export interface CreativeDetail {
  platform: string;
  campaignName: string;
  creativeName: string;
  from: string;
  to: string;
  asset: CreativeDetailAsset;
  videoMetrics: CreativeVideoMetrics | null;
  copy: CreativeDetailCopy;
  kpis: CampaignDetailKpis;
  customers: CreativeDetailCustomer[];
}

export function getCreativeDetail(
  clientId: string,
  platform: string,
  campaignName: string,
  creativeName: string,
  range?: DateRange
): Promise<CreativeDetail> {
  return fetchJson<CreativeDetail>(
    `/clients/${clientId}/campaigns/${encodeURIComponent(platform)}/${encodeURIComponent(campaignName)}/creatives/${encodeURIComponent(creativeName)}${rangeQuery(range)}`
  );
}

export interface JourneySession {
  id: string;
  started_at: string;
  utm_source: string | null;
  // utm_medium dropped (Phase 2, 2026-07-28) — captured everywhere sessions
  // are written but never read by any matching/attribution/report query in
  // this app; pure passthrough noise on this view.
  utm_campaign: string | null;
  utm_content: string | null;
  utm_term: string | null;
  landing_page: string | null;
  referrer: string | null;
  fbclid: string | null;
  gclid: string | null;
  ttclid: string | null;
  // Resolved server-side from utm_content via the same ad_costs id-or-name
  // match every report in this app uses — null means no ad_costs row exists
  // for it yet (never synced, or a genuinely deleted ad); fall back to the
  // raw utm_content id in that case.
  resolved_creative_name: string | null;
}

export interface JourneyConversionAttribution {
  session_id: string;
  model: string;
  credit_fraction: number;
  attributed_revenue: number;
}

// Phase 3 (2026-07-28) — generalized from the previous purchase-only shape.
// `label`/`value` always present (null when not applicable to this event
// type); the rest are populated only for the event type that actually
// produced the row (purchase-only fields are undefined for a subscription
// or lead row). `occurred_at` replaces `purchased_at` as the universal
// timestamp field name.
export interface JourneyConversion {
  id: string;
  occurred_at: string;
  value: number | null;
  label: string | null;
  refunded?: boolean;
  refunded_at?: string | null;
  processor?: string | null;
  order_id?: string | null;
  status?: string | null;
  page?: string | null;
  attributed?: boolean;
  attributions?: JourneyConversionAttribution[];
}

export interface JourneyTag {
  name: string;
  tag_type: TagType;
  applied_at: string;
  applied_by: string;
}

export interface JourneyCall {
  id: string;
  session_id: string | null;
  status: string | null;
  duration_seconds: number | null;
  qualified: boolean | null;
  disposition: string | null;
  started_at: string;
  // Step 36 — Twilio-transcribed + Claude-scored, a suggestion alongside the
  // human-set qualified/disposition above, never overwriting them.
  transcript: string | null;
  ai_qualification_score: number | null;
  ai_disposition: string | null;
  ai_summary: string | null;
}

export interface Journey {
  email: string;
  eventType: "purchase" | "subscription_conversion" | "qualified_call" | "lead";
  identified: boolean;
  identified_at: string | null;
  identified_on_page: string | null;
  sessions: JourneySession[];
  conversions: JourneyConversion[];
  tags: JourneyTag[];
  calls: JourneyCall[];
}

export function getJourney(clientId: string, email: string): Promise<Journey> {
  return fetchJson<Journey>(`/clients/${clientId}/leads/${encodeURIComponent(email)}/journey`);
}

// Phase 2 (2026-07-28), generalized to every niche in Phase 3.
export interface TopConvertingCreative {
  name: string;
  customers: number;
}

export interface ConvertedPerson {
  // Email for every niche except a qualified call never linked to an
  // identified visitor — falls back to the caller's phone number then.
  identifier: string;
  conversionCount: number;
  totalValue: number | null;
  sessionsToConvert: number | null;
}

export interface BuyingJourneySummary {
  eventType: "purchase" | "subscription_conversion" | "qualified_call" | "lead";
  hasValue: boolean;
  avgDaysToConvert: number | null;
  avgSessionsToConvert: number | null;
  topConvertingCreatives: TopConvertingCreative[];
  people: ConvertedPerson[];
}

export function getBuyingJourney(clientId: string, range: DateRange): Promise<BuyingJourneySummary> {
  return fetchJson<BuyingJourneySummary>(`/clients/${clientId}/reports/buying-journey${rangeQuery(range)}`);
}

// First-touch vs last-touch revenue side by side, per campaign — recomputed from
// raw session data rather than the client's single active attribution_model, so
// both are always comparable regardless of which model the client is set to.
export interface AttributionComparisonRow {
  name: string;
  // Null when this row couldn't be resolved to a real ad_costs campaign
  // (name is then just the raw utm_campaign, or "(no campaign)") - nothing
  // to click into in that case.
  platform: string | null;
  firstTouchRevenue: number;
  firstTouchSales: number;
  lastTouchRevenue: number;
  lastTouchSales: number;
}

export interface AttributionComparison {
  campaigns: AttributionComparisonRow[];
}

export function getAttributionComparison(clientId: string, range: DateRange): Promise<AttributionComparison> {
  return fetchJson<AttributionComparison>(`/clients/${clientId}/reports/attribution-comparison${rangeQuery(range)}`);
}

// U-Shaped vs Time-Decay comparison for the lead-driven niches (lead_gen/call/
// saas/other) - the leads-side equivalent of getAttributionComparison above.
export interface ModelComparisonRow {
  name: string;
  platform: string | null;
  uShapedCredit: number;
  timeDecayCredit: number;
}

export interface AttributionModelComparison {
  campaigns: ModelComparisonRow[];
}

export function getAttributionModelComparison(clientId: string, range: DateRange): Promise<AttributionModelComparison> {
  return fetchJson<AttributionModelComparison>(`/clients/${clientId}/reports/attribution-model-comparison${rangeQuery(range)}`);
}

// Customer Journey / Ad Role breakdown - every creative that appeared in a
// converting journey, tagged by opener (first touch) / closer (last touch) /
// assist (a touch in between) / multi_role (tied for top). Merged client-side
// into the Creative breakdown table by name+platform - this endpoint carries
// no spend/revenue/ROAS of its own, since that data already exists there.
export type CreativeRole = "opener" | "closer" | "assist" | "multi_role";

export interface CreativeRoleRow {
  name: string;
  platform: string | null;
  openerCount: number;
  closerCount: number;
  assistCount: number;
  role: CreativeRole;
}

export interface CreativeRoles {
  creatives: CreativeRoleRow[];
}

export function getCreativeRoles(clientId: string, range: DateRange): Promise<CreativeRoles> {
  return fetchJson<CreativeRoles>(`/clients/${clientId}/reports/creative-roles${rangeQuery(range)}`);
}

// Customer Journey path clustering - "N% of buyers touched only this one
// campaign/creative before buying." A pattern requires at least 2 distinct
// buyers walked it; anyone whose exact path was unique is folded into
// singletonJourneys rather than listed as if it were a real pattern.
export interface JourneyPathRow {
  steps: string[];
  count: number;
  percentage: number;
  totalValue: number;
}

export interface JourneyPathsForGrain {
  patterns: JourneyPathRow[];
  singletonJourneys: number;
}

export interface JourneyPaths {
  totalJourneys: number;
  hasValue: boolean;
  campaign: JourneyPathsForGrain;
  creative: JourneyPathsForGrain;
}

export function getJourneyPaths(clientId: string, range: DateRange): Promise<JourneyPaths> {
  return fetchJson<JourneyPaths>(`/clients/${clientId}/reports/journey-paths${rangeQuery(range)}`);
}

export type CallDisposition =
  | "new_lead"
  | "qualified"
  | "unqualified"
  | "existing_customer"
  | "wrong_number"
  | "voicemail"
  | "spam";

export const CALL_DISPOSITIONS: CallDisposition[] = [
  "new_lead",
  "qualified",
  "unqualified",
  "existing_customer",
  "wrong_number",
  "voicemail",
  "spam",
];

export function updateCallQualification(
  callId: string,
  body: { qualification_score?: number; disposition?: CallDisposition }
): Promise<JourneyCall> {
  return apiRequest(`${API_URL}/calls/${callId}/qualification`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

// Step 12 — AI remarketing agent. Candidates are deanonymized visitors (via Customers.ai)
// with an AI-drafted outreach message awaiting human review. Approve/reject only change
// review status here — nothing on this page ever sends anything to a real inbox; see
// api/src/routes/remarketing.ts for why dispatch is a separate, not-yet-wired-in step.
export type RemarketingStatus = "pending" | "approved" | "rejected" | "dispatched";

export interface RemarketingCandidate {
  id: string;
  client_id: string;
  source: string;
  email: string;
  phone: string | null;
  first_name: string | null;
  last_name: string | null;
  page_url: string | null;
  page_title: string | null;
  identified_at: string;
  status: RemarketingStatus;
  draft_subject: string | null;
  draft_body: string | null;
  draft_generated_at: string | null;
  draft_error: string | null;
}

export function getRemarketingCandidates(
  clientId: string,
  status: RemarketingStatus = "pending"
): Promise<RemarketingCandidate[]> {
  return fetchJson<RemarketingCandidate[]>(
    `/clients/${clientId}/remarketing/candidates${rangeQuery(undefined, { status })}`
  );
}

export function approveRemarketingCandidate(id: string): Promise<RemarketingCandidate> {
  return mutateJson<RemarketingCandidate>(`/remarketing/${id}/approve`, "PATCH");
}

export function rejectRemarketingCandidate(id: string): Promise<RemarketingCandidate> {
  return mutateJson<RemarketingCandidate>(`/remarketing/${id}/reject`, "PATCH");
}

// The one action in this whole flow that reaches a real ESP — adds the candidate
// to a Klaviyo list, it does not itself trigger a send. Only callable once a
// candidate is already approved.
export function dispatchRemarketingCandidate(id: string): Promise<RemarketingCandidate & { klaviyo_profile_id: string }> {
  return mutateJson(`/remarketing/${id}/dispatch`, "POST");
}

// Step 35 — confirm-first review surface for ad-level anomaly detection. Confirming
// actually pauses the ad via that platform's API (Facebook only for now); dismissing
// just closes the candidate out with no action taken.
export type PauseCandidateStatus = "pending" | "confirmed" | "dismissed" | "failed" | "expired";

export interface PauseCandidate extends OutcomeFields {
  id: string;
  client_id: string;
  platform: string;
  ad_id: string;
  ad_name: string | null;
  campaign_name: string | null;
  adset_name: string | null;
  reason: string;
  status: PauseCandidateStatus;
  error: string | null;
  created_at: string;
  updated_at: string | null;
  resolved_at: string | null;
  // Legacy one-day fields (pre-2026-12-04 rows); now hold 14-day averages.
  daily_spend: number | null;
  daily_revenue: number | null;
  baseline_roas: number | null;
  // 2026-12-04 rebuild: blended evidence over window_days vs the client target.
  // Null on rows created before the rebuild.
  window_days: number | null;
  spend: number | null;
  blended_revenue: number | null;
  traced_revenue: number | null;
  blended_sales: number | null;
  roas: number | null;
  recent_roas: number | null;
  target_roas: number | null;
  target_source: TargetSource | null;
  confidence: "medium" | "high" | null;
}

export function getPauseCandidates(
  clientId: string,
  status: PauseCandidateStatus = "pending"
): Promise<PauseCandidate[]> {
  return fetchJson<PauseCandidate[]>(`/clients/${clientId}/pause-candidates${rangeQuery(undefined, { status })}`);
}

// Bespoke (not mutateJson) because a failed pause attempt still returns a real body
// (the candidate marked 'failed', with the actual platform error) on a non-2xx
// status — worth surfacing that instead of a generic "Request failed (502)".
export function confirmPauseCandidate(id: string): Promise<PauseCandidate> {
  return apiRequest(`${API_URL}/pause-candidates/${id}/confirm`, { method: "POST" }).then(async (res) => {
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
    return body;
  });
}

export function dismissPauseCandidate(id: string): Promise<PauseCandidate> {
  return mutateJson<PauseCandidate>(`/pause-candidates/${id}/dismiss`, "PATCH");
}

// Step 30 — Cohorts. Pure re-aggregation of customer_ltv by acquisition month;
// no new data collection. `months` (not a DateRange) controls how far back to look.
export interface CohortRow {
  cohortMonth: string;
  customers: number;
  avgLtv30d: number;
  avgLtv60d: number;
  avgLtv90d: number;
  avgLtv180d: number;
  avgLtvLifetime: number;
  totalLtvLifetime: number;
}

export interface CohortsReport {
  months: number;
  cohorts: CohortRow[];
}

export function getCohorts(clientId: string, months = 12): Promise<CohortsReport> {
  return fetchJson<CohortsReport>(`/clients/${clientId}/reports/cohorts?months=${months}`);
}

// Step 22 — MRR/churn/trial reporting, SaaS vertical (niche === 'saas').
export interface SubscriptionsSeriesPoint {
  date: string;
  mrr: number;
}

export interface SubscriptionsReport {
  from: string;
  to: string;
  currentMrr: number;
  arr: number;
  activeCount: number;
  newMrr: number;
  expansionMrr: number;
  contractionMrr: number;
  churnedMrr: number;
  nrr: number | null;
  trialsStarted: number;
  trialsConverted: number;
  trialConversionRate: number | null;
  canceledCount: number;
  churnRate: number | null;
  series: SubscriptionsSeriesPoint[];
}

export function getSubscriptions(clientId: string, range?: DateRange): Promise<SubscriptionsReport> {
  return fetchJson<SubscriptionsReport>(`/clients/${clientId}/reports/subscriptions${rangeQuery(range)}`);
}

// Step 24/25 — Tags & Stages. 'product'-type tags auto-generate a Sale server-side
// when newly applied to a lead (see api/src/lib/tagAutomation.ts) — the dashboard
// never computes that itself, it just calls the apply endpoint.
export type TagType = "freeform" | "funnel_stage" | "product";

export interface Tag {
  id: string;
  client_id: string;
  name: string;
  tag_type: TagType;
  stage_order: number | null;
  product_value: number | null;
  created_at: string;
}

export interface LeadTag extends Tag {
  applied_at: string;
  applied_by: string;
}

export function getTags(clientId: string): Promise<Tag[]> {
  return fetchJson<Tag[]>(`/clients/${clientId}/tags`);
}

export function createTag(
  clientId: string,
  input: { name: string; tag_type: TagType; stage_order?: number; product_value?: number }
): Promise<Tag> {
  return apiRequest(`${API_URL}/clients/${clientId}/tags`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function deleteTag(tagId: string): Promise<void> {
  return apiRequest(`${API_URL}/tags/${tagId}`, { method: "DELETE" }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
  });
}

export function getLeadTags(clientId: string, email: string): Promise<LeadTag[]> {
  return fetchJson<LeadTag[]>(`/clients/${clientId}/leads/${encodeURIComponent(email)}/tags`);
}

export function applyLeadTag(clientId: string, email: string, tagId: string): Promise<void> {
  return apiRequest(`${API_URL}/clients/${clientId}/leads/${encodeURIComponent(email)}/tags`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tag_id: tagId }),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
  });
}

// Step 28 — Audience Sync. Segments are re-evaluated against live data on every
// sync, not a frozen snapshot at creation time.
export type AudiencePlatform = "facebook_custom_audience" | "google_customer_match";
export type SegmentType = "all_customers" | "ltv_above" | "tag";

export interface SegmentDefinition {
  type: SegmentType;
  threshold?: number;
  tag_name?: string;
}

export interface AudienceSync {
  id: string;
  client_id: string;
  platform: AudiencePlatform;
  name: string;
  segment_definition: SegmentDefinition;
  external_audience_id: string | null;
  last_synced_at: string | null;
  last_sync_count: number | null;
  last_sync_error: string | null;
  created_at: string;
}

export function getAudienceSyncs(clientId: string): Promise<AudienceSync[]> {
  return fetchJson<AudienceSync[]>(`/clients/${clientId}/audience-syncs`);
}

export function createAudienceSync(
  clientId: string,
  input: { platform: AudiencePlatform; name: string; segment_definition: SegmentDefinition }
): Promise<AudienceSync> {
  return apiRequest(`${API_URL}/clients/${clientId}/audience-syncs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

export function runAudienceSync(syncId: string): Promise<AudienceSync> {
  return mutateJson<AudienceSync>(`/audience-syncs/${syncId}/run`, "POST");
}

// Step 26 — Custom Costs: manual ad-spend entry for platforms without a native
// cost-sync integration. Folded into the overview/campaigns/funnel reports server-side.
export interface CustomCost {
  id: string;
  client_id: string;
  platform_label: string;
  date: string;
  spend: number;
  notes: string | null;
  created_at: string;
}

export function addCustomCost(
  clientId: string,
  input: { platform_label: string; date: string; spend: number; notes?: string }
): Promise<CustomCost> {
  return apiRequest(`${API_URL}/clients/${clientId}/custom-costs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }).then((res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return res.json();
  });
}

// Recommendation target (one rulebook, 2026-12-14): manual ROAS, else manual
// CPA, else the real last-30-day ROAS on the decision source (settled days),
// else break-even. Never below break-even when margins are set.
export type TargetSource = "manual_roas" | "manual_cpa" | "real_30d" | "break_even" | "none";

export interface RecommendationTarget {
  targetRoas: number | null;
  targetCpa: number | null;
  source: TargetSource;
  breakEvenRoas: number | null;
  breakEvenKnown: boolean;
  /** Settled 7-day ROAS at or above this is held: never paused, cut or turned off. */
  holdRoas: number;
  aov: number | null;
  decisionSource: "kado" | "meta";
  label: string;
}

export function getRecommendationTarget(clientId: string): Promise<RecommendationTarget> {
  return fetchJson<RecommendationTarget>(`/clients/${clientId}/recommendation-target`);
}

export function updateClientTargets(
  clientId: string,
  targets: { target_roas: number | null; target_cpa: number | null }
): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/targets`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(targets),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export interface RecommendationOutcomeSummary {
  confirmed: number;
  awaiting: number;
  evaluated: number;
  helped: number;
  hurt: number;
  neutral: number;
  hitRate: number | null;
  profitDelta: number;
  byAction: Record<string, { evaluated: number; helped: number }>;
}

export function getRecommendationOutcomes(clientId: string): Promise<RecommendationOutcomeSummary> {
  return fetchJson<RecommendationOutcomeSummary>(`/clients/${clientId}/recommendation-outcomes`);
}

// 2026-12-04 — Data Export: zip of CSVs + README for one client and range.
// Fetched as a blob (the auth header can't ride on a plain link) and saved via
// a temporary object URL.
export async function downloadClientExport(clientId: string, range: DateRange, mode: PaceMode = "days"): Promise<string> {
  const res = await apiRequest(`${API_URL}/clients/${clientId}/export${rangeQuery(range, { mode })}`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `Export failed (${res.status})`);
  }
  const disposition = res.headers.get("Content-Disposition") ?? "";
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `kado-export-${range.from}_to_${range.to}.zip`;
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}

// 2026-12-08 — Pace: the range next to earlier same-length periods (or calendar
// months), per-day change, trend and "on pace for" projections. ROAS is blended.
export type PaceMode = "days" | "months";
// leads = form fills Kado tracked, metaLeads = leads Meta reports, bookedCalls = Meta-reported schedules, calls = tracked phone calls.
export type PaceMetric =
  | "revenue" | "profit" | "orders" | "newCustomers" | "returningCustomers" | "spend"
  | "leads" | "metaLeads" | "bookedCalls" | "calls";
export type PaceValues = Record<PaceMetric, number>;

export interface PacePeriod {
  from: string;
  to: string;
  days: number;
  completeDays: number;
  partial: boolean;
  totals: PaceValues;
  blendedRoas: number | null;
  perDay: PaceValues | null;
  projected: PaceValues | null;
  projectedBlendedRoas: number | null;
  revenueGoal: number | null;
}

export interface PaceGoal {
  monthly: number;
  period: number;
  soFar: number;
  projected: number;
  pctOfGoal: number;
  remainingDays: number;
  neededPerDay: number | null;
  status: "hit" | "missed" | "ahead" | "on_track" | "behind";
}

export interface PaceReport {
  mode: PaceMode;
  today: string;
  periods: PacePeriod[];
  current: PacePeriod;
  previous: PacePeriod;
  change: Record<PaceMetric, number | null>;
  trend: Record<PaceMetric, number | null>;
  goal: PaceGoal | null;
}

export function getPace(clientId: string, range: DateRange, mode: PaceMode): Promise<PaceReport> {
  return fetchJson<PaceReport>(`/clients/${clientId}/pace${rangeQuery(range, { mode })}`);
}

export function updateGcgStartDate(clientId: string, gcg_start_date: string | null): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/gcg-start-date`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ gcg_start_date }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

export function updateRevenueGoal(clientId: string, monthly_revenue_goal: number): Promise<Client> {
  return apiRequest(`${API_URL}/clients/${clientId}/revenue-goal`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ monthly_revenue_goal }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

// 2026-12-08 — post a TEST weekly Slack update to the team channel only.
export function sendSlackUpdateTest(clientId: string): Promise<{ team: boolean; client: string }> {
  return apiRequest(`${API_URL}/clients/${clientId}/slack-update/test`, { method: "POST" }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Request failed (${res.status})`);
    }
    return res.json();
  });
}

// ---------- Creative Testing (2026-12-11) ----------

export type CreativeResult = "winner" | "watch" | "killed" | "unread" | "rejected_by_meta" | null;

export interface CreativeTestAd {
  id: string;
  concept_id: string;
  adset_name: string | null;
  angle: string | null;
  format: string;
  hook_type: string;
  on_image_headline: string;
  on_image_extra: string[];
  elements: string[];
  image_url: string | null;
  image_url_916: string | null;
  landing_url: string;
  launch_date: string | null;
  result: CreativeResult;
  result_reason: string | null;
  graduated_to: string | null;
  decision: { verdict: string; reason: string } | null;
  spend: number;
  purchases: number;
  revenue: number;
  cpa: number | null;
  link_ctr: number | null;
  cpc: number | null;
  cpm: number | null;
  /** Pre-launch score (0 to 100, 50 = account average). Null: scored before scoring existed. */
  score?: number | null;
  score_confidence?: ScoreConfidence | null;
  score_reasons?: ScoreReason[];
}

export type ScoreConfidence = "low" | "medium" | "high";
export interface ScoreReason {
  kind: string;
  text: string;
  wins?: number;
  tests?: number;
}

export interface CreativeScoring {
  base_rate: number;
  finished_tests: number;
  upcoming: {
    id: string;
    concept_id: string;
    adset_name: string | null;
    adset_status: string | null;
    launch_date: string | null;
    angle: string | null;
    angle_type: string | null;
    format: string;
    hook_type: string;
    elements: string[];
    score: number;
    confidence: ScoreConfidence;
    reasons: ScoreReason[];
    /** False: no saved score yet, worked out just now. */
    saved: boolean;
    scored_at: string | null;
  }[];
  features: {
    kind: "angle" | "angle_type" | "format" | "hook" | "element";
    key: string;
    label: string;
    wins: number;
    tests: number;
    rate: number | null;
    smoothed: number;
  }[];
  bands: { label: string; min: number; max: number; tests: number; winners: number; rate: number | null }[];
  constants: { PRIOR_TESTS: number; MIN_HISTORY: number; RECENT_KILL_DAYS: number; [k: string]: unknown };
}

export function getCreativeScoring(clientId: string): Promise<CreativeScoring> {
  return fetchJson<CreativeScoring>(`/clients/${clientId}/creative-testing/scoring`);
}

export function rescoreCreatives(clientId: string): Promise<CreativeScoring & { rescored: number }> {
  return sendJson(`/clients/${clientId}/creative-testing/scoring`, "POST", {});
}

export interface CreativeTestAdset {
  id: string;
  kind: "test" | "winner";
  name: string;
  audience: string;
  slot: number | null;
  /** The week's iteration ad set (new hooks on proven ads), not an angle slot. */
  is_iteration?: boolean;
  angle: string | null;
  launch_date: string;
  daily_budget: number | null;
  status: string;
  reject_note: string | null;
  error: string | null;
  redo_round: number;
}

export interface CreativeElementStat {
  element: string;
  with: { ads: number; spend: number; purchases: number; winners: number; cpa: number | null };
  without: { ads: number; spend: number; purchases: number; winners: number; cpa: number | null };
}

export interface CreativeTestingSettings {
  enabled: boolean;
  test_mode: "standard" | "volume";
  brand_code: string | null;
  cold_test_budget: number | null;
  cold_target_cpa: number | null;
  target_roas: number | null;
  pixel_id: string | null;
  page_id: string | null;
  instagram_actor_id?: string | null;
  url_tags: string | null;
  scale_daily_budget: number | null;
  auto_pause_kills: boolean;
  /** Days a graduated ad runs in SCALE before the refresh reminder (14 to 28, default 21). */
  scale_refresh_days?: number | null;
  paused_at?: string | null;
  conversion_event?: "purchase" | "lead" | "schedule" | null;
  quality_tag?: string | null;
  /** Least 14-day ROAS a SCALE ad needs to be iterated (the higher of this and target ROAS). Default 3.5. */
  iterate_min_roas?: number | null;
  /** SCALE bid strategy: lowest cost (default) or cost cap. */
  scale_bid_strategy?: "lowest_cost" | "cost_cap";
  /** Cost cap in dollars; empty = target CPA + 15%. */
  scale_cost_cap?: number | null;
}

export interface CreativeTestingData {
  settings: CreativeTestingSettings;
  /** What Kado uses when a field is empty. */
  defaults?: {
    pixel_id: string | null;
    pixel_from?: string | null;
    url_tags: string;
    business?: {
      type: string;
      label: string;
      default_conversion: "purchase" | "lead" | "schedule";
      conversion: "purchase" | "lead" | "schedule";
      min_days_before_kill: number;
      recheck_hours: number;
      checks_lead_quality: boolean;
    };
  };
  plan: {
    inputs: { targetCpa: number | null; testBudget: number | null; notes?: string[]; [k: string]: unknown };
    plan: {
      mode: string;
      adsPerMonth: number;
      launchPerMonth?: number;
      spendPerAd: number;
      weekly: { slots: number; adsPerAdset: number; total: number } | null;
      tooLow?: { budgetFor2x3Weekly: number; biweekly: { slots: number; adsPerAdset: number; total: number } } | null;
      adsetDailyBudget?: number | null;
      /** Angles come from the budget and target CPA; reason is one line of that math for the plan. */
      angleRule?: { dailyTestBudget: number; maxSlots: number; reason: string };
      /** Test budget left for unique concepts after this week's iterations. */
      uniqueTestBudget?: number;
      /** This week's iteration ad set, paid for before the unique slots are sized. */
      iterations?: { wanted: number; ads: number; dailyBudget: number; waiting: boolean; reason: string };
      /** "Iterations: 3 ads, $25.71/day. Unique tests: ..." */
      summary?: string;
      [k: string]: unknown;
    } | null;
    /** Ads on the iterate list for this audience. */
    iterateDue?: number;
  };
  adsets: CreativeTestAdset[];
  ads: CreativeTestAd[];
  redosOwed: unknown[];
  angles: { id: string; name: string; angle_type: string; status: string; ads_made: number; winners: number; weeks_run: number; win_rate: number | null }[];
  elementStats: CreativeElementStat[];
  /** Whether this client has the sales volume for a SCALE cost cap. */
  costCap?: {
    purchasesLast7: number;
    readiness: "ready" | "borderline" | "not_ready";
    readyAt: number;
    targetCpa: number | null;
    autoCap: number | null;
    liveScaleStrategy: "lowest_cost" | "cost_cap" | null;
  };
}

export function getCreativeTesting(clientId: string): Promise<CreativeTestingData> {
  return fetchJson<CreativeTestingData>(`/clients/${clientId}/creative-testing`);
}

export interface OwnTestCampaigns {
  picked: { meta_campaign_id: string; name: string | null; added_by: string | null; added_at: string }[];
  recent: { id: string; name: string | null; spend: number; last: string }[];
  ads: {
    id: string;
    meta_campaign_id: string;
    meta_ad_id: string;
    ad_name: string | null;
    adset_name: string | null;
    first_spend: string | null;
    result: "watch" | "winner" | "killed" | "unread" | null;
    result_reason: string | null;
    watch_since: string | null;
    result_at: string | null;
    turned_off_at: string | null;
    graduated_at: string | null;
    graduated_to: string | null;
  }[];
}

export function getOwnTestCampaigns(clientId: string): Promise<OwnTestCampaigns> {
  return fetchJson<OwnTestCampaigns>(`/clients/${clientId}/creative-testing/own-campaigns`);
}

export function setOwnTestCampaigns(clientId: string, campaignIds: string[]): Promise<{ ok: true }> {
  return sendJson(`/clients/${clientId}/creative-testing/own-campaigns`, "PUT", { campaign_ids: campaignIds });
}

export interface WarmAudience {
  key: string;
  name: string;
  description: string;
  metaId: string | null;
  skip: string | null;
  made?: boolean;
  error?: string | null;
}

export function getWarmAudiences(clientId: string): Promise<{ audiences: WarmAudience[] }> {
  return fetchJson<{ audiences: WarmAudience[] }>(`/clients/${clientId}/creative-testing/warm-audiences`);
}

export function createWarmAudiences(clientId: string): Promise<{ audiences: WarmAudience[] }> {
  return sendJson(`/clients/${clientId}/creative-testing/warm-audiences`, "POST", {});
}

// Ad account health (2026-12-23): what the 6:10 AM ET Meta rejection check stored. No Meta call on load.
export interface AdHealthAd {
  meta_ad_id: string;
  ad_name: string | null;
  campaign_name: string | null;
  adset_name: string | null;
  status: string;
  reasons: string[];
  first_seen: string;
  last_seen: string;
}

export interface AdHealth {
  checkedOn: string | null;
  checkedAt: string | null;
  error: string | null;
  accountStatus: number | null;
  accountLabel: string;
  accountFix: string;
  adsMade30d: number | null;
  rejected30d: number | null;
  rate: number | null;
  level: "ok" | "warning" | "urgent" | "too_few" | null;
  levels: { warn: number; urgent: number; minAds: number };
  ads: AdHealthAd[];
}

export function getAdHealth(clientId: string): Promise<AdHealth> {
  return fetchJson<AdHealth>(`/clients/${clientId}/creative-testing/ad-health`);
}

export interface CreativeToggleResult {
  enabled: boolean;
  campaigns: { id: string; ok: boolean; error?: string }[];
  shiftedDays: number;
}

export function updateCreativeTestingSettings(
  clientId: string,
  body: Partial<CreativeTestingSettings>
): Promise<{ ok: true; toggle?: CreativeToggleResult | null }> {
  return sendJson(`/clients/${clientId}/creative-testing/settings`, "PATCH", body);
}

export interface CreativePlanPreview {
  metaDailySpend: number;
  testDaily: number | null;
  testMonthly: number | null;
  usingDefault: boolean;
  targetCpa: number | null;
  notes: string[];
  standard: NonNullable<CreativeTestingData["plan"]["plan"]> | null;
  volume: NonNullable<CreativeTestingData["plan"]["plan"]> | null;
}

export function getCreativePlanPreview(clientId: string, daily: string, cpa: string): Promise<CreativePlanPreview> {
  const q = new URLSearchParams();
  if (daily.trim()) q.set("daily", daily.trim());
  if (cpa.trim()) q.set("cpa", cpa.trim());
  const qs = q.toString();
  return fetchJson<CreativePlanPreview>(`/clients/${clientId}/creative-testing/preview${qs ? `?${qs}` : ""}`);
}

/** Paired shift: cut (from) or raise (to) one ad set by 10, 15 or 20%, or keep it (pct null). */
export function decideBudgetPairSide(id: string, side: "from" | "to", pct: 10 | 15 | 20 | null): Promise<BudgetReallocationSuggestion> {
  return apiRequest(`${API_URL}/budget-reallocations/${id}/side`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ side, pct }),
  }).then(async (res) => {
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
    return body as BudgetReallocationSuggestion;
  });
}

export interface SetupItem {
  key: string;
  group: "Kickoff" | "Access" | "Kado" | "Agents";
  label: string;
  kind: "auto" | "manual";
  fix: string;
  owner?: string;
  canSkip?: boolean;
  health?: boolean;
  /** Only the account owner (Jayden) can tick it. */
  ownerOnly?: boolean;
  /** client_done: the client ticked it in their Slack channel; GCG confirms or unticks it. */
  status: "done" | "todo" | "not_needed" | "not_yet" | "client_done";
  detail: string | null;
  doneBy: string | null;
  doneAt: string | null;
  checkedAt: string | null;
}
export interface ClientSetup {
  items: SetupItem[];
  left: number;
  total: number;
}
export function getClientSetup(clientId: string): Promise<ClientSetup> {
  return fetchJson<ClientSetup>(`/clients/${clientId}/setup`);
}
export function recheckClientSetup(clientId: string): Promise<ClientSetup> {
  return sendJson<ClientSetup>(`/clients/${clientId}/setup/recheck`, "POST", {});
}
export function setClientSetupItem(clientId: string, key: string, status: "done" | "not_needed" | "todo"): Promise<ClientSetup> {
  return sendJson<ClientSetup>(`/clients/${clientId}/setup/items/${key}`, "PATCH", { status });
}

// ---------- ICA Intelligence System (2026-12-11) ----------

export interface IcaQuestion { id: string; label: string; help: string }
export interface IcaSection { title: string; intro: string; questions: IcaQuestion[] }
export interface PublicIcaForm { clientName: string; submitted: boolean; sections: IcaSection[] }

// Public: the token in the link is the credential (no login), like /share.
export async function getPublicIcaForm(token: string): Promise<PublicIcaForm> {
  const res = await fetch(`${API_URL}/public/ica/${encodeURIComponent(token)}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body;
}

export async function submitPublicIcaForm(token: string, respondent: string, answers: Record<string, string>): Promise<void> {
  const res = await fetch(`${API_URL}/public/ica/${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ respondent, answers }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `Request failed (${res.status})`);
  }
}

export interface IcaRun {
  id: string;
  status: "awaiting_form" | "intake" | "questions_scheduled" | "questions_pending_approval" | "awaiting_answers" | "generating" | "done" | "failed";
  questions_send_at: string | null;
  respondent: string | null;
  answered_by: string | null;
  error: string | null;
  attempts: number;
  created_at: string;
  submitted_at: string | null;
  answered_at: string | null;
  finished_at: string | null;
  questions: string[] | null;
  parts_done: number;
  form_url: string;
}

export function getIcaRuns(clientId: string): Promise<IcaRun[]> {
  return fetchJson<IcaRun[]>(`/clients/${clientId}/ica`);
}

export async function createIcaRun(clientId: string): Promise<{ id: string; url: string }> {
  const res = await apiRequest(`${API_URL}/clients/${clientId}/ica`, { method: "POST" });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json();
}

export async function retryIcaRun(clientId: string, runId: string): Promise<void> {
  const res = await apiRequest(`${API_URL}/clients/${clientId}/ica/${runId}/retry`, { method: "POST" });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `Request failed (${res.status})`);
  }
}

/** Downloads the finished PDF or Markdown (needs the login token, so not a plain link). */
export async function downloadIcaFile(clientId: string, runId: string, kind: "pdf" | "md", filename: string): Promise<void> {
  const res = await apiRequest(`${API_URL}/clients/${clientId}/ica/${runId}/file/${kind}`);
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export type SlackChannelStatus =
  | { status: "created" | "found"; id: string; name: string }
  | { status: "webhook"; name: string }
  | { status: "needs_invite"; name: string };

/** Build (or find) the client's private gcg-<brand> and client-<brand> Slack channels. */
export function buildSlackChannels(clientId: string): Promise<{ team: SlackChannelStatus; client: SlackChannelStatus; notes: string[] }> {
  return mutateJson(`/clients/${clientId}/slack-channels`, "POST");
}

/** Post the SOP files in #gcg-sops (index pinned) and the welcome in #gcg-employee-onboarding. */
export function buildOnboardingChannel(files: File[]): Promise<{ channel: string; sops_channel?: string; status: string; posted: number; replaced?: number }> {
  const formData = new FormData();
  for (const f of files) formData.append("file", f, f.name);
  return apiRequest(`${API_URL}/team/onboarding-channel`, { method: "POST", body: formData }).then(async (res) => {
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
    return body;
  });
}

// ---------- Creative tab (2026-12-15) ----------

export type CreativeKind = "video" | "static" | "catalog";
export type CreativeScoreKey = "ctr" | "atcRate" | "hookRate" | "holdRate";
export interface CreativeScorePart { key: CreativeScoreKey; weight: number; vsAverage: number }
export interface CreativeScore { score: number | null; parts: CreativeScorePart[] }
export type RetentionPoint = { point: "Start" | "25%" | "50%" | "75%" | "95%" | "100%"; pct: number | null };

export interface CreativeVideoMetrics {
  plays: number;
  views3s: number;
  hookRate: number | null;
  holdRate: number | null;
  thruplays: number;
  retention: RetentionPoint[];
  bodyRetention: number | null;
  avgWatchSec: number | null;
  lengthSec: number | null;
  avgPctWatched: number | null;
}

export interface CreativeMetrics {
  spend: number;
  impressions: number;
  cpm: number | null;
  linkClicks: number;
  ctr: number | null;
  cpc: number | null;
  outboundClicks: number;
  outboundCtr: number | null;
  addToCarts: number;
  atcRate: number | null;
  purchases: number;
  revenue: number;
  roas: number | null;
  cpa: number | null;
  kadoPurchases: number;
  kadoRoas: number | null;
  metaPurchases: number;
  metaRoas: number | null;
  video: CreativeVideoMetrics | null;
}

export interface RankedCreative {
  adId: string;
  adName: string | null;
  campaignName: string | null;
  thumbnailUrl: string | null;
  firstDate: string | null;
  lastDate: string | null;
  warm: boolean | null;
  score: number | null;
  scoreParts: CreativeScorePart[];
  metrics: CreativeMetrics;
}

export interface CreativeTopList { ads: RankedCreative[]; ran: number; qualified: number; note: string | null }

export interface CreativePeriod {
  from: string;
  to: string;
  video: CreativeTopList;
  static: CreativeTopList;
  catalog: CreativeTopList;
  average: Record<CreativeKind, CreativeMetrics | null>;
}

export interface CreativeOverview { source: "kado" | "meta"; rule: string; last90: CreativePeriod | null; allTime: CreativePeriod | null }

export interface CreativeWeek {
  week: string;
  spend: number;
  impressions: number;
  ctr: number | null;
  roas: number | null;
  purchases: number;
  hookRate: number | null;
  holdRate: number | null;
}

export interface CreativeAdDetail {
  adId: string;
  adName: string | null;
  campaignName: string | null;
  adsetName: string | null;
  kind: CreativeKind;
  warm: boolean | null;
  source: "kado" | "meta";
  firstDate: string | null;
  lastDate: string | null;
  copy: { primaryText: string | null; headline: string | null; description: string | null; landingUrl: string | null };
  media: { thumbnailUrl: string | null; assetUrl: string | null };
  last90: CreativeMetrics | null;
  allTime: CreativeMetrics;
  average: { last90: CreativeMetrics | null; allTime: CreativeMetrics | null };
  score: { last90: CreativeScore | null; allTime: CreativeScore };
  qualifies: { last90: boolean; allTime: boolean };
  qualifyRule: string;
  forecast: { last90: CreativeForecast | null; allTime: CreativeForecast | null };
  weeks: CreativeWeek[];
}

export interface CreativeForecastRow {
  label: string;
  ctr: number;
  atcRate: number;
  purchases: number;
  revenue: number;
  cpa: number | null;
  roas: number | null;
  extraPurchases: number;
  extraRevenue: number;
}
export interface CreativeForecast { spend: number; cartToPurchase: number; aov: number; now: CreativeForecastRow; rows: CreativeForecastRow[] }

export function getCreativeOverview(clientId: string): Promise<CreativeOverview> {
  return fetchJson<CreativeOverview>(`/clients/${clientId}/creative-performance`);
}

export function getCreativeAdDetail(clientId: string, adId: string): Promise<CreativeAdDetail> {
  return fetchJson<CreativeAdDetail>(`/clients/${clientId}/creative-performance/ads/${encodeURIComponent(adId)}`);
}
