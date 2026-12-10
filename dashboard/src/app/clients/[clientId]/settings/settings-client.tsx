"use client";

import { ClientPeopleSection } from "@/components/client-people-section";
import { WebhookStatusSection } from "@/components/webhook-status-section";
import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  SlidersHorizontal,
  Plug,
  Users2,
  Wrench,
  AlertTriangle,
  type LucideIcon,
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
  updateClientBranding,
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
  OUTBOUND_WEBHOOK_EVENT_TYPES,
  Client,
  Niche,
} from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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

function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
      <code>{children}</code>
    </pre>
  );
}

// A CodeBlock plus a Copy button, tracking its own "Copied!" flash — three
// separate install snippets on this page each need this (generic website tag,
// Shopify theme snippet, Shopify checkout script), same pattern
// UtmToolsSection's single copy button already uses.
function CopyBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-wrap items-start gap-2">
      <CodeBlock>{code}</CodeBlock>
      <Button
        size="xs"
        variant="outline"
        onClick={() => {
          navigator.clipboard.writeText(code);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? "Copied!" : "Copy"}
      </Button>
    </div>
  );
}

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

function GeneralSection({ clientId, client }: { clientId: string; client: Client }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(client.name);
  const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

  const invalidateClient = () => {
    queryClient.invalidateQueries({ queryKey: ["clients"] });
    queryClient.invalidateQueries({ queryKey: ["client", clientId] });
  };
  const nameMutation = useMutation({
    mutationFn: () => updateClientName(clientId, name.trim()),
    onSuccess: invalidateClient,
  });
  const nicheMutation = useMutation({
    mutationFn: (niche: Niche) => updateClientNiche(clientId, niche),
    onSuccess: invalidateClient,
  });
  const attributionMutation = useMutation({
    mutationFn: (model: Client["attribution_model"]) => updateAttributionModel(clientId, model),
    onSuccess: invalidateClient,
  });

  const [cogsPercent, setCogsPercent] = useState(client.cogs_percent?.toString() ?? "");
  const [paymentFeePercent, setPaymentFeePercent] = useState(client.payment_fee_percent?.toString() ?? "");
  const [fulfillmentCostFlat, setFulfillmentCostFlat] = useState(client.fulfillment_cost_flat?.toString() ?? "");
  const marginMutation = useMutation({
    mutationFn: () =>
      updateClientMargin(clientId, {
        cogs_percent: cogsPercent.trim() === "" ? null : parseFloat(cogsPercent),
        payment_fee_percent: paymentFeePercent.trim() === "" ? null : parseFloat(paymentFeePercent),
        fulfillment_cost_flat: fulfillmentCostFlat.trim() === "" ? null : parseFloat(fulfillmentCostFlat),
      }),
    onSuccess: () => {
      invalidateClient();
      queryClient.invalidateQueries({ queryKey: ["recommendation-target", clientId] });
    },
  });

  const [targetRoas, setTargetRoas] = useState(client.target_roas != null ? String(client.target_roas) : "");
  const [targetCpa, setTargetCpa] = useState(client.target_cpa != null ? String(client.target_cpa) : "");
  const { data: recTarget } = useQuery({
    queryKey: ["recommendation-target", clientId],
    queryFn: () => getRecommendationTarget(clientId),
  });
  const invalidateTargets = () => {
    invalidateClient();
    queryClient.invalidateQueries({ queryKey: ["recommendation-target", clientId] });
  };
  const targetsMutation = useMutation({
    mutationFn: () =>
      updateClientTargets(clientId, {
        target_roas: targetRoas.trim() === "" ? null : parseFloat(targetRoas),
        target_cpa: targetCpa.trim() === "" ? null : parseFloat(targetCpa),
      }),
    onSuccess: invalidateTargets,
  });

  const [budgetTarget, setBudgetTarget] = useState(client.monthly_budget_target?.toString() ?? "");
  const budgetMutation = useMutation({
    mutationFn: () => updateBudgetTarget(clientId, budgetTarget.trim() === "" ? null : parseFloat(budgetTarget)),
    onSuccess: invalidateClient,
  });

  // 2026-12-08: 0 = no goal, and every goal number is hidden app-wide.
  const [revenueGoal, setRevenueGoal] = useState(
    Number(client.monthly_revenue_goal ?? 0) > 0 ? String(Number(client.monthly_revenue_goal)) : ""
  );
  const revenueGoalMutation = useMutation({
    mutationFn: (value: number) => updateRevenueGoal(clientId, value),
    onSuccess: (_, value) => {
      invalidateClient();
      queryClient.invalidateQueries({ queryKey: ["pace", clientId] });
      if (value === 0) setRevenueGoal("");
    },
  });

  // 2026-12-10: the day GCG started with this client.
  const [gcgStart, setGcgStart] = useState((client.gcg_start_date ?? "").slice(0, 10));
  const gcgStartMutation = useMutation({
    mutationFn: (value: string | null) => updateGcgStartDate(clientId, value),
    onSuccess: (_, value) => {
      invalidateClient();
      queryClient.invalidateQueries({ queryKey: ["agency-overview"] });
      if (value === null) setGcgStart("");
    },
  });

  const slackTestMutation = useMutation({ mutationFn: () => sendSlackUpdateTest(clientId) });

  const [currency, setCurrency] = useState(client.currency);
  const currencyMutation = useMutation({
    mutationFn: () => updateClientCurrency(clientId, currency),
    onSuccess: invalidateClient,
  });

  const reportScheduleMutation = useMutation({
    mutationFn: (frequency: Client["report_schedule_frequency"]) => updateReportSchedule(clientId, frequency),
    onSuccess: invalidateClient,
  });

  // One-time historical backfill — separate from the live webhook above, which
  // only ever sees orders placed after it was registered. Reuses the exact same
  // recordPurchase/recordRefund path as that webhook, so a CSV that overlaps with
  // when the webhook went live just gets silently skipped as a duplicate rather
  // than double-counted.
  const shopifyImportMutation = useMutation({
    mutationFn: (file: File) => importShopifyOrders(clientId, file),
  });

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>General</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 px-0">
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <FieldLabel>Client name</FieldLabel>
            <Input className="w-64" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <Button
            size="sm"
            disabled={!name.trim() || name.trim() === client.name || nameMutation.isPending}
            onClick={() => nameMutation.mutate()}
          >
            Save
          </Button>
        </div>

        <div className="flex flex-wrap items-end gap-4">
          <div className="flex flex-col gap-1">
            <FieldLabel>Niche</FieldLabel>
            <Select value={client.niche} onValueChange={(v) => nicheMutation.mutate(v as Niche)}>
              <SelectTrigger className="w-56">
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
            <p className="text-xs text-muted-foreground">Controls which report tabs and KPIs apply.</p>
          </div>

          <div className="flex flex-col gap-1">
            <FieldLabel>Attribution model</FieldLabel>
            <Select
              value={client.attribution_model}
              onValueChange={(v) => attributionMutation.mutate(v as Client["attribution_model"])}
            >
              <SelectTrigger className="w-44">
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
            <p className="text-xs text-muted-foreground">Which touchpoint gets credit for a sale.</p>
          </div>

          <div className="flex flex-col gap-1">
            <FieldLabel>Reporting currency</FieldLabel>
            <div className="flex items-center gap-2">
              <Input
                className="w-20 uppercase"
                maxLength={3}
                value={currency}
                onChange={(e) => setCurrency(e.target.value.toUpperCase())}
              />
              <Button
                size="sm"
                disabled={currency === client.currency || currencyMutation.isPending}
                onClick={() => currencyMutation.mutate()}
              >
                Save
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Ad spend/revenue in a different currency is converted to this automatically.
            </p>
            {currencyMutation.isError && (
              <p className="text-xs text-status-critical">{(currencyMutation.error as Error).message}</p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <FieldLabel>Scheduled report email</FieldLabel>
            <Select
              value={client.report_schedule_frequency}
              onValueChange={(v) => reportScheduleMutation.mutate(v as Client["report_schedule_frequency"])}
            >
              <SelectTrigger className="w-44">
                <SelectValue>
                  {(v: Client["report_schedule_frequency"]) => REPORT_SCHEDULE_LABEL[v]}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(REPORT_SCHEDULE_LABEL) as Client["report_schedule_frequency"][]).map((f) => (
                  <SelectItem key={f} value={f}>
                    {REPORT_SCHEDULE_LABEL[f]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">Sends a performance summary to your login email.</p>
          </div>
        </div>

        <div className="flex flex-col gap-3 border-t border-border pt-4">
          <div className="flex flex-col gap-1">
            <FieldLabel>Website install</FieldLabel>
            <p className="text-xs text-muted-foreground">
              Paste on every page (shared header/footer template, or a Google Tag Manager custom HTML tag),
              ideally right before <code>&lt;/body&gt;</code>. Then call{" "}
              <code>ADT.identify(email)</code> right before checkout completes so purchases attribute back
              to the right session. This runs independently of any native Meta/Facebook pixel already on
              the site, different cookies, different endpoints, safe to run both at once.
            </p>
            <CopyBlock
              code={`<script>\n  window.ADT_CONFIG = { apiUrl: '${apiUrl}', pixelKey: '${client.pixel_key}' };\n</script>\n<script src="${apiUrl}/pixel.js" async></script>`}
            />
          </div>

          <div className="flex flex-col gap-3 border-t border-border pt-3">
            <p className="text-sm font-medium">Shopify</p>
            <p className="text-xs text-muted-foreground">
              Shopify&apos;s checkout is a separate, script-restricted flow from the rest of the theme, so it
              needs its own snippet plus a webhook, in this order:
            </p>
            <ol className="flex list-decimal flex-col gap-3 pl-4 text-xs text-muted-foreground">
              <li>
                Register a webhook: Shopify Admin → Settings → Notifications → Webhooks. Create two: event{" "}
                <code>Order creation</code> → URL <code>{`${apiUrl}/webhooks/shopify/${clientId}/orders`}</code>,
                and event <code>Order refund</code> → URL{" "}
                <code>{`${apiUrl}/webhooks/shopify/${clientId}/refunds`}</code>, both format JSON. Paste
                the signing secret Shopify shows you into the Shopify row under Integrations below.
              </li>
              <li>
                <p>
                  Theme snippet: Online Store → Themes → Edit code → <code>layout/theme.liquid</code>,
                  paste just before <code>&lt;/body&gt;</code>:
                </p>
                <div className="mt-1">
                  <CopyBlock code={shopifyThemeSnippet(apiUrl, client.pixel_key)} />
                </div>
              </li>
              <li>
                <p>Checkout script: Settings → Checkout → Order status page → Additional scripts:</p>
                <div className="mt-1">
                  <CopyBlock code={shopifyCheckoutSnippet(apiUrl, client.pixel_key)} />
                </div>
              </li>
              <li>
                <p>
                  Add to cart / checkout tracking: <strong>Settings → Customer events → Add custom pixel</strong>.
                  Themes vary in how &quot;Add to cart&quot; actually works under the hood (some submit a real
                  form, many modern ones call Shopify&apos;s cart API directly via JavaScript instead), so this
                  step catches it reliably either way, straight from Shopify&apos;s own event system rather
                  than guessing at the page&apos;s markup. Paste into the pixel&apos;s Code box, Save, then
                  Connect. Runs independently in its own sandbox, doesn&apos;t conflict with Meta&apos;s pixel
                  or any other pixel already connected here.
                </p>
                <div className="mt-1">
                  <CopyBlock code={shopifyCustomPixelSnippet(apiUrl, client.pixel_key)} />
                </div>
              </li>
            </ol>

            <div className="flex flex-col gap-2 border-t border-border pt-3">
              <p className="text-sm font-medium">Import past orders</p>
              <p className="text-xs text-muted-foreground">
                The webhook above only ever sees orders placed after it&apos;s registered, it can&apos;t see
                anything from before today. To backfill history, export orders from Shopify Admin →{" "}
                <strong>Orders → Export</strong> (pick a date range, format &quot;CSV for Excel, Numbers, or other
                spreadsheet programs&quot;) and upload the file here. Safe to run more than once: orders already
                recorded are skipped, never duplicated.
              </p>
              <div className="flex items-center gap-2">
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
                <Button
                  size="sm"
                  variant="outline"
                  disabled={shopifyImportMutation.isPending}
                  onClick={() => document.getElementById(`shopify-import-${clientId}`)?.click()}
                >
                  {shopifyImportMutation.isPending ? "Importing…" : "Upload order export CSV"}
                </Button>
              </div>
              {shopifyImportMutation.isError && (
                <p className="text-xs text-status-critical">{(shopifyImportMutation.error as Error).message}</p>
              )}
              {shopifyImportMutation.isSuccess && (
                <div className="rounded-md border border-border bg-muted/40 p-3 text-xs">
                  <p className="font-medium text-foreground">
                    {shopifyImportMutation.data.imported} order{shopifyImportMutation.data.imported === 1 ? "" : "s"}{" "}
                    imported, {shopifyImportMutation.data.skipped} skipped (already recorded, cancelled, or no
                    email), out of {shopifyImportMutation.data.ordersInFile} in the file.
                  </p>
                  {shopifyImportMutation.data.refundsApplied > 0 && (
                    <p className="mt-1 text-muted-foreground">
                      {shopifyImportMutation.data.refundsApplied} partial refund
                      {shopifyImportMutation.data.refundsApplied === 1 ? "" : "s"} applied.
                    </p>
                  )}
                  {shopifyImportMutation.data.errors.length > 0 && (
                    <div className="mt-2 flex flex-col gap-0.5 text-status-critical">
                      {shopifyImportMutation.data.errors.map((err, i) => (
                        <p key={i}>{err}</p>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <p className="text-sm font-medium">True profit margin</p>
          <p className="text-xs text-muted-foreground">
            Every report's "Profit" figure is revenue minus ad spend only unless these are set. Fill in what applies,
            leave blank to skip.
          </p>
          <div className="flex flex-wrap items-end gap-4">
            <div className="flex flex-col gap-1">
              <FieldLabel>Cost of goods (% of revenue)</FieldLabel>
              <Input
                className="w-40"
                type="number"
                min={0}
                step="0.1"
                placeholder="e.g. 30"
                value={cogsPercent}
                onChange={(e) => setCogsPercent(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <FieldLabel>Payment processing fee (%)</FieldLabel>
              <Input
                className="w-40"
                type="number"
                min={0}
                step="0.1"
                placeholder="e.g. 2.9"
                value={paymentFeePercent}
                onChange={(e) => setPaymentFeePercent(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <FieldLabel>Fulfillment cost ($ per order)</FieldLabel>
              <Input
                className="w-40"
                type="number"
                min={0}
                step="0.01"
                placeholder="e.g. 4.50"
                value={fulfillmentCostFlat}
                onChange={(e) => setFulfillmentCostFlat(e.target.value)}
              />
            </div>
            <Button size="sm" disabled={marginMutation.isPending} onClick={() => marginMutation.mutate()}>
              Save margin
            </Button>
          </div>
          {marginMutation.isError && (
            <p className="text-xs text-status-critical">{(marginMutation.error as Error).message}</p>
          )}
        </div>

        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <p className="text-sm font-medium">Recommendation target</p>
          <p className="text-xs text-muted-foreground">
            The bar Pause and Budget recommendations judge every ad, ad set and campaign against (blended ROAS). Leave
            both blank to use the brand&apos;s own best recent blended ROAS (the better of the last 30 or 60 days
            {recTarget?.baselineRoas != null ? `, currently ${recTarget.baselineRoas.toFixed(2)}x` : ""}), never below
            break-even from the margins above
            {recTarget?.breakEvenRoas != null ? ` (${recTarget.breakEvenRoas.toFixed(2)}x)` : ""}. A target CPA is
            converted to ROAS using your 30-day average order value
            {recTarget?.aov != null ? ` (${recTarget.aov.toFixed(2)})` : ""}.
          </p>
          <div className="flex flex-wrap items-end gap-4">
            <div className="flex flex-col gap-1">
              <FieldLabel>Target ROAS (x)</FieldLabel>
              <Input
                className="w-40"
                type="number"
                min={0}
                step="0.05"
                placeholder={recTarget?.breakEvenRoas != null ? recTarget.breakEvenRoas.toFixed(2) : "e.g. 2.5"}
                value={targetRoas}
                onChange={(e) => setTargetRoas(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <FieldLabel>Target CPA ($ per sale)</FieldLabel>
              <Input
                className="w-40"
                type="number"
                min={0}
                step="0.01"
                placeholder="e.g. 35"
                value={targetCpa}
                onChange={(e) => setTargetCpa(e.target.value)}
              />
            </div>
            <Button size="sm" disabled={targetsMutation.isPending} onClick={() => targetsMutation.mutate()}>
              Save target
            </Button>
          </div>
          {recTarget && <p className="text-xs text-muted-foreground">Now using: {recTarget.label}.</p>}
          {targetsMutation.isError && (
            <p className="text-xs text-status-critical">{(targetsMutation.error as Error).message}</p>
          )}
        </div>

        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <p className="text-sm font-medium">Monthly ad-spend budget</p>
          <p className="text-xs text-muted-foreground">
            Account-wide, not per campaign. Powers the Budget Pacing card on Overview.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1">
              <FieldLabel>Target ($ / month)</FieldLabel>
              <Input
                className="w-40"
                type="number"
                min={0}
                step="1"
                placeholder="e.g. 10000"
                value={budgetTarget}
                onChange={(e) => setBudgetTarget(e.target.value)}
              />
            </div>
            <Button size="sm" disabled={budgetMutation.isPending} onClick={() => budgetMutation.mutate()}>
              Save target
            </Button>
          </div>
          {budgetMutation.isError && (
            <p className="text-xs text-status-critical">{(budgetMutation.error as Error).message}</p>
          )}
        </div>
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <p className="text-sm font-medium">Monthly revenue goal</p>
          <p className="text-xs text-muted-foreground">
            Store revenue you&apos;re aiming for each month. It scales to whatever date range you&apos;re viewing (e.g. a 7-day
            range gets 7 days&apos; worth) and powers the goal progress on Overview&apos;s Trend &amp; pace card, the Full Report,
            report emails, the Data Export and the &quot;pacing below goal&quot; alert. Leave it at 0 to hide all goal tracking.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1">
              <FieldLabel>Goal ($ / month)</FieldLabel>
              <Input
                className="w-40"
                type="number"
                min={0}
                step="1"
                placeholder="0 (no goal)"
                value={revenueGoal}
                onChange={(e) => setRevenueGoal(e.target.value)}
              />
            </div>
            <Button
              size="sm"
              disabled={revenueGoalMutation.isPending}
              onClick={() => {
                const v = revenueGoal.trim() === "" ? 0 : parseFloat(revenueGoal);
                revenueGoalMutation.mutate(Number.isFinite(v) && v > 0 ? v : 0);
              }}
            >
              Save goal
            </Button>
            {Number(client.monthly_revenue_goal ?? 0) > 0 && (
              <Button size="sm" variant="outline" disabled={revenueGoalMutation.isPending} onClick={() => revenueGoalMutation.mutate(0)}>
                Clear goal
              </Button>
            )}
          </div>
          {revenueGoalMutation.isSuccess && <p className="text-xs text-status-good">Saved.</p>}
          {revenueGoalMutation.isError && (
            <p className="text-xs text-status-critical">{(revenueGoalMutation.error as Error).message}</p>
          )}
        </div>
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <p className="text-sm font-medium">Started with GCG</p>
          <p className="text-xs text-muted-foreground">
            The day GCG started working with this client. The Agency Overview&apos;s &quot;Revenue generated since working with
            GCG&quot; only counts orders from this day on, so sales from before they signed don&apos;t count as ours. Until
            it&apos;s set, this client is left out of that total.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1">
              <FieldLabel>Start date</FieldLabel>
              <Input className="w-44" type="date" value={gcgStart} onChange={(e) => setGcgStart(e.target.value)} />
            </div>
            <Button
              size="sm"
              disabled={gcgStartMutation.isPending || gcgStart === ""}
              onClick={() => gcgStartMutation.mutate(gcgStart)}
            >
              Save start date
            </Button>
            {client.gcg_start_date && (
              <Button size="sm" variant="outline" disabled={gcgStartMutation.isPending} onClick={() => gcgStartMutation.mutate(null)}>
                Clear
              </Button>
            )}
          </div>
          {gcgStartMutation.isSuccess && <p className="text-xs text-status-good">Saved.</p>}
          {gcgStartMutation.isError && (
            <p className="text-xs text-status-critical">{(gcgStartMutation.error as Error).message}</p>
          )}
        </div>
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <p className="text-sm font-medium">Slack weekly update</p>
          <p className="text-xs text-muted-foreground">
            Posts every Monday at 8am (this client&apos;s timezone) to the team Slack channel set under Integrations → Alerts,
            with a client-ready version (sales, orders, new and returning customers, ad spend, return on ad spend; a
            monthly recap on the first Monday). Send a test to see it now. Tests only ever go to the team channel.
          </p>
          <div>
            <Button size="sm" variant="outline" disabled={slackTestMutation.isPending} onClick={() => slackTestMutation.mutate()}>
              {slackTestMutation.isPending ? "Sending…" : "Send test to team channel"}
            </Button>
          </div>
          {slackTestMutation.isSuccess && <p className="text-xs text-status-good">Sent. Check the team channel.</p>}
          {slackTestMutation.isError && (
            <p className="text-xs text-status-critical">{(slackTestMutation.error as Error).message}</p>
          )}
        </div>
      </CardContent>
    </Card>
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
      { key: "currency", label: "Ad account currency (e.g. USD, if different from reporting currency)", optional: true },
    ],
    helpText:
      "Pulls spend, impressions, clicks, and creative data from Meta. Needs a token with permission on this ad account (ads_read at minimum, ads_management if Budget Reallocation should push budget changes, not just recommend them). Meta Business Settings → System Users → your system user → Add Assets → assign this ad account → Generate New Token.",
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
      "Sends Lead/Purchase events to Meta server-side for better ad optimization. Needs a token with permission on this pixel. Meta Events Manager → Data Sources → your pixel → Settings gives you the Pixel ID; on that same screen, under Conversions API, click \"Generate access token\" for the token.",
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
    platform: "alerts",
    label: "Alerts (Slack / Email / SMS)",
    category: "Alerts",
    fields: [
      { key: "slack_webhook_url", label: "Team Slack webhook (private GCG channel)", optional: true },
      { key: "slack_client_webhook_url", label: "Client Slack webhook (channel shared with the client)", optional: true },
      {
        key: "client_auto_send",
        label: "Post the Monday client update straight to the client channel",
        type: "checkbox",
        optional: true,
      },
      { key: "alert_email", label: "Alert email", optional: true },
      { key: "alert_phone", label: "Alert phone (SMS, needs Twilio + a tracking number above)", optional: true },
    ],
    helpText:
      "Slack: for each channel, create an Incoming Webhook (Slack → Apps → Incoming Webhooks → Add to Slack → pick the channel) and paste the URL it gives you. The TEAM webhook (your private GCG channel) gets every alert plus the Monday 8am weekly update (client's timezone). The client-ready version of that update is posted in the team channel for you to share, unless a CLIENT webhook is set and the box is ticked, then it goes straight to the client channel. Clients never get profit, recommendations, tracking problems or cart data. Email is just an inbox to send to. SMS needs Twilio connected above plus at least one tracking number provisioned.",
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
  // Seeded once from whatever the API already returned for this integration — not
  // secret fields (the API never sends those back, see clients.ts's redaction on
  // GET /integrations), just everything else: shop domain, ad account id, currency,
  // etc. Re-seeded whenever the row is opened, so it always reflects the latest
  // save rather than whatever was open the very first time this component mounted.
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
    },
  });

  // A password field left blank is fine once already connected — the backend falls
  // back to whatever secret is already stored (see resolveIntegrationFields in
  // clients.ts) rather than requiring it to be re-pasted just to change some other
  // field. Only a first-time connection actually needs it typed in.
  const requiredFilled = def.fields.every(
    (f) => f.optional || values[f.key]?.trim() || (f.type === "password" && connected)
  );

  return (
    <div className="rounded-lg border border-border">
      <div className="flex w-full items-center gap-1.5 px-3 py-2 text-sm">
        {/* Two buttons, not one, both calling openRow — lets the "i" sit right next
            to the name (where it's actually seen) instead of trailing all the way
            at the far right past the badge/status text, where it was easy to miss
            entirely. A single <button> can't contain the tooltip's own interactive
            trigger (invalid HTML / breaks the click), so the row is split around it
            instead of wrapping the whole thing in one element. */}
        <button type="button" onClick={openRow} className="text-left font-medium">
          {def.label}
        </button>
        {def.helpText && (
          <InfoTooltip
            text={def.helpText}
            href={def.guideSlug ? `/clients/${clientId}/help?topic=${def.guideSlug}` : undefined}
          />
        )}
        <button type="button" onClick={openRow} className="flex flex-1 items-center justify-end gap-2 text-left">
          <Badge variant={connected ? "secondary" : "outline"}>{connected ? "Connected" : "Not connected"}</Badge>
          <span className="text-xs text-muted-foreground">{open ? "Hide" : connected ? "Edit" : "Connect"}</span>
        </button>
      </div>
      {syncNote && (
        <p className={cn("border-t border-border px-3 py-2 text-xs", syncNote.ok ? "text-status-good" : "text-status-critical")}>
          {syncNote.text}
        </p>
      )}
      {open && (
        <div className="flex flex-col gap-3 border-t border-border p-3">
          <div className="flex flex-wrap gap-2">
            {def.fields.map((f) => {
              // Password fields are always stripped from what the API sends back
              // (see the GET /integrations redaction), so "connected" is the only
              // signal available that one is already saved — the value itself
              // never round-trips here, by design.
              const isSavedSecret = f.type === "password" && connected;
              if (f.type === "checkbox") {
                return (
                  <label key={f.key} className="flex max-w-56 items-start gap-2 text-xs">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={values[f.key] === "true"}
                      onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.checked ? "true" : "false" }))}
                    />
                    {f.label}
                  </label>
                );
              }
              return (
                <div key={f.key} className="flex flex-col gap-1">
                  <FieldLabel>
                    {f.label}
                    {f.optional && <span className="normal-case"> (optional)</span>}
                  </FieldLabel>
                  <Input
                    className="w-56"
                    type={f.type === "password" ? "password" : "text"}
                    placeholder={f.type === "password" && connected ? "Saved, leave blank to keep" : undefined}
                    value={values[f.key] ?? ""}
                    onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  />
                  {isSavedSecret && <p className="text-[11px] text-muted-foreground">Currently saved</p>}
                </div>
              );
            })}
          </div>
          {mutation.isError && <p className="text-xs text-status-critical">{(mutation.error as Error).message || "Failed to save. Check the values and try again."}</p>}
          {disconnectMutation.isError && (
            <p className="text-xs text-status-critical">Failed to disconnect. Try again.</p>
          )}
          <div className="flex items-center gap-2">
            <Button size="sm" disabled={!requiredFilled || mutation.isPending} onClick={() => mutation.mutate()}>
              {mutation.isPending ? "Saving…" : "Save"}
            </Button>
            {connected && !confirmingDisconnect && (
              <Button size="sm" variant="outline" onClick={() => setConfirmingDisconnect(true)}>
                Disconnect
              </Button>
            )}
            {connected && confirmingDisconnect && (
              <>
                <span className="text-xs text-muted-foreground">Stop sending data to this integration?</span>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={disconnectMutation.isPending}
                  onClick={() => disconnectMutation.mutate()}
                >
                  {disconnectMutation.isPending ? "Disconnecting…" : "Confirm disconnect"}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmingDisconnect(false)}>
                  Cancel
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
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

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>Integrations</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5 px-0">
        {isLoading && <Skeleton className="h-32 w-full" />}
        {!isLoading &&
          categories.map((category) => (
            <div key={category} className="flex flex-col gap-2">
              <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{category}</p>
              <div className="flex flex-col gap-2">
                {INTEGRATIONS.filter((i) => i.category === category).map((def) => (
                  <IntegrationRow
                    key={def.platform}
                    clientId={clientId}
                    def={def}
                    connected={connectedPlatforms.has(def.platform)}
                    savedConfig={configByPlatform.get(def.platform)}
                  />
                ))}
              </div>
            </div>
          ))}
      </CardContent>
    </Card>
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
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>Call Tracking Numbers</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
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
      </CardContent>
    </Card>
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
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>CRM / Zapier Tag Webhook</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
        <p className="text-xs text-muted-foreground">
          Lets an external CRM or a Zapier &quot;Webhooks&quot; action apply a tag to a lead by email, used for
          revenue that closes outside this software (see Tags & Stages). Requires a secret so only calls that know
          it can apply tags.
        </p>
        <CodeBlock>{`POST ${apiUrl}/webhooks/tags/${clientId}\n{ "secret": "...", "email": "...", "tag_name": "..." }`}</CodeBlock>
        {revealedSecret ? (
          <div className="flex flex-col gap-1">
            <FieldLabel>Secret (copy it now, it won&apos;t be shown again)</FieldLabel>
            <CodeBlock>{revealedSecret}</CodeBlock>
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
      </CardContent>
    </Card>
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
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>Outbound Webhooks</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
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
            <CodeBlock>{revealedSecret}</CodeBlock>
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
      </CardContent>
    </Card>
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
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>Identity Links</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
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
      </CardContent>
    </Card>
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
    <Card className="border-status-critical/40 px-4">
      <CardHeader className="px-0">
        <CardTitle className="text-status-critical">Danger Zone</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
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
      </CardContent>
    </Card>
  );
}

// Step 40 — a shareable, unauthenticated read-only report link (user's explicit
// choice over a real client-role login). Regenerating overwrites/revokes the
// previous token immediately; the link's actual page is /share/[token], outside
// this app's login gate entirely (see app-shell.tsx's PUBLIC_PATH_PREFIXES).
function ShareLinkSection({ clientId, client }: { clientId: string; client: Client }) {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["client", clientId] });
  const generate = useMutation({ mutationFn: () => generateShareLink(clientId), onSuccess: invalidate });
  const revoke = useMutation({ mutationFn: () => revokeShareLink(clientId), onSuccess: invalidate });
  const [copied, setCopied] = useState(false);

  const shareUrl = client.public_share_token
    ? `${typeof window !== "undefined" ? window.location.origin : ""}/share/${client.public_share_token}`
    : null;

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>Public Share Link</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
        <p className="text-xs text-muted-foreground">
          A clean, read-only overview report this client can view with no login: cost, revenue, profit, ROAS/ROI.
          No integration or credential details are ever exposed through it.
        </p>
        {shareUrl ? (
          <div className="flex flex-wrap items-center gap-2">
            <CodeBlock>{shareUrl}</CodeBlock>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                navigator.clipboard.writeText(shareUrl);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? "Copied!" : "Copy"}
            </Button>
            <Button size="sm" variant="outline" disabled={generate.isPending} onClick={() => generate.mutate()}>
              Regenerate (revokes old link)
            </Button>
            <Button size="sm" variant="outline" disabled={revoke.isPending} onClick={() => revoke.mutate()}>
              Revoke
            </Button>
          </div>
        ) : (
          <Button size="sm" disabled={generate.isPending} onClick={() => generate.mutate()}>
            {generate.isPending ? "Generating…" : "Generate share link"}
          </Button>
        )}
      </CardContent>
    </Card>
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
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>White-Label Branding</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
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
      </CardContent>
    </Card>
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
  const [copied, setCopied] = useState(false);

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
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>UTM Builder & Naming Check</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 px-0">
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
          <div className="flex flex-wrap items-center gap-2">
            <CodeBlock>{builtUrl}</CodeBlock>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                navigator.clipboard.writeText(builtUrl);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? "Copied!" : "Copy"}
            </Button>
          </div>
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
                  Session tag "{m.sessionCampaign}" ({m.platform}) doesn't exactly match your ad platform's "{m.closestAdCostsCampaign}",
                  likely just a typo ({m.editDistance} character{m.editDistance === 1 ? "" : "s"} different).
                </p>
              ))}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

type TabKey = "general" | "integrations" | "sharing" | "advanced" | "danger";

interface TabDef {
  key: TabKey;
  label: string;
  icon: LucideIcon;
  ownerOnly?: boolean;
}

// General/Integrations/Sharing/Danger used to be one continuous scroll — General
// alone runs five sub-sections before Integrations (16 platform rows) even starts.
// Splitting into tabs means "where do I turn off SMS alerts" is one click, not a
// scroll past a dozen unrelated cards. "Advanced" holds the longer tail (call
// tracking numbers, webhooks, identity links, UTM tools, the audit log) that
// doesn't cleanly fit General/Integrations/Sharing but also isn't dangerous.
const TABS: TabDef[] = [
  { key: "general", label: "General", icon: SlidersHorizontal },
  { key: "integrations", label: "Integrations", icon: Plug },
  { key: "sharing", label: "People & sharing", icon: Users2 },
  { key: "advanced", label: "Advanced", icon: Wrench },
  { key: "danger", label: "Danger Zone", icon: AlertTriangle, ownerOnly: true },
];

function SettingsTabs({ active, onChange, showDanger }: { active: TabKey; onChange: (t: TabKey) => void; showDanger: boolean }) {
  return (
    <div className="max-w-full overflow-x-auto border-b border-border">
      <div className="flex shrink-0 gap-1">
        {TABS.filter((t) => !t.ownerOnly || showDanger).map((tab) => {
          const Icon = tab.icon;
          const isActive = tab.key === active;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => onChange(tab.key)}
              className={cn(
                "flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
                isActive
                  ? tab.key === "danger"
                    ? "border-status-critical text-status-critical"
                    : "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              )}
            >
              <Icon className="size-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function SettingsClient({ clientId }: { clientId: string }) {
  const { data: client, isLoading } = useQuery({ queryKey: ["client", clientId], queryFn: () => getClient(clientId) });
  const [tab, setTab] = useState<TabKey>("general");

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <div>
        <ClientKicker clientId={clientId} />
        <h1 className="text-lg font-semibold">Settings</h1>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Client details, ad platform and processor connections, and integrations that reach outside this software.
        </p>
      </div>

      {isLoading && <Skeleton className="h-64 w-full" />}
      {client && (
        <>
          <SettingsTabs active={tab} onChange={setTab} showDanger={client.is_owner} />

          {tab === "general" && <GeneralSection clientId={clientId} client={client} />}

          {tab === "integrations" && (
            <div className="flex flex-col gap-6">
              <IntegrationsSection clientId={clientId} />
              <WebhookStatusSection clientId={clientId} />
            </div>
          )}

          {tab === "sharing" && (
            <div className="flex flex-col gap-6">
              <ClientPeopleSection clientId={clientId} myRole={client.my_role ?? (client.is_owner ? "owner" : null)} />
              <ShareLinkSection clientId={clientId} client={client} />
              <BrandingSection clientId={clientId} client={client} />
            </div>
          )}

          {tab === "advanced" && (
            <div className="flex flex-col gap-6">
              <TrackingNumbersSection clientId={clientId} />
              <TagWebhookSection clientId={clientId} />
              <OutboundWebhooksSection clientId={clientId} />
              <IdentityLinksSection clientId={clientId} />
              <UtmToolsSection clientId={clientId} />
              <AuditLogSection queryKey={["client-audit-log", clientId]} fetcher={() => getClientAuditLog(clientId)} />
            </div>
          )}

          {tab === "danger" && client.is_owner && <DangerZoneSection clientId={clientId} clientName={client.name} />}
        </>
      )}
    </div>
  );
}
