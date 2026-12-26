"use client";

import { ClientPeopleSection } from "@/components/client-people-section";
import { WebhookStatusSection } from "@/components/webhook-status-section";
import { BreakEvenGuide, RealCostsSection, TitleCostsSection } from "@/components/cost-settings";
import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  SlidersHorizontal,
  Plug,
  Users2,
  Wrench,
  AlertTriangle,
  type LucideIcon,
  Building2,
  Target,
  Percent,
  Mail,
  Send,
  Code2,
  Upload,
  Phone,
  Tag,
  Webhook,
  Link2,
  Share2,
  Palette,
  Link as LinkIcon,
  ChevronRight,
  Hash,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  getClient,
  updateClientName,
  updateClientNiche,
  updateAttributionModel,
  updateClientMargin,
  updateClientTargets,
  getRecommendationTarget,
  updateClientCurrency,
  updateReportSchedule,
  updateDiagnosticAlerts,
  updatePreLaunch,
  updateClientBranding,
  updateDailyBudget,
  previewDailyBudget,
  updateBudgetTarget,
  updateRevenueGoal,
  updateGcgStartDate,
  sendSlackUpdateTest,
  generateShareLink,
  revokeShareLink,
  getUtmMismatches,
  getClientAuditLog,
  getIntegrations,
  saveIntegration,
  deleteIntegration,
  importShopifyOrders,
  generateTagWebhookSecret,
  getWebhookSubscriptions,
  createWebhookSubscription,
  deleteWebhookSubscription,
  getTrackingNumbers,
  createTrackingNumber,
  getIdentityLinks,
  createIdentityLink,
  deleteClient,
  buildSlackChannels,
  type SlackChannelStatus,
  OUTBOUND_WEBHOOK_EVENT_TYPES,
  Client,
  Niche,
} from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { FieldLabel } from "@/components/ui/field-label";
import { InfoTooltip } from "@/components/ui/info-tooltip";
import { LogoUploadField } from "@/components/logo-upload-field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ClientKicker } from "@/components/client-kicker";
import { Skeleton } from "@/components/ui/skeleton";
import { AuditLogSection } from "@/components/audit-log-section";
import { PlatformIcon } from "@/components/platform-icon";
import {
  SettingsCard,
  SettingsRows,
  SettingRow,
  SaveNote,
  CopyButton,
  CopyField,
  CodeSnippet,
  Step,
  SettingsNav,
} from "@/components/settings-ui";

const NICHE_LABEL: Record<Niche, string> = {
  ecommerce: "Ecommerce",
  call: "Call-based / local service",
  lead_gen: "Lead generation",
  saas: "SaaS",
  info_product: "Info product / education",
  other: "Other",
};

const REPORT_SCHEDULE_LABEL: Record<Client["report_schedule_frequency"], string> = {
  none: "Off",
  weekly: "Weekly",
  monthly: "Monthly",
};

const ATTRIBUTION_LABEL: Record<Client["attribution_model"], string> = {
  first_click: "First Click",
  last_click: "Last Click",
  linear: "Linear",
  time_decay: "Time Decay",
  u_shaped: "U-Shaped (Position-Based)",
};


// The two Shopify liquid snippets (theme + checkout) mirror
// pixel/src/shopify/theme-snippet.liquid and checkout-tracking.liquid verbatim,
// with YOUR_API_URL/YOUR_PIXEL_KEY substituted for this client's real values —
// the same substitution scripts/setup-shopify-client.ts performs from the CLI,
// done here instead so it doesn't require someone running that script by hand.
function shopifyThemeSnippet(apiUrl: string, pixelKey: string): string {
  return `{% comment %}
  Kado Pixel — add to theme.liquid just before </body>
{% endcomment %}

<script>
  window.ADT_CONFIG = {
    apiUrl: '${apiUrl}',
    pixelKey: '${pixelKey}'
  };
</script>
<script src="${apiUrl}/pixel.js" async></script>

{% comment %} Identify logged-in customers automatically {% endcomment %}
{% if customer %}
<script>
  document.addEventListener('DOMContentLoaded', function() {
    if (window.ADT) {
      ADT.identify('{{ customer.email | escape }}', { lead_type: 'logged_in' });
    }
  });
</script>
{% endif %}

{% comment %} Product page view {% endcomment %}
{% if template contains 'product' %}
<script>
  document.addEventListener('DOMContentLoaded', function() {
    if (window.ADT) {
      ADT.trackViewContent(
        { id: '{{ product.id }}', name: '{{ product.title | escape }}' },
        {{ product.price | money_without_currency | remove: ',' | default: 0 }}
      );
    }
  });
</script>
{% endif %}

{% comment %}
  Add-to-cart/checkout-initiation used to be tracked here too, alongside the
  Customer Events pixel below — removed 2026-08-03 after real data showed both
  firing for the same action, this copy always unnamed/$0 (only ever had the
  cart form's variant id, no title/price), the Customer Events copy always
  complete. Every add-to-cart was being double-counted. See Settings →
  Customer events → Add custom pixel for the one remaining source.
{% endcomment %}`;
}

// Settings → Customer events → Add custom pixel. This is now the ONLY
// add-to-cart/checkout-start source (the theme snippet above used to also
// track both, removed 2026-08-03 once real data showed the two running
// together double-counted every event). Shopify dispatches product_added_to_cart
// and checkout_started itself from its own cart/checkout logic, so this fires
// reliably regardless of whether a theme's "Add to cart" button submits a real
// form or calls Shopify's AJAX cart API directly. Runs in Shopify's
// sandboxed pixel context (no window.ADT_CONFIG, no document.cookie) - values
// are inlined directly, matching the same per-client substitution the other
// snippets already do.
function shopifyCustomPixelSnippet(apiUrl: string, pixelKey: string): string {
  return `const API_URL = '${apiUrl}';
const PIXEL_KEY = '${pixelKey}';

async function getVisitorId() {
  // Same cookie the main pixel (pixel.js) sets on the top-level page -
  // browser.cookie reads the real top-frame cookie jar, not a sandbox-local one.
  try {
    const existing = await browser.cookie.get('_adt_vid');
    if (existing) return existing;
  } catch (err) {
    console.error('[Kado pixel] cookie read failed', err);
  }
  const id = crypto.randomUUID();
  try {
    await browser.cookie.set('_adt_vid', id);
  } catch (err) {
    console.error('[Kado pixel] cookie write failed', err);
  }
  return id;
}

async function post(endpoint, body) {
  try {
    const anonymous_id = await getVisitorId();
    const res = await fetch(API_URL + endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ pixel_key: PIXEL_KEY, anonymous_id }, body)),
      keepalive: true,
    });
    console.log('[Kado pixel]', endpoint, 'sent, status', res.status);
  } catch (err) {
    console.error('[Kado pixel]', endpoint, 'failed', err);
  }
}

// checkout_completed fires right before Shopify redirects to the thank-you page.
// fetch+keepalive is still subject to the sandboxed pixel worker's own context
// being torn down mid-flight during that navigation - live data (2026-07-27,
// Nothing But Buckets) showed most identify() calls around checkout_completed
// never arriving despite keepalive being set. browser.sendBeacon is the sandbox's
// dedicated primitive for exactly this "about to navigate away" case (queued by
// the browser itself, not tied to the pixel context's lifetime), so use it here
// instead. Falls back to the fetch+keepalive path if sendBeacon is unavailable.
async function postBeacon(endpoint, body) {
  const anonymous_id = await getVisitorId();
  const payload = JSON.stringify(Object.assign({ pixel_key: PIXEL_KEY, anonymous_id }, body));
  try {
    if (browser.sendBeacon) {
      // Confirmed live (2026-07-28): sendBeacon called with a raw string (not
      // a Blob) sends Content-Type: text/plain, not application/json - the
      // server never parsed the body as JSON, so pixel_key/anonymous_id/email
      // all read as missing and every real checkout identify() call 400'd
      // instantly. This was the actual cause of the "identify() never
      // succeeds" gap, not the navigation-race the sendBeacon switch itself
      // was meant to fix - wrapping in a Blob with the right type is what
      // shopifyCheckoutSnippet's own send() below already does correctly.
      browser.sendBeacon(API_URL + endpoint, new Blob([payload], { type: 'application/json' }));
      console.log('[Kado pixel]', endpoint, 'sent via sendBeacon');
      return;
    }
  } catch (err) {
    console.error('[Kado pixel]', endpoint, 'sendBeacon failed, falling back', err);
  }
  try {
    const res = await fetch(API_URL + endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true,
    });
    console.log('[Kado pixel]', endpoint, 'sent via fetch, status', res.status);
  } catch (err) {
    console.error('[Kado pixel]', endpoint, 'failed', err);
  }
}

function send(eventType, product, value) {
  post('/track/event', {
    event_type: eventType,
    url: window.location.href,
    product_id: product ? String(product.id) : null,
    product_name: product ? product.name : null,
    value: value != null ? value : null,
  });
}

analytics.subscribe('product_added_to_cart', (event) => {
  // Confirmed live: a bundle/upsell app's own separate /cart/add call fires this
  // same event with a thinner cartLine shape than the main "Add to cart" button -
  // product.title missing, merchandise.price missing - which read as bare nulls
  // before. cost.totalAmount is the line's already-computed total (standard on
  // every cartLine regardless of which UI triggered the add), so it's a more
  // reliable value source than merchandise.price * quantity when that's absent.
  const line = event.data.cartLine;
  if (!line || !line.merchandise) return;
  const product = line.merchandise.product || {};
  const productId = product.id || null;
  if (!productId) return;
  const productName = product.title || line.merchandise.title || null;
  let value = null;
  if (line.cost && line.cost.totalAmount) {
    value = line.cost.totalAmount.amount;
  } else if (line.merchandise.price) {
    value = line.merchandise.price.amount * (line.quantity || 1);
  }
  send('add_to_cart', { id: productId, name: productName }, value);
});

analytics.subscribe('checkout_started', (event) => {
  const checkout = event.data.checkout;
  send('begin_checkout', null, checkout ? checkout.totalPrice.amount : null);
});

// Identify-only, deliberately not a second /track/conversion call here - the
// orders/create webhook (registered separately) already reliably records the
// purchase itself, and this event's checkout.order.id is a different ID format
// (Web Pixels GID) than the webhook's numeric Shopify order id, so sending it
// through here too would create a second, un-deduplicated purchase row instead
// of matching the webhook's. This just writes the email -> visitor link so
// whichever purchase record lands (from the webhook) can find it.
analytics.subscribe('checkout_completed', (event) => {
  const checkout = event.data.checkout;
  if (!checkout) return;
  // Phone-only checkouts (no email) still identify, by phone.
  const phone = checkout.phone
    || (checkout.shippingAddress && checkout.shippingAddress.phone)
    || (checkout.billingAddress && checkout.billingAddress.phone)
    || null;
  if (!checkout.email && !phone) return;
  postBeacon('/track/identify', {
    email: checkout.email || undefined,
    phone: phone || undefined,
    lead_type: 'checkout',
    page: window.location.href,
  });
});`;
}

function shopifyCheckoutSnippet(apiUrl: string, pixelKey: string): string {
  return `{% comment %}
  Add in: Settings → Checkout → Order status page → Additional scripts
{% endcomment %}

<script>
  (function() {
    var API_URL = '${apiUrl}';
    var PIXEL_KEY = '${pixelKey}';

    function getCookie(name) {
      return document.cookie.split('; ').reduce(function(acc, pair) {
        var parts = pair.split('=');
        return parts[0] === name ? parts[1] : acc;
      }, null);
    }

    function send(endpoint, data) {
      var payload = JSON.stringify(Object.assign({ pixel_key: PIXEL_KEY }, data));
      if (navigator.sendBeacon) {
        navigator.sendBeacon(API_URL + endpoint, new Blob([payload], { type: 'application/json' }));
      } else {
        var xhr = new XMLHttpRequest();
        xhr.open('POST', API_URL + endpoint, true);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send(payload);
      }
    }

    var visitorId = getCookie('_adt_vid');

    {% if checkout %}
      var email = '{{ checkout.email | escape }}';
      var orderId = '{{ checkout.order_id }}';
      var revenue = {{ checkout.total_price | money_without_currency | remove: ',' }};
      var productName = '{{ checkout.line_items.first.title | escape }}';

      if (email) {
        send('/track/identify', {
          anonymous_id: visitorId,
          email: email,
          lead_type: 'checkout',
          page: window.location.href
        });
      }

      {% if first_time_accessed %}
        if (email && revenue > 0) {
          send('/track/conversion', {
            anonymous_id: visitorId,
            email: email,
            revenue: revenue,
            product: productName,
            order_id: String(orderId),
            processor: 'shopify'
          });
        }
      {% endif %}
    {% endif %}
  })();
</script>`;
}

function useClientInvalidate(clientId: string) {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: ["clients"] });
    queryClient.invalidateQueries({ queryKey: ["client", clientId] });
  };
}

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

// ---------- General tab ----------

function ProfileSection({ clientId, client }: { clientId: string; client: Client }) {
  const queryClient = useQueryClient();
  const invalidateClient = useClientInvalidate(clientId);
  const [name, setName] = useState(client.name);
  const [currency, setCurrency] = useState(client.currency);
  const [gcgStart, setGcgStart] = useState((client.gcg_start_date ?? "").slice(0, 10));

  const nameMutation = useMutation({ mutationFn: () => updateClientName(clientId, name.trim()), onSuccess: invalidateClient });
  const nicheMutation = useMutation({ mutationFn: (niche: Niche) => updateClientNiche(clientId, niche), onSuccess: invalidateClient });
  const attributionMutation = useMutation({
    mutationFn: (model: Client["attribution_model"]) => updateAttributionModel(clientId, model),
    onSuccess: invalidateClient,
  });
  const currencyMutation = useMutation({ mutationFn: () => updateClientCurrency(clientId, currency), onSuccess: invalidateClient });
  // 2026-12-10: the day GCG started with this client.
  const gcgStartMutation = useMutation({
    mutationFn: (value: string | null) => updateGcgStartDate(clientId, value),
    onSuccess: (_, value) => {
      invalidateClient();
      queryClient.invalidateQueries({ queryKey: ["agency-overview"] });
      if (value === null) setGcgStart("");
    },
  });

  const dirty =
    name.trim() !== client.name ||
    currency !== client.currency ||
    gcgStart !== (client.gcg_start_date ?? "").slice(0, 10);
  const saving = nameMutation.isPending || currencyMutation.isPending || gcgStartMutation.isPending;
  const saveAll = async () => {
    if (name.trim() && name.trim() !== client.name) await nameMutation.mutateAsync();
    if (currency !== client.currency) await currencyMutation.mutateAsync();
    if (gcgStart !== (client.gcg_start_date ?? "").slice(0, 10)) await gcgStartMutation.mutateAsync(gcgStart || null);
  };
  const error = nameMutation.error ?? currencyMutation.error ?? gcgStartMutation.error ?? nicheMutation.error ?? attributionMutation.error;
  const saved = !dirty && (nameMutation.isSuccess || currencyMutation.isSuccess || gcgStartMutation.isSuccess);

  return (
    <SettingsCard
      id="profile"
      icon={Building2}
      title="Client profile"
      description="The basics Kado uses to label, report on and attribute this client."
      footer={
        <>
          <SaveNote ok={saved} error={error} />
          <Button size="sm" disabled={!dirty || !name.trim() || saving} onClick={() => saveAll().catch(() => {})}>
            {saving ? "Saving…" : "Save changes"}
          </Button>
        </>
      }
    >
      <SettingsRows>
        <SettingRow label="Client name">
          <Input className="w-full max-w-sm" value={name} onChange={(e) => setName(e.target.value)} />
        </SettingRow>
        <SettingRow label="Business type" description="Decides which report tabs and KPIs apply. Saves right away.">
          <Select value={client.niche} onValueChange={(v) => nicheMutation.mutate(v as Niche)}>
            <SelectTrigger className="w-full max-w-sm">
              <SelectValue>{(v: Niche) => NICHE_LABEL[v]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(NICHE_LABEL) as Niche[]).map((n) => (
                <SelectItem key={n} value={n}>
                  {NICHE_LABEL[n]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow label="Attribution model" description="Which touchpoint gets credit for a sale. Saves right away.">
          <Select value={client.attribution_model} onValueChange={(v) => attributionMutation.mutate(v as Client["attribution_model"])}>
            <SelectTrigger className="w-full max-w-sm">
              <SelectValue>{(v: Client["attribution_model"]) => ATTRIBUTION_LABEL[v]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(ATTRIBUTION_LABEL) as Client["attribution_model"][]).map((m) => (
                <SelectItem key={m} value={m}>
                  {ATTRIBUTION_LABEL[m]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow label="Reporting currency" description="Spend or revenue in another currency is converted to this.">
          <Input className="w-24 uppercase" maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value.toUpperCase())} />
        </SettingRow>
        <SettingRow
          label="Started with GCG"
          description={'Only orders from this day on count toward "Revenue generated since working with GCG". Until set, this client is left out of that total.'}
        >
          <div className="flex items-center gap-2">
            <Input className="w-44" type="date" value={gcgStart} onChange={(e) => setGcgStart(e.target.value)} />
            {gcgStart && (
              <Button size="sm" variant="ghost" onClick={() => setGcgStart("")}>
                Clear
              </Button>
            )}
          </div>
        </SettingRow>
      </SettingsRows>
    </SettingsCard>
  );
}

function NumberInput({
  value,
  onChange,
  prefix,
  suffix,
  placeholder,
  step = "1",
}: {
  value: string;
  onChange: (v: string) => void;
  prefix?: string;
  suffix?: string;
  placeholder?: string;
  step?: string;
}) {
  return (
    <div className="flex h-8 w-44 items-center overflow-hidden rounded-lg border border-input bg-transparent focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
      {prefix && <span className="pl-2.5 text-xs text-muted-foreground">{prefix}</span>}
      <input
        type="number"
        min={0}
        step={step}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-full min-w-0 flex-1 bg-transparent px-2 text-sm outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
      />
      {suffix && <span className="pr-2.5 text-xs text-muted-foreground">{suffix}</span>}
    </div>
  );
}

const numOrNull = (s: string) => (s.trim() === "" ? null : parseFloat(s));

function GoalsSection({ clientId, client }: { clientId: string; client: Client }) {
  const queryClient = useQueryClient();
  const invalidateClient = useClientInvalidate(clientId);
  const savedGoal = Number(client.monthly_revenue_goal ?? 0) > 0 ? String(Number(client.monthly_revenue_goal)) : "";
  const savedBudget = client.monthly_budget_target?.toString() ?? "";
  const savedDaily = client.daily_budget_target != null ? String(Number(client.daily_budget_target)) : "";
  const [dailyBudget, setDailyBudget] = useState(savedDaily);
  const dailyNum = numOrNull(dailyBudget);
  const dailyValid = dailyNum !== null && Number.isFinite(dailyNum) && dailyNum >= 0;
  const [dailyForPreview, setDailyForPreview] = useState<number | null>(null);
  // Kado changes these itself (a daily budget works out the month; a Slack raise lifts both).
  useEffect(() => setBudgetTarget(savedBudget), [savedBudget]);
  useEffect(() => setDailyBudget(savedDaily), [savedDaily]);
  useEffect(() => {
    const t = setTimeout(() => setDailyForPreview(dailyValid ? dailyNum : null), 350);
    return () => clearTimeout(t);
  }, [dailyNum, dailyValid]);
  const { data: dailyPreview, isFetching: previewing } = useQuery({
    queryKey: ["daily-budget-preview", clientId, dailyForPreview],
    queryFn: () => previewDailyBudget(clientId, dailyForPreview as number),
    enabled: dailyForPreview !== null,
  });
  const savedRoas = client.target_roas != null ? String(client.target_roas) : "";
  const savedCpa = client.target_cpa != null ? String(client.target_cpa) : "";
  const [revenueGoal, setRevenueGoal] = useState(savedGoal);
  const [budgetTarget, setBudgetTarget] = useState(savedBudget);
  const [targetRoas, setTargetRoas] = useState(savedRoas);
  const [targetCpa, setTargetCpa] = useState(savedCpa);

  const { data: recTarget } = useQuery({
    queryKey: ["recommendation-target", clientId],
    queryFn: () => getRecommendationTarget(clientId),
  });

  const save = useMutation({
    mutationFn: async () => {
      if (revenueGoal !== savedGoal) {
        const v = numOrNull(revenueGoal);
        // 2026-12-08: 0 = no goal, and every goal number is hidden app-wide.
        await updateRevenueGoal(clientId, v && Number.isFinite(v) && v > 0 ? v : 0);
      }
      if (dailyBudget !== savedDaily) await updateDailyBudget(clientId, dailyValid ? dailyNum : null);
      // A typed monthly figure counts only when no daily budget is set (the daily one works the month out).
      if (budgetTarget !== savedBudget && !dailyValid) await updateBudgetTarget(clientId, numOrNull(budgetTarget));
      if (targetRoas !== savedRoas || targetCpa !== savedCpa)
        await updateClientTargets(clientId, { target_roas: numOrNull(targetRoas), target_cpa: numOrNull(targetCpa) });
    },
    onSuccess: () => {
      invalidateClient();
      queryClient.invalidateQueries({ queryKey: ["pace", clientId] });
      queryClient.invalidateQueries({ queryKey: ["monthly-budget-history", clientId] });
      queryClient.invalidateQueries({ queryKey: ["recommendation-target", clientId] });
    },
  });
  const dirty = revenueGoal !== savedGoal || budgetTarget !== savedBudget || dailyBudget !== savedDaily || targetRoas !== savedRoas || targetCpa !== savedCpa;

  return (
    <SettingsCard
      id="goals"
      icon={Target}
      title="Goals & targets"
      description="What success looks like for this client. Powers pacing, alerts and the Pause and Budget recommendations."
      footer={
        <>
          <SaveNote ok={!dirty && save.isSuccess} error={save.error} />
          <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? "Saving…" : "Save changes"}
          </Button>
        </>
      }
    >
      <SettingsRows>
        <SettingRow
          label="Monthly revenue goal"
          description="Scales to whatever date range you view. Shows on Overview, reports and the pacing alert. Leave blank to hide goal tracking."
        >
          <NumberInput prefix="$" suffix="/ mo" placeholder="No goal" value={revenueGoal} onChange={setRevenueGoal} />
        </SettingRow>
        <SettingRow
          label="Daily ad budget"
          description="Account-wide, not per campaign. Kado works out the month's budget from it: what's already been spent this month plus this amount for every day left, including today. On the 1st of each month it becomes this amount x the days in that month. Powers headroom, pacing and the funding check on new tests."
        >
          <NumberInput prefix="$" suffix="/ day" placeholder="e.g. 150" value={dailyBudget} onChange={setDailyBudget} />
          {dailyValid && dailyPreview && dailyPreview.daily === Math.round((dailyNum as number) * 100) / 100 ? (
            <p className="text-xs text-muted-foreground">
              {new Date(`${dailyPreview.month}-15T12:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" })} budget:{" "}
              <span className="font-medium text-foreground">
                ${dailyPreview.monthly.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>{" "}
              ({dailyPreview.explanation.replace(/^[^:]*: /, "")})
            </p>
          ) : dailyValid && previewing ? (
            <p className="text-xs text-muted-foreground">Working out this month's budget…</p>
          ) : null}
        </SettingRow>
        <SettingRow
          label="Monthly ad budget"
          description={
            savedDaily
              ? "Worked out from the daily budget above. Type a monthly figure here instead (and clear the daily budget) to set the month by hand."
              : "Or set the month by hand. A daily budget above replaces it."
          }
        >
          <NumberInput prefix="$" suffix="/ mo" placeholder="e.g. 10000" value={budgetTarget} onChange={setBudgetTarget} />
        </SettingRow>
        <SettingRow
          label="Recommendation target"
          description={
            <>
              The ROAS bar every ad is judged against. Leave both blank to use the real ROAS of the last 30 settled days,
              never below break-even
              {recTarget?.breakEvenRoas != null ? ` (${recTarget.breakEvenRoas.toFixed(2)}x)` : ""}. A CPA is converted using
              the 30-day average order.
            </>
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <NumberInput
              suffix="x ROAS"
              step="0.05"
              placeholder={recTarget?.breakEvenRoas != null ? recTarget.breakEvenRoas.toFixed(2) : "e.g. 2.5"}
              value={targetRoas}
              onChange={setTargetRoas}
            />
            <span className="text-xs text-muted-foreground">or</span>
            <NumberInput prefix="$" suffix="CPA" step="0.01" placeholder="e.g. 35" value={targetCpa} onChange={setTargetCpa} />
          </div>
          {recTarget && (
            <Badge variant="secondary" className="font-normal">
              Now using: {recTarget.label}
            </Badge>
          )}
          <BreakEvenGuide clientId={clientId} />
        </SettingRow>
      </SettingsRows>
    </SettingsCard>
  );
}

function ProfitSection({ clientId, client }: { clientId: string; client: Client }) {
  const queryClient = useQueryClient();
  const invalidateClient = useClientInvalidate(clientId);
  const saved = {
    cogs: client.cogs_percent?.toString() ?? "",
    fee: client.payment_fee_percent?.toString() ?? "",
    ful: client.fulfillment_cost_flat?.toString() ?? "",
  };
  const [cogsPercent, setCogsPercent] = useState(saved.cogs);
  const [paymentFeePercent, setPaymentFeePercent] = useState(saved.fee);
  const [fulfillmentCostFlat, setFulfillmentCostFlat] = useState(saved.ful);
  const marginMutation = useMutation({
    mutationFn: () =>
      updateClientMargin(clientId, {
        cogs_percent: numOrNull(cogsPercent),
        payment_fee_percent: numOrNull(paymentFeePercent),
        fulfillment_cost_flat: numOrNull(fulfillmentCostFlat),
      }),
    onSuccess: () => {
      invalidateClient();
      queryClient.invalidateQueries({ queryKey: ["recommendation-target", clientId] });
      queryClient.invalidateQueries({ queryKey: ["client-costs", clientId] });
    },
  });
  const dirty = cogsPercent !== saved.cogs || paymentFeePercent !== saved.fee || fulfillmentCostFlat !== saved.ful;

  return (
    <SettingsCard
      icon={Percent}
      title="Profit margins"
      description='Without these, "Profit" in every report is revenue minus ad spend. Fill in what applies.'
      footer={
        <>
          <SaveNote ok={!dirty && marginMutation.isSuccess} error={marginMutation.error} />
          <Button size="sm" disabled={!dirty || marginMutation.isPending} onClick={() => marginMutation.mutate()}>
            {marginMutation.isPending ? "Saving…" : "Save changes"}
          </Button>
        </>
      }
    >
      <SettingsRows>
        <SettingRow label="Cost of goods" description="Share of revenue the product costs to make.">
          <NumberInput suffix="%" step="0.1" placeholder="e.g. 30" value={cogsPercent} onChange={setCogsPercent} />
        </SettingRow>
        <SettingRow label="Payment processing fee" description="Shopify Payments, Stripe and similar.">
          <NumberInput suffix="%" step="0.1" placeholder="e.g. 2.9" value={paymentFeePercent} onChange={setPaymentFeePercent} />
        </SettingRow>
        <SettingRow label="Fulfillment cost" description="Pick, pack and shipping, per order.">
          <NumberInput prefix="$" suffix="/ order" step="0.01" placeholder="e.g. 4.50" value={fulfillmentCostFlat} onChange={setFulfillmentCostFlat} />
        </SettingRow>
      </SettingsRows>
    </SettingsCard>
  );
}

function ReportsSection({ clientId, client }: { clientId: string; client: Client }) {
  const invalidateClient = useClientInvalidate(clientId);
  const reportScheduleMutation = useMutation({
    mutationFn: (frequency: Client["report_schedule_frequency"]) => updateReportSchedule(clientId, frequency),
    onSuccess: invalidateClient,
  });
  const slackTestMutation = useMutation({ mutationFn: () => sendSlackUpdateTest(clientId) });
  const diagnosticMutation = useMutation({
    mutationFn: (on: boolean) => updateDiagnosticAlerts(clientId, on),
    onSuccess: invalidateClient,
  });
  const preLaunchMutation = useMutation({
    mutationFn: (on: boolean) => updatePreLaunch(clientId, on),
    onSuccess: invalidateClient,
  });

  return (
    <SettingsCard icon={Mail} title="Reports & updates" description="Scheduled summaries for you and the client.">
      <SettingsRows>
        <SettingRow label="Report email" description="A summary sent to your login email: sales, ad spend, return on ad spend and orders (no profit). Saves right away.">
          <Select
            value={client.report_schedule_frequency}
            onValueChange={(v) => reportScheduleMutation.mutate(v as Client["report_schedule_frequency"])}
          >
            <SelectTrigger className="w-44">
              <SelectValue>{(v: Client["report_schedule_frequency"]) => REPORT_SCHEDULE_LABEL[v]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(REPORT_SCHEDULE_LABEL) as Client["report_schedule_frequency"][]).map((f) => (
                <SelectItem key={f} value={f}>
                  {REPORT_SCHEDULE_LABEL[f]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <SaveNote error={reportScheduleMutation.error} />
        </SettingRow>
        <SettingRow
          label="Slack weekly update"
          description="Every Monday at 8 AM ET in the team channel. The client summary is a draft there with Approve & send, Edit and Skip: nothing reaches the client without a click. A monthly recap goes out on the 1st the same way. Tests only go to the team channel."
        >
          <Button size="sm" variant="outline" disabled={slackTestMutation.isPending} onClick={() => slackTestMutation.mutate()}>
            <Send />
            {slackTestMutation.isPending ? "Sending…" : "Send test to team channel"}
          </Button>
          {slackTestMutation.isSuccess && <p className="text-xs text-status-good">Sent. Check the team channel.</p>}
          <SaveNote error={slackTestMutation.error} />
        </SettingRow>
        <SettingRow
          label="Ad account checks"
          description="Daily at 8 AM (client's timezone) in the team channel: creative fatigue, CPM jumps, Learning Limited ad sets, weak video hooks and the warm campaign monitor. Each issue posts once a week. Saves right away."
        >
          <Select
            value={client.diagnostic_alerts === false ? "off" : "on"}
            onValueChange={(v) => diagnosticMutation.mutate(v === "on")}
          >
            <SelectTrigger className="w-44">
              <SelectValue>{(v: string) => (v === "on" ? "On" : "Off")}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="on">On</SelectItem>
              <SelectItem value="off">Off</SelectItem>
            </SelectContent>
          </Select>
          <SaveNote error={diagnosticMutation.error} />
        </SettingRow>
        <SettingRow
          label="Pre-launch"
          description="For a brand that isn't selling yet. Tracking alerts stay off while there's no ad spend in the last 7 days, and come back on their own once ads run. Turning it on also clears the current tracking alerts. Saves right away."
        >
          <Select
            value={client.pre_launch ? "on" : "off"}
            onValueChange={(v) => preLaunchMutation.mutate(v === "on")}
          >
            <SelectTrigger className="w-44">
              <SelectValue>{(v: string) => (v === "on" ? "Pre-launch" : "Live")}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="off">Live</SelectItem>
              <SelectItem value="on">Pre-launch</SelectItem>
            </SelectContent>
          </Select>
          <SaveNote error={preLaunchMutation.error} />
        </SettingRow>
      </SettingsRows>
    </SettingsCard>
  );
}

// ---------- Tracking tab ----------

function TrackingSection({ clientId, client }: { clientId: string; client: Client }) {
  const apiUrl = API_URL;
  // Lead and service clients put the pixel on their site or funnel, not Shopify (2026-12-26).
  const [platform, setPlatform] = useState<"shopify" | "website">(
    !client.niche || client.niche === "ecommerce" || client.niche === "other" ? "shopify" : "website"
  );
  // One-time historical backfill. Reuses the webhook's recordPurchase path, so
  // orders already recorded are skipped, never double-counted.
  const shopifyImportMutation = useMutation({ mutationFn: (file: File) => importShopifyOrders(clientId, file) });

  return (
    <div className="flex flex-col gap-6">
      <SettingsCard
        icon={Code2}
        title="Kado pixel"
        description="Install once so Kado sees every visit, add to cart and purchase. It runs alongside the Meta pixel without conflicts."
        action={
          <div className="flex rounded-lg border border-border p-0.5 text-xs">
            {(["shopify", "website"] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPlatform(p)}
                className={cn(
                  "rounded-md px-2.5 py-1 transition-colors",
                  platform === p ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
                )}
              >
                {p === "shopify" ? "Shopify" : "Other website"}
              </button>
            ))}
          </div>
        }
      >
        <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-2 rounded-lg bg-muted/30 px-3 py-2.5 text-xs">
          <span className="text-muted-foreground">Pixel key</span>
          <span className="font-mono">{client.pixel_key}</span>
          <span className="ml-auto">
            <CopyButton text={client.pixel_key} label="Copy key" size="xs" />
          </span>
        </div>

        {platform === "website" ? (
          <ol className="flex flex-col">
            <Step n={1} title="Add the tag to every page">
              <p className="text-xs text-muted-foreground">
                In the shared header/footer template or a Google Tag Manager custom HTML tag, just before{" "}
                <code>&lt;/body&gt;</code>.
              </p>
              <CodeSnippet
                title="Website tag"
                code={`<script>\n  window.ADT_CONFIG = { apiUrl: '${apiUrl}', pixelKey: '${client.pixel_key}' };\n</script>\n<script src="${apiUrl}/pixel.js" async></script>`}
              />
            </Step>
            <Step n={2} title="Identify buyers">
              <p className="text-xs text-muted-foreground">
                Call <code>ADT.identify(email)</code> right before checkout completes, so purchases attribute back to the right visit.
              </p>
            </Step>
          </ol>
        ) : (
          <ol className="flex flex-col">
            <Step n={1} title="Register two order webhooks">
              <p className="text-xs text-muted-foreground">
                Shopify Admin → Settings → Notifications → Webhooks. Format JSON. Then paste the signing secret Shopify shows into
                the Shopify row under Integrations.
              </p>
              <div className="grid w-full min-w-0 grid-cols-1 gap-2">
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-[11px] text-muted-foreground">Order creation</span>
                  <CopyField value={`${apiUrl}/webhooks/shopify/${clientId}/orders`} />
                </div>
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-[11px] text-muted-foreground">Order refund</span>
                  <CopyField value={`${apiUrl}/webhooks/shopify/${clientId}/refunds`} />
                </div>
              </div>
            </Step>
            <Step n={2} title="Theme snippet">
              <p className="text-xs text-muted-foreground">
                Online Store → Themes → Edit code → <code>layout/theme.liquid</code>, just before <code>&lt;/body&gt;</code>.
              </p>
              <CodeSnippet title="theme.liquid" code={shopifyThemeSnippet(apiUrl, client.pixel_key)} />
            </Step>
            <Step n={3} title="Checkout script">
              <p className="text-xs text-muted-foreground">Settings → Checkout → Order status page → Additional scripts.</p>
              <CodeSnippet title="Order status page" code={shopifyCheckoutSnippet(apiUrl, client.pixel_key)} />
            </Step>
            <Step n={4} title="Custom pixel for add to cart and checkout">
              <p className="text-xs text-muted-foreground">
                Settings → Customer events → Add custom pixel. Paste, Save, then Connect. Works with any theme because it reads
                Shopify&apos;s own events.
              </p>
              <CodeSnippet title="Custom pixel" code={shopifyCustomPixelSnippet(apiUrl, client.pixel_key)} />
            </Step>
          </ol>
        )}
      </SettingsCard>

      <SettingsCard
        icon={Upload}
        title="Import past Shopify orders"
        description="The webhook only sees orders from the day it's added. Backfill history from Shopify Admin → Orders → Export (CSV for Excel). Safe to run more than once."
        footer={
          <>
            <input
              type="file"
              accept=".csv"
              id={`shopify-import-${clientId}`}
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) shopifyImportMutation.mutate(file);
                e.target.value = "";
              }}
            />
            <SaveNote error={shopifyImportMutation.error} />
            <Button
              size="sm"
              variant="outline"
              disabled={shopifyImportMutation.isPending}
              onClick={() => document.getElementById(`shopify-import-${clientId}`)?.click()}
            >
              <Upload />
              {shopifyImportMutation.isPending ? "Importing…" : "Upload order CSV"}
            </Button>
          </>
        }
      >
        {shopifyImportMutation.isSuccess ? (
          <div className="flex flex-col gap-1 text-xs">
            <p className="font-medium text-foreground">
              {shopifyImportMutation.data.imported} order{shopifyImportMutation.data.imported === 1 ? "" : "s"} imported,{" "}
              {shopifyImportMutation.data.skipped} skipped (already recorded, cancelled, or no email), out of{" "}
              {shopifyImportMutation.data.ordersInFile} in the file.
            </p>
            {shopifyImportMutation.data.refundsApplied > 0 && (
              <p className="text-muted-foreground">
                {shopifyImportMutation.data.refundsApplied} partial refund{shopifyImportMutation.data.refundsApplied === 1 ? "" : "s"} applied.
              </p>
            )}
            {shopifyImportMutation.data.errors.map((err, i) => (
              <p key={i} className="text-status-critical">
                {err}
              </p>
            ))}
          </div>
        ) : null}
      </SettingsCard>
    </div>
  );
}

interface IntegrationFieldDef {
  key: string;
  label: string;
  type?: "text" | "password" | "checkbox";
  optional?: boolean;
}
interface IntegrationDef {
  platform: string;
  label: string;
  category: string;
  fields: IntegrationFieldDef[];
  // Short teaser shown in the hover tooltip next to the row's label. Keep it
  // to 1-3 sentences — anything needing real step-by-step detail should set
  // guideSlug instead of trying to cram it in here (a tooltip that's too
  // long to read on hover defeats the point of it).
  helpText?: string;
  // When a platform's setup genuinely needs a multi-step walkthrough (OAuth
  // flows, creating an app in another platform's developer console, etc.),
  // this points at that entry's slug in help-content.ts's "Integration Setup
  // Guides" section. The tooltip icon becomes a real link to
  // /clients/:id/help?topic=<slug>, which deep-links straight to that guide,
  // forced open, instead of trying to fit the whole thing in a hover bubble.
  guideSlug?: string;
}

const INTEGRATIONS: IntegrationDef[] = [
  {
    platform: "shopify",
    label: "Shopify",
    category: "Payment Processors",
    fields: [
      { key: "shop_domain", label: "Shop domain" },
      { key: "webhook_secret", label: "Webhook signing secret", type: "password" },
      { key: "myshopify_domain", label: "Store's .myshopify.com address (optional)" },
      { key: "app_client_id", label: "Shopify app Client ID (optional)" },
      { key: "app_client_secret", label: "Shopify app Client secret (optional)", type: "password" },
    ],
    helpText:
      "Follow the walkthrough above this Integrations section first, it has the copy-paste tracking snippets. The webhook signing secret comes from that walkthrough. Optional: to pull Shopify's own sessions and conversion rate, create an app in Shopify's Dev Dashboard with the read_reports scope, install it on this store, and paste its Client ID and Client secret (app Settings) here with the store's .myshopify.com address (Shopify admin > Settings > Domains). Kado renews the access token automatically.",
  },
  {
    platform: "stripe",
    label: "Stripe",
    category: "Payment Processors",
    fields: [{ key: "webhook_secret", label: "Signing secret (whsec_...)", type: "password" }],
    helpText:
      "Stripe Dashboard → Developers → Webhooks → Add endpoint. Endpoint URL: /webhooks/stripe/<this client's ID, shown in the URL above>. Select charge.succeeded, charge.refunded, and checkout.session.completed, then paste the Signing secret (starts whsec_) it shows you into the field below.",
  },
  {
    platform: "paypal",
    label: "PayPal",
    category: "Payment Processors",
    fields: [
      { key: "client_id", label: "App Client ID" },
      { key: "client_secret", label: "App Client Secret", type: "password" },
      { key: "webhook_id", label: "Webhook ID" },
    ],
    helpText: "Needs a REST API app and a webhook created in the PayPal Developer Dashboard first.",
    guideSlug: "guide-paypal",
  },
  {
    platform: "square",
    label: "Square",
    category: "Payment Processors",
    fields: [
      { key: "signature_key", label: "Signature key", type: "password" },
      { key: "notification_url", label: "Notification URL" },
    ],
    helpText:
      "Square Developer Dashboard → your app → Webhooks → Add Endpoint. Notification URL: /webhooks/square/<this client's ID, shown in the URL above>, subscribed to payment.updated and refund.updated. Copy the Signature Key it shows into the field below, and the same URL into Notification URL here.",
  },
  {
    platform: "gohighlevel",
    label: "GoHighLevel",
    category: "Payment Processors",
    fields: [{ key: "webhook_secret", label: "Shared secret", type: "password" }],
    helpText: "GHL has no fixed webhook format, this is wired up by hand in their Workflow Builder.",
    guideSlug: "guide-gohighlevel",
  },
  {
    platform: "housecallpro",
    label: "Housecall Pro",
    category: "Payment Processors",
    fields: [{ key: "webhook_secret", label: "Signing secret", type: "password" }],
    helpText: "Requires Housecall Pro's MAX plan. Webhooks aren't on lower tiers.",
    guideSlug: "guide-housecallpro",
  },
  {
    platform: "facebook-ads",
    label: "Facebook Ads",
    category: "Ad Platforms",
    fields: [
      { key: "access_token", label: "Access token", type: "password" },
      { key: "ad_account_id", label: "Ad account ID" },
      { key: "pixel_id", label: "Pixel ID (for ads Kado builds)", optional: true },
      { key: "currency", label: "Ad account currency (e.g. USD, if different from reporting currency)", optional: true },
    ],
    helpText:
      "Pulls spend, impressions, clicks, and creative data from Meta. The Pixel ID only tells the ads Kado builds which pixel to optimize for; it never sends conversions to Meta. Needs a token with permission on this ad account (ads_read at minimum, ads_management if Budget Reallocation should push budget changes, not just recommend them). Meta Business Settings → System Users → your system user → Add Assets → assign this ad account → Generate New Token.",
  },
  {
    platform: "facebook-capi",
    label: "Facebook Conversions API",
    category: "Ad Platforms",
    fields: [
      { key: "pixel_id", label: "Pixel ID" },
      { key: "access_token", label: "Access token", type: "password" },
    ],
    helpText:
      "Sends Lead/Purchase events to Meta server-side for better ad optimization. Don't connect this if Shopify's Facebook & Instagram app already sends them, or purchases count twice. Needs a token with permission on this pixel. Meta Events Manager → Data Sources → your pixel → Settings gives you the Pixel ID; on that same screen, under Conversions API, click \"Generate access token\" for the token.",
  },
  {
    platform: "google-ads",
    label: "Google Ads",
    category: "Ad Platforms",
    fields: [
      { key: "customer_id", label: "Customer ID" },
      { key: "login_customer_id", label: "Login customer ID (MCC)", optional: true },
      { key: "refresh_token", label: "Refresh token", type: "password", optional: true },
      { key: "conversion_action_purchase", label: "Purchase conversion action", optional: true },
      { key: "conversion_action_lead", label: "Lead conversion action", optional: true },
      { key: "currency", label: "Ad account currency (e.g. USD, if different from reporting currency)", optional: true },
    ],
    helpText:
      "Two setup paths depending on this client's account. Fill in the wrong fields and it fails to sync silently. See the full guide before connecting.",
    guideSlug: "guide-google-ads",
  },
  {
    platform: "bing-ads",
    label: "Bing / Microsoft Ads",
    category: "Ad Platforms",
    fields: [
      { key: "customer_id", label: "Customer ID" },
      { key: "account_id", label: "Account ID" },
      { key: "refresh_token", label: "Refresh token", type: "password" },
      { key: "currency", label: "Ad account currency (e.g. USD, if different from reporting currency)", optional: true },
    ],
    helpText: "Same OAuth-refresh-token pattern as Google Ads, Microsoft's own account IDs.",
    guideSlug: "guide-bing-ads",
  },
  {
    platform: "tiktok-ads",
    label: "TikTok Ads",
    category: "Ad Platforms",
    fields: [
      { key: "access_token", label: "Access token", type: "password" },
      { key: "advertiser_id", label: "Advertiser ID" },
      { key: "pixel_code", label: "Pixel code" },
      { key: "currency", label: "Ad account currency (e.g. USD, if different from reporting currency)", optional: true },
    ],
    helpText:
      "TikTok Ads Manager → Assets → Events → your pixel gives the Pixel Code. TikTok Business Center → your app → generate an Access Token scoped to this Advertiser ID (found top-left of Ads Manager once that account is selected).",
  },
  {
    platform: "snapchat-ads",
    label: "Snapchat Ads",
    category: "Ad Platforms",
    fields: [
      { key: "access_token", label: "Access token", type: "password" },
      { key: "pixel_id", label: "Pixel ID" },
      { key: "ad_account_id", label: "Ad account ID" },
      { key: "currency", label: "Ad account currency (e.g. USD, if different from reporting currency)", optional: true },
    ],
    helpText:
      "Snapchat Ads Manager → Business Details gives the Ad Account ID. Events Manager → your pixel → Settings gives the Pixel ID. The Access Token comes from Snapchat's Business API OAuth flow for that ad account.",
  },
  {
    platform: "pinterest-ads",
    label: "Pinterest Ads",
    category: "Ad Platforms",
    fields: [
      { key: "access_token", label: "Access token", type: "password" },
      { key: "ad_account_id", label: "Ad account ID" },
      { key: "currency", label: "Ad account currency (e.g. USD, if different from reporting currency)", optional: true },
    ],
    helpText:
      "Pinterest Ads Manager → Account Settings shows the Ad Account ID (a numeric string). The Access Token comes from a Pinterest-verified app's OAuth flow, scoped to ads:read (and ads:write if this app should also manage budgets).",
  },
  {
    platform: "linkedin-ads",
    label: "LinkedIn Ads",
    category: "Ad Platforms",
    fields: [
      { key: "access_token", label: "Access token", type: "password" },
      { key: "account_id", label: "Sponsored account ID", optional: true },
      { key: "conversion_id_purchase", label: "Purchase conversion ID", optional: true },
      { key: "conversion_id_lead", label: "Lead conversion ID", optional: true },
      { key: "currency", label: "Ad account currency (e.g. USD, if different from reporting currency)", optional: true },
    ],
    helpText:
      "LinkedIn Campaign Manager → Account Assets → Sponsored Accounts shows the Sponsored account ID. Conversion IDs (optional, only for sending conversions back to LinkedIn) are under Account Assets → Conversion Tracking → the specific conversion action.",
  },
  {
    platform: "reddit-ads",
    label: "Reddit Ads",
    category: "Ad Platforms",
    fields: [
      { key: "access_token", label: "Access token", type: "password" },
      { key: "account_id", label: "Account ID" },
      { key: "currency", label: "Ad account currency (e.g. USD, if different from reporting currency)", optional: true },
    ],
    helpText:
      "Reddit Ads Manager → Account Settings shows the Account ID. The Access Token comes from Reddit's Ads API OAuth flow for that account.",
  },
  {
    platform: "twilio",
    label: "Twilio",
    category: "Call Tracking",
    fields: [
      { key: "account_sid", label: "Account SID" },
      { key: "auth_token", label: "Auth token", type: "password" },
      { key: "voice_intelligence_service_sid", label: "Voice Intelligence Service SID (for call transcription)", optional: true },
    ],
    helpText:
      "Both Account SID and Auth Token are on the Twilio Console home screen after logging in. The Voice Intelligence Service SID is optional and only needed for automatic call transcription: Twilio Console → Voice → Intelligence → create a service, then copy its SID here.",
  },
  {
    platform: "customers-ai",
    label: "Customers.ai",
    category: "CRM & Remarketing",
    fields: [{ key: "webhook_secret", label: "Shared secret", type: "password" }],
    helpText: "Also needs Customers.ai's own separate tracking pixel installed on the site. Easy to miss.",
    guideSlug: "guide-customers-ai",
  },
  {
    platform: "klaviyo",
    label: "Klaviyo",
    category: "CRM & Remarketing",
    fields: [
      { key: "api_key", label: "API key", type: "password" },
      { key: "list_id", label: "List ID" },
    ],
    helpText:
      "Klaviyo → Settings → API Keys → Create Private API Key (needs campaigns/lists/profiles scopes). List ID is under Lists & Segments → open the specific list → the gear icon shows its List ID.",
  },
  {
    platform: "judgeme",
    label: "Judge.me reviews",
    category: "CRM & Remarketing",
    fields: [
      { key: "shop_domain", label: "Shop domain (store.myshopify.com)" },
      { key: "api_token", label: "Private API token", type: "password" },
    ],
    helpText:
      "Read-only: Kado pulls published reviews nightly at 3:40 AM ET (and right after you save) so the weekly creative plan can quote real customer reviews. Token: Judge.me admin, Settings, Integrations, View API token, Private API token. Shop domain is the .myshopify.com domain (Shopify admin, Settings, Domains). Kado keeps reviewer names as first name and last initial only, never emails.",
  },
  {
    platform: "alerts",
    label: "Alerts (Slack / Email / SMS)",
    category: "Alerts",
    fields: [
      { key: "slack_webhook_url", label: "Team Slack webhook (private GCG channel)", optional: true },
      { key: "slack_client_webhook_url", label: "Client Slack webhook (channel shared with the client)", optional: true },
      { key: "alert_email", label: "Alert email (GCG team address only)", optional: true },
      { key: "alert_phone", label: "Alert phone (GCG team phone only; SMS needs Twilio + a tracking number above)", optional: true },
    ],
    helpText:
      "Slack: for each channel, create an Incoming Webhook (Slack → Apps → Incoming Webhooks → Add to Slack → pick the channel) and paste the URL it gives you. The TEAM webhook (your private GCG channel) gets every alert plus the Monday 8am weekly update (client's timezone). Every client message (weekly summary, monthly recap, goal hit, records, new winning ad, ICA questions) is posted in the team channel as a draft with Approve & send, Edit and Skip; it reaches the client channel only after a click. Clients never get profit, ROI, recommendations, tracking problems or cart data. Alert email and SMS go to the GCG team only: the email must be on a GCG domain and the phone on the team phone list (Team page). SMS needs Twilio connected above plus at least one tracking number provisioned.",
  },
  {
    platform: "bigquery",
    label: "BigQuery Export",
    category: "Data Warehouse",
    fields: [
      { key: "project_id", label: "GCP project ID" },
      { key: "dataset_id", label: "Dataset ID (must already exist)" },
      { key: "service_account_key", label: "Service account key (paste the full JSON key file)", type: "password" },
    ],
    helpText: "Needs a GCP service account with BigQuery roles and a JSON key created first.",
    guideSlug: "guide-bigquery",
  },
];

// Brand chip for an integration row: real ad-platform logos where we have
// them, otherwise a neutral initial.
const INTEGRATION_ICON_KEY: Record<string, string> = {
  "facebook-ads": "facebook",
  "facebook-capi": "facebook",
  "google-ads": "google",
  "bing-ads": "bing",
  "tiktok-ads": "tiktok",
  "snapchat-ads": "snapchat",
  "pinterest-ads": "pinterest",
  "linkedin-ads": "linkedin",
  "reddit-ads": "reddit",
  klaviyo: "klaviyo",
};

function IntegrationRow({
  clientId,
  def,
  connected,
  savedConfig,
}: {
  clientId: string;
  def: IntegrationDef;
  connected: boolean;
  savedConfig: Record<string, unknown> | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  // Seeded from what the API returned (never secrets: GET /integrations redacts
  // them), re-seeded each time the row opens so it reflects the latest save.
  const [values, setValues] = useState<Record<string, string>>({});
  const queryClient = useQueryClient();

  const openRow = () => {
    if (!open) {
      const seeded: Record<string, string> = {};
      for (const f of def.fields) {
        const saved = savedConfig?.[f.key];
        if (f.type !== "password" && typeof saved === "string") seeded[f.key] = saved;
        else if (typeof saved === "boolean") seeded[f.key] = String(saved);
      }
      setValues(seeded);
    }
    setOpen((o) => !o);
  };

  // Shopify: result of the sessions/conversion sync that runs on save.
  const [syncNote, setSyncNote] = useState<{ ok: boolean; text: string } | null>(null);
  const mutation = useMutation({
    mutationFn: () => saveIntegration(clientId, def.platform, values),
    onSuccess: (result) => {
      const sync = (result as { analytics_sync?: { ok: boolean; days?: number; error?: string } } | null)?.analytics_sync;
      setSyncNote(
        sync
          ? sync.ok
            ? { ok: true, text: `Connected to Shopify analytics: pulled ${sync.days ?? 0} days of sessions and conversion data.` }
            : { ok: false, text: `Saved, but Shopify analytics didn't connect: ${sync.error}` }
          : null
      );
      queryClient.invalidateQueries({ queryKey: ["integrations", clientId] });
      queryClient.invalidateQueries({ queryKey: ["webhook-receipts", clientId] });
      setOpen(false);
      setValues({});
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: () => deleteIntegration(clientId, def.platform),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["integrations", clientId] });
      setOpen(false);
      setValues({});
      setConfirmingDisconnect(false);
    },
  });

  // A blank password field is fine once connected: the backend keeps the stored
  // secret (resolveIntegrationFields in clients.ts). Only a first connect needs it.
  const requiredFilled = def.fields.every((f) => f.optional || values[f.key]?.trim() || (f.type === "password" && connected));
  const iconKey = INTEGRATION_ICON_KEY[def.platform] ?? def.label;
  const checkboxes = def.fields.filter((f) => f.type === "checkbox");
  const inputs = def.fields.filter((f) => f.type !== "checkbox");

  // Deep link from the setup checklist (?focus=integration-<platform>): open this row.
  const focus = useSearchParams().get("focus");
  useEffect(() => {
    // A link click opens the row: state set from the URL on purpose.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (focus === `integration-${def.platform}` && !open) openRow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  return (
    <li id={`integration-${def.platform}`} className={cn("scroll-mt-20 transition-colors", open && "bg-muted/20")}>
      <div className="flex items-center gap-3 px-5 py-3">
        <PlatformIcon platform={iconKey} size="lg" />
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button type="button" onClick={openRow} className="truncate text-left text-sm font-medium">
            {def.label}
          </button>
          {def.helpText && (
            <InfoTooltip text={def.helpText} href={def.guideSlug ? `/clients/${clientId}/help?topic=${def.guideSlug}` : undefined} />
          )}
        </div>
        <span
          className={cn(
            "flex items-center gap-1.5 text-xs",
            connected ? "text-status-good" : "text-muted-foreground"
          )}
        >
          <span className={cn("size-1.5 rounded-full", connected ? "bg-status-good" : "bg-muted-foreground/40")} />
          {connected ? "Connected" : "Not connected"}
        </span>
        <Button size="xs" variant={connected ? "ghost" : "outline"} onClick={openRow}>
          {open ? "Close" : connected ? "Manage" : "Connect"}
          <ChevronRight className={cn("transition-transform", open && "rotate-90")} />
        </Button>
      </div>
      {syncNote && (
        <p className={cn("px-5 pb-3 text-xs", syncNote.ok ? "text-status-good" : "text-status-critical")}>{syncNote.text}</p>
      )}
      {open && (
        <div className="flex flex-col gap-4 border-t border-border px-5 py-4 md:pl-16">
          <div className="grid gap-3 sm:grid-cols-2">
            {inputs.map((f) => {
              const isSavedSecret = f.type === "password" && connected;
              return (
                <div key={f.key} className="flex min-w-0 flex-col gap-1">
                  <label className="text-xs font-medium">
                    {f.label}
                    {f.optional && <span className="font-normal text-muted-foreground"> (optional)</span>}
                  </label>
                  <Input
                    type={f.type === "password" ? "password" : "text"}
                    placeholder={isSavedSecret ? "Saved. Leave blank to keep" : undefined}
                    value={values[f.key] ?? ""}
                    onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  />
                </div>
              );
            })}
          </div>
          {checkboxes.map((f) => (
            <label key={f.key} className="flex items-start gap-2 text-xs">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={values[f.key] === "true"}
                onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.checked ? "true" : "false" }))}
              />
              {f.label}
            </label>
          ))}
          {mutation.isError && (
            <p className="text-xs text-status-critical">{(mutation.error as Error).message || "Failed to save. Check the values and try again."}</p>
          )}
          {disconnectMutation.isError && <p className="text-xs text-status-critical">Failed to disconnect. Try again.</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={!requiredFilled || mutation.isPending} onClick={() => mutation.mutate()}>
              {mutation.isPending ? "Saving…" : connected ? "Save changes" : "Connect"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            {connected && !confirmingDisconnect && (
              <Button size="sm" variant="ghost" className="ml-auto text-status-critical" onClick={() => setConfirmingDisconnect(true)}>
                Disconnect
              </Button>
            )}
            {connected && confirmingDisconnect && (
              <span className="ml-auto flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Stop syncing this integration?</span>
                <Button size="sm" variant="destructive" disabled={disconnectMutation.isPending} onClick={() => disconnectMutation.mutate()}>
                  {disconnectMutation.isPending ? "Disconnecting…" : "Disconnect"}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmingDisconnect(false)}>
                  Keep
                </Button>
              </span>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

function IntegrationsSection({ clientId }: { clientId: string }) {
  const { data: integrations, isLoading } = useQuery({
    queryKey: ["integrations", clientId],
    queryFn: () => getIntegrations(clientId),
  });
  const connectedPlatforms = new Set((integrations ?? []).map((i) => i.platform.replace(/_/g, "-")));
  const configByPlatform = new Map((integrations ?? []).map((i) => [i.platform.replace(/_/g, "-"), i.config]));
  const categories = Array.from(new Set(INTEGRATIONS.map((i) => i.category)));
  const connectedCount = INTEGRATIONS.filter((d) => connectedPlatforms.has(d.platform)).length;

  if (isLoading) return <Skeleton className="h-64 w-full rounded-xl" />;
  return (
    <div className="flex flex-col gap-6">
      <p className="text-xs text-muted-foreground">
        {connectedCount} of {INTEGRATIONS.length} connected. Open a row to connect or change it. Secrets are never shown again
        after saving.
      </p>
      {categories.map((category) => {
        const defs = INTEGRATIONS.filter((i) => i.category === category);
        const n = defs.filter((d) => connectedPlatforms.has(d.platform)).length;
        return (
          <SettingsCard
            key={category}
            title={category}
            action={n > 0 ? <Badge variant="secondary">{n} connected</Badge> : undefined}
            flush
          >
            <ul className="flex flex-col divide-y divide-border">
              {defs.map((def) => (
                <IntegrationRow
                  key={def.platform}
                  clientId={clientId}
                  def={def}
                  connected={connectedPlatforms.has(def.platform)}
                  savedConfig={configByPlatform.get(def.platform)}
                />
              ))}
            </ul>
          </SettingsCard>
        );
      })}
    </div>
  );
}

function TrackingNumbersSection({ clientId }: { clientId: string }) {
  const [phoneNumber, setPhoneNumber] = useState("");
  const [forwardTo, setForwardTo] = useState("");
  const queryClient = useQueryClient();

  const { data: numbers, isLoading } = useQuery({
    queryKey: ["tracking-numbers", clientId],
    queryFn: () => getTrackingNumbers(clientId),
  });

  const mutation = useMutation({
    mutationFn: () => createTrackingNumber(clientId, { phone_number: phoneNumber.trim(), forward_to: forwardTo.trim() }),
    onSuccess: () => {
      setPhoneNumber("");
      setForwardTo("");
      queryClient.invalidateQueries({ queryKey: ["tracking-numbers", clientId] });
    },
  });

  return (
    <SettingsCard title="Call Tracking Numbers" icon={Phone}>
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          Numbers purchased in the client&apos;s own Twilio account (this app never buys numbers or touches billing).
          Register them here so dynamic number insertion can assign one per visitor.
        </p>

        {isLoading && <Skeleton className="h-16 w-full" />}
        {!isLoading && numbers?.length === 0 && (
          <p className="text-xs text-muted-foreground">No tracking numbers registered yet.</p>
        )}
        {numbers && numbers.length > 0 && (
          <div className="flex flex-col gap-2">
            {numbers.map((n) => (
              <div key={n.id} className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-sm">
                <span className="font-medium">{n.phone_number}</span>
                <span className="text-xs text-muted-foreground">forwards to {n.forward_to}</span>
                <Badge variant={n.status === "assigned" ? "secondary" : "outline"} className="text-[10px]">
                  {n.status}
                </Badge>
              </div>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-muted/30 p-3">
          <div className="flex flex-col gap-1">
            <FieldLabel>Tracking number</FieldLabel>
            <Input className="w-40" value={phoneNumber} onChange={(e) => setPhoneNumber(e.target.value)} placeholder="+15551234567" />
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>Forwards to</FieldLabel>
            <Input className="w-40" value={forwardTo} onChange={(e) => setForwardTo(e.target.value)} placeholder="+15557654321" />
          </div>
          {mutation.isError && <p className="text-xs text-status-critical">Failed to register number.</p>}
          <Button size="sm" disabled={!phoneNumber.trim() || !forwardTo.trim() || mutation.isPending} onClick={() => mutation.mutate()}>
            Add number
          </Button>
        </div>
      </div>
    </SettingsCard>
  );
}

function TagWebhookSection({ clientId }: { clientId: string }) {
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

  const { data: integrations } = useQuery({
    queryKey: ["integrations", clientId],
    queryFn: () => getIntegrations(clientId),
  });
  const hasSecret = integrations?.some((i) => i.platform === "tag_webhook");

  const mutation = useMutation({
    mutationFn: () => generateTagWebhookSecret(clientId),
    onSuccess: (integration) => setRevealedSecret(integration.config.webhook_secret),
  });

  return (
    <SettingsCard title="CRM / Zapier Tag Webhook" icon={Tag}>
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          Lets an external CRM or a Zapier &quot;Webhooks&quot; action apply a tag to a lead by email, used for
          revenue that closes outside this software (see Tags & Stages). Requires a secret so only calls that know
          it can apply tags.
        </p>
        <CodeSnippet title="Request" code={`POST ${apiUrl}/webhooks/tags/${clientId}\n{ "secret": "...", "email": "...", "tag_name": "..." }`} />
        {revealedSecret ? (
          <div className="flex flex-col gap-1">
            <FieldLabel>Secret (copy it now, it won&apos;t be shown again)</FieldLabel>
            <CopyField value={revealedSecret} />
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {hasSecret ? "A secret is already configured for this client." : "No secret configured yet."}
          </p>
        )}
        <div>
          <Button size="sm" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? "Generating…" : hasSecret ? "Regenerate secret" : "Generate secret"}
          </Button>
        </div>
      </div>
    </SettingsCard>
  );
}

function OutboundWebhooksSection({ clientId }: { clientId: string }) {
  const [targetUrl, setTargetUrl] = useState("");
  const [eventTypes, setEventTypes] = useState<string[]>([]);
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const { data: subscriptions, isLoading } = useQuery({
    queryKey: ["webhook-subscriptions", clientId],
    queryFn: () => getWebhookSubscriptions(clientId),
  });

  const createMutation = useMutation({
    mutationFn: () => createWebhookSubscription(clientId, { target_url: targetUrl.trim(), event_types: eventTypes }),
    onSuccess: (sub) => {
      setRevealedSecret(sub.signing_secret);
      setTargetUrl("");
      setEventTypes([]);
      queryClient.invalidateQueries({ queryKey: ["webhook-subscriptions", clientId] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteWebhookSubscription(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["webhook-subscriptions", clientId] }),
  });

  function toggleEvent(value: string) {
    setEventTypes((prev) => (prev.includes(value) ? prev.filter((v) => v !== value) : [...prev, value]));
  }

  return (
    <SettingsCard title="Outbound Webhooks" icon={Webhook}>
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          Push events (a sale, an opted-in lead, a qualified call) to your own endpoint as they happen, HMAC-signed.
          Deliveries aren&apos;t retried. A failed delivery is logged and dropped.
        </p>

        {isLoading && <Skeleton className="h-16 w-full" />}
        {!isLoading && subscriptions?.length === 0 && (
          <p className="text-xs text-muted-foreground">No webhook subscriptions yet.</p>
        )}
        {subscriptions && subscriptions.length > 0 && (
          <div className="flex flex-col gap-2">
            {subscriptions.map((sub) => (
              <div key={sub.id} className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
                <div className="flex flex-col gap-1">
                  <span className="truncate text-sm font-medium">{sub.target_url}</span>
                  <div className="flex flex-wrap gap-1">
                    {sub.event_types.map((et) => (
                      <Badge key={et} variant="outline" className="text-[10px]">
                        {et}
                      </Badge>
                    ))}
                  </div>
                </div>
                <Button size="xs" variant="ghost" onClick={() => deleteMutation.mutate(sub.id)}>
                  ×
                </Button>
              </div>
            ))}
          </div>
        )}

        {revealedSecret && (
          <div className="flex flex-col gap-1">
            <FieldLabel>Signing secret for the subscription just created (copy it now)</FieldLabel>
            <CopyField value={revealedSecret} />
          </div>
        )}

        <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3">
          <div className="flex flex-col gap-1">
            <FieldLabel>Target URL</FieldLabel>
            <Input
              className="w-full"
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder="https://yourapp.com/webhooks/ad-tracking"
            />
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>Events</FieldLabel>
            <div className="flex flex-wrap gap-3">
              {OUTBOUND_WEBHOOK_EVENT_TYPES.map((et) => (
                <label key={et.value} className="flex items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    checked={eventTypes.includes(et.value)}
                    onChange={() => toggleEvent(et.value)}
                  />
                  {et.label}
                </label>
              ))}
            </div>
          </div>
          {createMutation.isError && <p className="text-xs text-status-critical">Failed to create subscription.</p>}
          <div>
            <Button
              size="sm"
              disabled={!targetUrl.trim() || eventTypes.length === 0 || createMutation.isPending}
              onClick={() => createMutation.mutate()}
            >
              Add subscription
            </Button>
          </div>
        </div>
      </div>
    </SettingsCard>
  );
}

const MECHANISM_LABEL: Record<string, string> = {
  session_id: "Same session",
  phone_number: "Matched phone",
  ip: "Matched IP",
  manual: "Manually linked",
};

function IdentityLinksSection({ clientId }: { clientId: string }) {
  const [primaryEmail, setPrimaryEmail] = useState("");
  const [linkedEmail, setLinkedEmail] = useState("");
  const queryClient = useQueryClient();

  const { data: links, isLoading } = useQuery({
    queryKey: ["identity-links", clientId],
    queryFn: () => getIdentityLinks(clientId),
  });

  const mutation = useMutation({
    mutationFn: () =>
      createIdentityLink(clientId, { primary_email: primaryEmail.trim(), linked_email: linkedEmail.trim() }),
    onSuccess: () => {
      setPrimaryEmail("");
      setLinkedEmail("");
      queryClient.invalidateQueries({ queryKey: ["identity-links", clientId] });
    },
  });

  return (
    <SettingsCard title="Identity Links" icon={Link2}>
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          Cross-device matching links a returning visitor automatically when it can (same session, a matched phone
          number or IP), but an exact-match-only system will sometimes miss a real person across two devices. Use
          this to manually tell it two leads are the same person; their sessions and purchases stay separate rows,
          this just records that they belong together.
        </p>

        {isLoading && <Skeleton className="h-16 w-full" />}
        {!isLoading && links?.length === 0 && <p className="text-xs text-muted-foreground">No links yet.</p>}
        {links && links.length > 0 && (
          <div className="flex flex-col gap-2">
            {links.map((l) => (
              <div key={l.id} className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-sm">
                <span className="truncate">
                  {l.primary_email} <span className="text-muted-foreground">&harr;</span> {l.linked_email}
                </span>
                <Badge variant="outline" className="shrink-0 text-[10px]">
                  {MECHANISM_LABEL[l.mechanism] ?? l.mechanism}
                </Badge>
              </div>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-muted/30 p-3">
          <div className="flex flex-col gap-1">
            <FieldLabel>First lead&apos;s email</FieldLabel>
            <Input className="w-56" value={primaryEmail} onChange={(e) => setPrimaryEmail(e.target.value)} placeholder="lead@example.com" />
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>Second lead&apos;s email</FieldLabel>
            <Input className="w-56" value={linkedEmail} onChange={(e) => setLinkedEmail(e.target.value)} placeholder="same-person@example.com" />
          </div>
          {mutation.isError && <p className="text-xs text-status-critical">{(mutation.error as Error).message}</p>}
          <Button
            size="sm"
            disabled={!primaryEmail.trim() || !linkedEmail.trim() || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            Link
          </Button>
        </div>
      </div>
    </SettingsCard>
  );
}

function DangerZoneSection({ clientId, clientName }: { clientId: string; clientName: string }) {
  const [confirmText, setConfirmText] = useState("");
  const router = useRouter();
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: () => deleteClient(clientId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["clients"] });
      router.push("/agency");
    },
  });

  return (
    <SettingsCard tone="danger" icon={AlertTriangle} title="Delete this client">
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          Permanently deletes this client and everything tied to it: sessions, leads, purchases, integrations,
          reports. This cannot be undone. Type <span className="font-medium text-foreground">{clientName}</span> to
          confirm.
        </p>
        <Input
          className="w-64"
          value={confirmText}
          onChange={(e) => setConfirmText(e.target.value)}
          placeholder={clientName}
        />
        {mutation.isError && (
          <p className="text-xs text-status-critical">{(mutation.error as Error).message}</p>
        )}
        <div>
          <Button
            variant="destructive"
            size="sm"
            disabled={confirmText !== clientName || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? "Deleting…" : "Delete this client"}
          </Button>
        </div>
      </div>
    </SettingsCard>
  );
}

// Step 40 — a shareable, unauthenticated read-only report link (user's explicit
// choice over a real client-role login). Regenerating overwrites/revokes the
// previous token immediately; the link's actual page is /share/[token], outside
// this app's login gate entirely (see app-shell.tsx's PUBLIC_PATH_PREFIXES).
const CHANNEL_STATUS: Record<SlackChannelStatus["status"], string> = {
  created: "Created just now",
  found: "Ready",
  webhook: "Posting through a webhook",
  needs_invite: "Exists, but Kado isn't in it. Invite the Kado app to the channel.",
};

function SlackChannelsSection({ clientId }: { clientId: string }) {
  const queryClient = useQueryClient();
  const build = useMutation({
    mutationFn: () => buildSlackChannels(clientId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["integrations", clientId] }),
  });
  const rows = build.data ? [build.data.team, build.data.client] : [];
  return (
    <SettingsCard
      id="slack-channels"
      icon={Hash}
      title="Slack channels"
      description="Kado builds two private channels per client: gcg-<brand> for the team and client-<brand> shared with the client. Safe to run again: it reuses channels that already exist and adds anyone missing."
      footer={
        <>
          <SaveNote error={build.error} />
          <Button size="sm" disabled={build.isPending} onClick={() => build.mutate()}>
            <Hash />
            {build.isPending ? "Building…" : "Build or check channels"}
          </Button>
        </>
      }
    >
      {rows.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {rows.map((r) => (
            <li key={r.name} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-sm">
              <span className="font-mono text-xs">#{r.name}</span>
              <span className={cn("text-xs", r.status === "needs_invite" ? "text-status-warning" : "text-status-good")}>
                {CHANNEL_STATUS[r.status]}
              </span>
            </li>
          ))}
          {build.data?.notes.map((n, i) => (
            <li key={i} className="text-xs text-muted-foreground">
              {n}
            </li>
          ))}
        </ul>
      ) : null}
    </SettingsCard>
  );
}

function ShareLinkSection({ clientId, client }: { clientId: string; client: Client }) {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["client", clientId] });
  const generate = useMutation({ mutationFn: () => generateShareLink(clientId), onSuccess: invalidate });
  const revoke = useMutation({ mutationFn: () => revokeShareLink(clientId), onSuccess: invalidate });

  const shareUrl = client.public_share_token
    ? `${typeof window !== "undefined" ? window.location.origin : ""}/share/${client.public_share_token}`
    : null;

  return (
    <SettingsCard title="Public Share Link" icon={Share2}>
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          A clean, read-only overview report this client can view with no login: sales, ad spend, return on ad spend and orders. No profit or ROI.
          No integration or credential details are ever exposed through it.
        </p>
        {shareUrl ? (
          <div className="flex flex-col gap-2">
            <CopyField value={shareUrl} />
            <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={generate.isPending} onClick={() => generate.mutate()}>
              Regenerate (revokes old link)
            </Button>
            <Button size="sm" variant="outline" disabled={revoke.isPending} onClick={() => revoke.mutate()}>
              Revoke
            </Button>
            </div>
          </div>
        ) : (
          <Button size="sm" disabled={generate.isPending} onClick={() => generate.mutate()}>
            {generate.isPending ? "Generating…" : "Generate share link"}
          </Button>
        )}
      </div>
    </SettingsCard>
  );
}

// Step 58 — white-label branding shown on the public share link. No file-upload
// storage exists in this app, so the logo is a URL the agency hosts themselves —
// same "paste a URL" pattern as every other asset field here. Both fields are
// independently clearable back to this app's own default branding.
function BrandingSection({ clientId, client }: { clientId: string; client: Client }) {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["client", clientId] });
  const [accentColor, setAccentColor] = useState(client.brand_accent_color ?? "");

  const logoMutation = useMutation({
    mutationFn: (url: string | null) => updateClientBranding(clientId, { brand_logo_url: url }),
    onSuccess: invalidate,
  });
  const accentMutation = useMutation({
    mutationFn: () =>
      updateClientBranding(clientId, {
        brand_accent_color: accentColor.trim() === "" ? null : accentColor.trim(),
      }),
    onSuccess: invalidate,
  });
  const accentDirty = accentColor !== (client.brand_accent_color ?? "");

  return (
    <SettingsCard title="White-Label Branding" icon={Palette}>
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          Replace this app&apos;s own logo/name on the public share link above with your own. Leave blank to use the
          default branding.
        </p>
        <LogoUploadField
          label="Logo"
          value={client.brand_logo_url}
          onChange={(url) => logoMutation.mutate(url)}
        />
        {logoMutation.isError && <p className="text-xs text-status-critical">{(logoMutation.error as Error).message}</p>}

        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <FieldLabel>Accent color</FieldLabel>
            <div className="flex items-center gap-2">
              <input
                type="color"
                className="h-9 w-9 cursor-pointer rounded-md border border-border bg-transparent p-0.5"
                value={/^#[0-9a-fA-F]{6}$/.test(accentColor) ? accentColor : "#3987e5"}
                onChange={(e) => setAccentColor(e.target.value)}
              />
              <Input
                className="w-28 uppercase"
                placeholder="#3987e5"
                value={accentColor}
                onChange={(e) => setAccentColor(e.target.value)}
              />
            </div>
          </div>
          <Button size="sm" disabled={!accentDirty || accentMutation.isPending} onClick={() => accentMutation.mutate()}>
            Save
          </Button>
        </div>
        {accentMutation.isError && <p className="text-xs text-status-critical">{(accentMutation.error as Error).message}</p>}
      </div>
    </SettingsCard>
  );
}

// Step 41 — a URL builder (pure client-side, no backend needed for construction
// itself) plus a naming-mismatch check that catches likely TYPOS between a
// session's utm_campaign and an ad platform's own campaign_name, preventing the
// UTM-tagging-mismatch problem at the source instead of only surfacing it after
// the fact via the funnel breakdown's "unmatched" flag (a known, deliberate scope
// cut documented since Step 7).
function UtmToolsSection({ clientId }: { clientId: string }) {
  const [baseUrl, setBaseUrl] = useState("");
  const [source, setSource] = useState("");
  const [medium, setMedium] = useState("cpc");
  const [campaign, setCampaign] = useState("");
  const [content, setContent] = useState("");
  const [term, setTerm] = useState("");

  const { data: mismatches, isLoading } = useQuery({
    queryKey: ["utm-mismatches", clientId],
    queryFn: () => getUtmMismatches(clientId),
  });

  let builtUrl = "";
  if (baseUrl.trim()) {
    try {
      const url = new URL(baseUrl.trim());
      if (source) url.searchParams.set("utm_source", source);
      if (medium) url.searchParams.set("utm_medium", medium);
      if (campaign) url.searchParams.set("utm_campaign", campaign);
      if (content) url.searchParams.set("utm_content", content);
      if (term) url.searchParams.set("utm_term", term);
      builtUrl = url.toString();
    } catch {
      builtUrl = "";
    }
  }

  return (
    <SettingsCard title="UTM Builder & Naming Check" icon={LinkIcon}>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap gap-2">
          <div className="flex flex-col gap-1">
            <FieldLabel>Destination URL</FieldLabel>
            <Input className="w-64" placeholder="https://example.com/page" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>Source</FieldLabel>
            <Input className="w-32" placeholder="facebook" value={source} onChange={(e) => setSource(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>Medium</FieldLabel>
            <Input className="w-28" value={medium} onChange={(e) => setMedium(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>Campaign</FieldLabel>
            <Input className="w-40" placeholder="Match your ad platform exactly" value={campaign} onChange={(e) => setCampaign(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>Content (optional)</FieldLabel>
            <Input className="w-32" value={content} onChange={(e) => setContent(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>Term (optional)</FieldLabel>
            <Input className="w-32" value={term} onChange={(e) => setTerm(e.target.value)} />
          </div>
        </div>

        {builtUrl && (
          <CopyField value={builtUrl} />
        )}

        <div className="flex flex-col gap-2 border-t border-border pt-3">
          <p className="text-sm font-medium">Possible naming mismatches (last 90 days)</p>
          {isLoading && <Skeleton className="h-16 w-full" />}
          {!isLoading && (!mismatches || mismatches.length === 0) && (
            <p className="text-xs text-muted-foreground">No likely typos found between session tagging and ad platform campaign names.</p>
          )}
          {mismatches && mismatches.length > 0 && (
            <div className="flex flex-col gap-1.5">
              {mismatches.map((m, i) => (
                <p key={i} className="rounded-md border border-status-warning/40 bg-status-warning/10 px-3 py-2 text-xs text-status-warning">
                  Session tag &quot;{m.sessionCampaign}&quot; ({m.platform}) doesn&apos;t exactly match your ad platform&apos;s &quot;{m.closestAdCostsCampaign}&quot;,
                  likely just a typo ({m.editDistance} character{m.editDistance === 1 ? "" : "s"} different).
                </p>
              ))}
            </div>
          )}
        </div>
      </div>
    </SettingsCard>
  );
}

type TabKey = "general" | "tracking" | "integrations" | "sharing" | "advanced" | "danger";

const TAB_INFO: Record<TabKey, { label: string; icon: LucideIcon; blurb: string }> = {
  general: { label: "General", icon: SlidersHorizontal, blurb: "Profile, goals, margins and scheduled reports." },
  tracking: { label: "Tracking setup", icon: Code2, blurb: "Install the Kado pixel and bring in past orders." },
  integrations: { label: "Integrations", icon: Plug, blurb: "Ad platforms, payment processors, CRM and alerts." },
  sharing: { label: "People & sharing", icon: Users2, blurb: "Who can see this client, their Slack channels, and the public report link." },
  advanced: { label: "Advanced", icon: Wrench, blurb: "Call tracking, webhooks, identity links, UTMs and the audit log." },
  danger: { label: "Danger zone", icon: AlertTriangle, blurb: "Actions that can't be undone." },
};

export function SettingsClient({ clientId }: { clientId: string }) {
  const { data: client, isLoading } = useQuery({ queryKey: ["client", clientId], queryFn: () => getClient(clientId) });
  const [tab, setTab] = useState<TabKey>("general");
  const keys = (Object.keys(TAB_INFO) as TabKey[]).filter((k) => k !== "danger" || client?.is_owner);
  // Deep links (setup checklist): ?tab=<tab>&focus=<element id>. Opens the tab,
  // scrolls to the card or integration and outlines it for a moment.
  const params = useSearchParams();
  const wantTab = params.get("tab");
  const focus = params.get("focus");
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (wantTab && wantTab in TAB_INFO) setTab(wantTab as TabKey);
  }, [wantTab]);
  useEffect(() => {
    if (!focus) return;
    let tries = 0;
    const t = setInterval(() => {
      const el = document.getElementById(focus);
      if (el || ++tries > 20) clearInterval(t);
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      el.classList.add("ring-2", "ring-primary");
      setTimeout(() => el.classList.remove("ring-2", "ring-primary"), 2500);
    }, 150);
    return () => clearInterval(t);
  }, [focus, wantTab]);
  const info = TAB_INFO[tab];

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-4 md:p-6">
      <div>
        <ClientKicker clientId={clientId} />
        <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
        <p className="mt-0.5 text-sm text-muted-foreground">Manage how Kado tracks, reports on and connects to {client?.name ?? "this client"}.</p>
      </div>

      {isLoading && <Skeleton className="h-96 w-full rounded-xl" />}
      {client && (
        <div className="flex flex-col gap-6 md:flex-row md:items-start md:gap-8">
          <aside className="md:w-52 md:shrink-0">
            <SettingsNav
              items={keys.map((k) => ({ key: k, label: TAB_INFO[k].label, icon: TAB_INFO[k].icon, danger: k === "danger" }))}
              active={tab}
              onChange={setTab}
            />
          </aside>

          <div className="flex min-w-0 flex-1 flex-col gap-6">
            <div>
              <h2 className="text-base font-semibold">{info.label}</h2>
              <p className="text-xs text-muted-foreground">{info.blurb}</p>
            </div>

            {tab === "general" && (
              <>
                <ProfileSection clientId={clientId} client={client} />
                <GoalsSection clientId={clientId} client={client} />
                <ProfitSection clientId={clientId} client={client} />
                <RealCostsSection clientId={clientId} />
                <TitleCostsSection clientId={clientId} />
                <ReportsSection clientId={clientId} client={client} />
              </>
            )}

            {tab === "tracking" && <TrackingSection clientId={clientId} client={client} />}

            {tab === "integrations" && (
              <>
                <IntegrationsSection clientId={clientId} />
                <WebhookStatusSection clientId={clientId} />
              </>
            )}

            {tab === "sharing" && (
              <>
                <ClientPeopleSection clientId={clientId} myRole={client.my_role ?? (client.is_owner ? "owner" : null)} />
                <SlackChannelsSection clientId={clientId} />
                <ShareLinkSection clientId={clientId} client={client} />
                <BrandingSection clientId={clientId} client={client} />
              </>
            )}

            {tab === "advanced" && (
              <>
                <TrackingNumbersSection clientId={clientId} />
                <TagWebhookSection clientId={clientId} />
                <OutboundWebhooksSection clientId={clientId} />
                <IdentityLinksSection clientId={clientId} />
                <UtmToolsSection clientId={clientId} />
                <AuditLogSection queryKey={["client-audit-log", clientId]} fetcher={() => getClientAuditLog(clientId)} />
              </>
            )}

            {tab === "danger" && client.is_owner && <DangerZoneSection clientId={clientId} clientName={client.name} />}
          </div>
        </div>
      )}
    </div>
  );
}
