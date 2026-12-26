"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import {
  getOverview,
  getBudgetPacing,
  getForecast,
  getFunnel,
  getClients,
  getMof,
  getSubscriptions,
  getCalls,
  getLtv,
  getRecommendationTarget,
  campaignGoalForNiche,
  ForecastWindow,
  Niche,
} from "@/lib/api";
import { TopProductsCard } from "@/components/top-products-card";
import { useDateRangeState } from "@/lib/date-range";
import { RealProfitCard } from "@/components/cost-settings";
import { formatCurrency, formatNumber, formatPercent, formatRoas } from "@/lib/format";
import { KpiTile } from "@/components/kpi-tile";
import { StatLabel } from "@/components/stat-label";
import { InfoTooltip } from "@/components/ui/info-tooltip";
import { StatChartCard } from "@/components/stat-chart-card";
import { RevenueTrendCard } from "@/components/revenue-trend-card";
import { DonutChart } from "@/components/donut-chart";
import { CampaignBreakdownTable } from "@/components/campaign-breakdown-table";
import { SegmentedToggle } from "@/components/segmented-toggle";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ClientKicker } from "@/components/client-kicker";
import { PerformanceFlagsCard } from "@/components/performance-flags-card";
import { cn } from "@/lib/utils";
import { breakEvenStatus } from "@/lib/break-even";
import type { OverviewReport } from "@/lib/api";

const BEST_PERFORMING_LIMIT = 10;
type OverviewView = "basic" | "pro";

// Profit leads as the one north-star number (a real hero, not just first-in-a-row) -
// every other figure here answers a supporting question about it. This replaced a
// flat 6-tile grid where Ad Spend/Revenue/Profit/ROAS/Blended ROAS/ROI all read at
// equal visual weight, which research on Northbeam/Triple Whale/Stripe/Vercel's own
// "one dominant number" convention flagged as the single biggest generic-internal-
// tool tell on this exact page.
// Attributed ROAS only means something when revenue realizes on-site, in the
// same session/attribution window the pixel can actually see (ecommerce,
// info-product). Lead-gen/call/SaaS clients close and get paid later, often
// through a completely separate system (Housecall Pro, a CRM) with no session
// to match back to - their real revenue shows up in Blended ROAS just fine
// (it's not attribution-gated), but the plain ROAS tile would always read as
// artificially bad for them, not because ads are underperforming but because
// there was never a realistic path to a session match. Hidden for those goals
// rather than shown-and-caveated - a permanently-misleading number, even with
// a tooltip explaining it, isn't worth the tile.
// 2026-12-14: three ROAS names only. Kado ROAS = revenue traced to an ad by
// last paid click within 7 days / ad spend. MER = all store revenue / ad
// spend (custom costs not included). The dashboard's attribution model numbers
// stay, labelled "Attributed revenue (model)". Fields are optional so an
// older API still renders.
type RoasNames = { kadoRoas?: number | null; kadoRevenue?: number; mer?: number | null; adSpend?: number; metaTimezoneNote?: string | null };

// A non-Eastern Meta ad account (e.g. "Meta days are Pacific time, orders are Eastern.").
const withTz = (tip: string, note: string | null | undefined) => (note ? `${tip} ${note}` : tip);

function HeroKpiRow({ data: report, goal, clientId }: { data: OverviewReport; goal: "leads" | "sales"; clientId: string }) {
  const data = report as OverviewReport & RoasNames;
  const { data: target } = useQuery({
    queryKey: ["recommendation-target", clientId],
    queryFn: () => getRecommendationTarget(clientId),
    enabled: goal === "sales",
  });
  const kadoRoasValue = data.kadoRoas !== undefined ? data.kadoRoas : data.roas;
  const merValue = data.mer !== undefined ? data.mer : data.blendedRoas;
  const kadoBe = goal === "sales" && target ? breakEvenStatus(kadoRoasValue, target.breakEvenRoas, target.breakEvenKnown) : null;
  const merBe = goal === "sales" && target ? breakEvenStatus(merValue, target.breakEvenRoas, target.breakEvenKnown) : null;
  const showAttributedRoas = goal === "sales";
  const dates = data.series.map((p) => p.date);
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
      <div className="lg:col-span-1">
        <KpiTile
          label="Profit"
          tooltip="Total revenue minus ad spend. Shown as COGS-adjusted 'true profit' when a margin config is set in Settings; otherwise it only subtracts ad cost."
          value={formatCurrency(data.trueProfit)}
          fromDate={data.from}
          color="var(--color-chart-3)"
          sparkline={data.series.map((p) => p.trueProfit)}
          dates={dates}
          formatValue={formatCurrency}
          sublabel={data.hasMarginConfig ? "COGS-adjusted" : "ad cost only, no margin set"}
          size="hero"
        />
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:col-span-2 lg:grid-cols-3">
        <KpiTile
          label="Ad Spend"
          tooltip={withTz("Total ad spend across every connected platform in this date range, plus any manually-added custom costs.", data.metaTimezoneNote)}
          value={formatCurrency(data.cost)}
          fromDate={data.from}
          color="var(--color-chart-2)"
          sparkline={data.series.map((p) => p.cost)}
          dates={dates}
          formatValue={formatCurrency}
        />
        <KpiTile
          label="Total Revenue"
          tooltip="Every purchase recorded in this date range, whether or not it could be matched back to an ad-driven session. See MER below for this figure's ROAS."
          value={formatCurrency(data.revenue)}
          fromDate={data.from}
          color="var(--color-chart-1)"
          sparkline={data.series.map((p) => p.revenue)}
          dates={dates}
          formatValue={formatCurrency}
        />
        <KpiTile
          label="ROI"
          tooltip="Profit ÷ ad spend, as a percentage. Uses attributed revenue, so it only reflects sales the dashboard could trace back to an ad."
          value={formatPercent(data.hasMarginConfig ? data.trueRoi : data.roi)}
          fromDate={data.from}
          color="var(--color-chart-5)"
          sparkline={data.series.map((p) => (p.cost > 0 ? (p.trueProfitAttributed / p.cost) * 100 : 0))}
          dates={dates}
          formatValue={(v) => formatPercent(v)}
          sublabel={data.hasMarginConfig ? "COGS-adjusted, of attributed revenue" : "of attributed revenue"}
        />
        {showAttributedRoas && (
          <KpiTile
            label="Kado ROAS"
            tooltip={withTz("Revenue Kado traced to an ad (last paid click within 7 days) ÷ ad spend. The number ad decisions use.", data.metaTimezoneNote)}
            value={formatRoas(kadoRoasValue)}
            status={kadoBe?.status}
            statusNote={kadoBe?.note}
            fromDate={data.from}
            color="var(--color-chart-4)"
            sparkline={data.series.map((p) => (p.cost > 0 ? p.attributedRevenue / p.cost : 0))}
            dates={dates}
            formatValue={(v) => formatRoas(v)}
            sublabel={`Attributed revenue (model): ${formatCurrency(data.attributedRevenue)}`}
          />
        )}
        <KpiTile
          label="MER"
          tooltip={withTz("All store revenue ÷ ad spend (custom costs not included), counting every sale regardless of attribution.", data.metaTimezoneNote)}
          value={formatRoas(merValue)}
          status={merBe?.status}
          statusNote={merBe?.note}
          fromDate={data.from}
          color="var(--color-chart-1)"
          sparkline={data.series.map((p) => (p.cost > 0 ? p.revenue / p.cost : 0))}
          dates={dates}
          formatValue={(v) => formatRoas(v)}
          sublabel="store revenue ÷ ad spend"
        />
        <KpiTile
          label="Attribution Rate"
          tooltip="Share of sales the dashboard could match to an ad-driven session. A low rate usually means a tracking gap (pixel not firing, missing UTMs) rather than ads underperforming."
          value={formatPercent(data.attributionRate)}
          fromDate={data.from}
          color="var(--color-chart-2)"
          sparkline={data.series.map((p) => p.attributionRate)}
          dates={dates}
          formatValue={(v) => formatPercent(v)}
          sublabel={`${formatNumber(data.attributedSales)} of ${formatNumber(data.sales)} sales matched`}
        />
      </div>
    </div>
  );
}

// Step 43 — always the current calendar month, independent of the Overview page's
// own date-range preset — pacing only ever means "this month so far."
function BudgetPacingCard({ clientId }: { clientId: string }) {
  const { data } = useQuery({
    queryKey: ["budget-pacing", clientId],
    queryFn: () => getBudgetPacing(clientId),
  });

  if (!data || data.target === null) return null;

  const statusLabel = { over: "Over pace", under: "Under pace", on_track: "On pace" }[data.paceStatus ?? "on_track"];
  const statusVariant = data.paceStatus === "over" ? "destructive" : "secondary";

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle className="flex items-center gap-2 text-sm">
          Budget Pacing ({data.month})
          <Badge variant={statusVariant} className="text-[10px]">
            {statusLabel}
          </Badge>
          <InfoTooltip text="Tracks this calendar month's spend against your monthly target, independent of Overview's own date-range preset." />
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-wrap items-baseline gap-6 px-0">
        <div>
          <StatLabel label="Spend to date" tooltip="Ad spend so far this calendar month." />
          <p className="mt-1 text-xl font-semibold tabular-nums">{formatCurrency(data.spendToDate)}</p>
        </div>
        <div>
          <StatLabel
            label="Expected by now"
            tooltip="What you'd expect to have spent by today if this month's target were spread evenly across every day."
          />
          <p className="mt-1 text-xl font-semibold tabular-nums text-muted-foreground">
            {data.expectedSpendToDate === null ? "-" : formatCurrency(data.expectedSpendToDate)}
          </p>
        </div>
        <div>
          <StatLabel label="Monthly target" tooltip="The monthly ad spend target set for this client." />
          <p className="mt-1 text-xl font-semibold tabular-nums">{formatCurrency(data.target)}</p>
        </div>
        <div>
          <StatLabel
            label="Projected month-end"
            tooltip="Spend to date extrapolated at the current daily pace through the rest of the month."
          />
          <p
            className={cn(
              "mt-1 text-xl font-semibold tabular-nums",
              data.paceStatus === "over" ? "text-status-critical" : "text-foreground"
            )}
          >
            {formatCurrency(data.projectedMonthEndSpend)}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

// Step 49 — a simple linear-trend projection over the trailing 60 days, not a
// real time-series model. Framed explicitly as a rough trend read, not a precise
// prediction, matching how this app discloses every other simple-method estimate
// (predictive LTV, creative fatigue).
function ForecastWindowCard({ window, label }: { window: ForecastWindow; label: string }) {
  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle className="text-sm">{label}</CardTitle>
      </CardHeader>
      <CardContent className="grid grid-cols-2 gap-3 px-0 sm:grid-cols-5">
        <div>
          <StatLabel label="Revenue" tooltip="Projected revenue for this window, from a straight-line trend over the trailing lookback period." />
          <p className="mt-1 text-lg font-semibold tabular-nums">{formatCurrency(window.projectedRevenue)}</p>
        </div>
        <div>
          <StatLabel label="Ad Spend" tooltip="Projected ad spend for this window, same straight-line trend method." />
          <p className="mt-1 text-lg font-semibold tabular-nums">{formatCurrency(window.projectedCost)}</p>
        </div>
        <div>
          <StatLabel label="ROAS" tooltip="Projected revenue ÷ projected ad spend for this window." />
          <p className="mt-1 text-lg font-semibold tabular-nums">{formatRoas(window.projectedRoas)}</p>
        </div>
        <div>
          <StatLabel label="New Customers" tooltip="Projected count of new customers acquired in this window." />
          <p className="mt-1 text-lg font-semibold tabular-nums">{formatNumber(window.projectedNewCustomers)}</p>
        </div>
        <div>
          <StatLabel label="CAC" tooltip="Projected customer acquisition cost: projected ad spend ÷ projected new customers." />
          <p className="mt-1 text-lg font-semibold tabular-nums">
            {window.projectedCac === null ? "-" : formatCurrency(window.projectedCac)}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

function ForecastSection({ clientId }: { clientId: string }) {
  const { data } = useQuery({
    queryKey: ["forecast", clientId],
    queryFn: () => getForecast(clientId),
  });

  if (!data) return null;

  return (
    <div className="flex flex-col gap-3">
      <div>
        <p className="text-sm font-medium">Forecast</p>
        <p className="text-xs text-muted-foreground">
          A simple straight-line trend from the last {data.lookbackDays} days, not a precise prediction. Read it as
          direction and rough scale, not an exact number.
        </p>
      </div>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <ForecastWindowCard window={data.forecast7d} label="Next 7 days" />
        <ForecastWindowCard window={data.forecast30d} label="Next 30 days" />
      </div>
    </div>
  );
}

// Delegates to the same leads-vs-sales split campaignGoalForNiche already uses
// for column choice on the breakdown tables — a single source of truth for
// "does this niche think in leads or in purchases" reused everywhere that
// distinction matters (Overview, Funnel's TOF), instead of a second
// independently-maintained list that could quietly drift out of sync with it.
function isEcomLike(niche: Niche | undefined): boolean {
  return campaignGoalForNiche(niche ?? "other") === "sales";
}

// Ecommerce/info-product's Overview conversion widget: checkouts that
// completed vs. abandoned, built from the same MOF fields Funnel's own
// ecommerce section already surfaces (no new endpoint needed) — the "part of
// a whole" widget these niches actually care about, replacing the
// leads-framed ConversionCard below which doesn't apply to them.
function CartConversionCard({ clientId, range }: { clientId: string; range: { from: string; to: string } }) {
  const { data } = useQuery({
    queryKey: ["mof", clientId, range.from, range.to],
    queryFn: () => getMof(clientId, range),
  });

  if (!data) return null;
  // Both the center number and the two segments below now share one denominator
  // (add-to-cart), matching cartAbandonmentRate's own definition exactly — this
  // used to mix initiateCheckoutCount (a later, smaller funnel stage) into the
  // segments while the center % stayed based on add-to-cart, so whenever abandoned
  // add-to-carts outnumbered initiated checkouts (the common case, since plenty of
  // add-to-carts never reach checkout at all), "completed" clamped to 0 while the
  // center % still showed a stale nonzero figure - the two halves of the same
  // widget visibly disagreed.
  const completed = Math.max(data.addToCartCount - data.abandonedCartCount, 0);
  const completionRate = data.cartAbandonmentRate === null ? null : 100 - data.cartAbandonmentRate;

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle className="flex items-center gap-1.5 text-sm">
          Cart → Purchase Conversion
          <InfoTooltip text="People who added something to cart in this range, compared with orders placed. Shopify's checkout runs outside your site, so this compares people with orders rather than tracking each cart." />
        </CardTitle>
      </CardHeader>
      <CardContent className="px-0">
        {data.addToCartCount > 0 ? (
          // Whole donut is a link to Funnel's MOF tab, which has the same cart
          // numbers broken out per product — click the chart to see which
          // products are actually driving (or abandoning) that rate. Wraps only
          // the chart, not the whole card, since CardTitle's InfoTooltip is its
          // own interactive trigger and a <button> can't nest inside an <a>.
          <Link
            href={`/clients/${clientId}/funnel?stage=mof`}
            className="block rounded-lg outline-none transition-opacity hover:opacity-80 focus-visible:opacity-80"
          >
            <DonutChart
              centerValue={completionRate === null ? "-" : formatPercent(completionRate)}
              centerLabel={`${formatNumber(completed)} of ${formatNumber(data.addToCartCount)} ${data.sessionSource === "kado" || !data.sessionSource ? "people" : "carts"}`}
              segments={[
                { key: "completed", label: "Purchased", value: completed, color: "var(--color-chart-1)" },
                { key: "abandoned", label: "Abandoned", value: data.abandonedCartCount, color: "var(--color-chart-2)" },
              ]}
            />
            <p className="mt-1 text-center text-[11px] font-medium text-primary">See products added to cart →</p>
          </Link>
        ) : (
          <p className="py-8 text-center text-sm text-muted-foreground">No carts started in this range yet.</p>
        )}
      </CardContent>
    </Card>
  );
}

// Leads that went on to buy vs. leads that haven't (yet) — the same "part of a
// whole" shape as Hyros's Cart/Lead Conversion donut, built from numbers the
// overview report already returns (no new endpoint needed). Shown for
// non-ecommerce-like niches only — see CartConversionCard above.
function ConversionCard({ leads, sales }: { leads: number; sales: number }) {
  const converted = Math.min(sales, leads);
  const remaining = Math.max(leads - sales, 0);
  const rate = leads > 0 ? (sales / leads) * 100 : null;

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle className="flex items-center gap-1.5 text-sm">
          Lead → Sale Conversion
          <InfoTooltip text="Share of leads in this range that went on to purchase (sales ÷ leads)." />
        </CardTitle>
      </CardHeader>
      <CardContent className="px-0">
        {leads > 0 ? (
          <DonutChart
            centerValue={rate === null ? "-" : formatPercent(rate)}
            centerLabel={`${formatNumber(sales)} of ${formatNumber(leads)}`}
            segments={[
              { key: "converted", label: "Converted", value: converted, color: "var(--color-chart-1)" },
              { key: "remaining", label: "Not yet", value: remaining, color: "var(--color-chart-2)" },
            ]}
          />
        ) : (
          <p className="py-8 text-center text-sm text-muted-foreground">No leads in this range yet.</p>
        )}
      </CardContent>
    </Card>
  );
}

// A small stat row shared by the three niche snapshot cards below — same shape
// as BudgetPacingCard's stat row, just reused three times instead of hand-built
// once per card.
function SnapshotStat({
  label,
  tooltip,
  value,
  tone,
}: {
  label: string;
  tooltip?: string;
  value: string;
  tone?: "positive" | "negative";
}) {
  return (
    <div>
      <StatLabel label={label} tooltip={tooltip} />
      <p
        className={cn(
          "mt-1 text-xl font-semibold tabular-nums",
          tone === "positive" && "text-chart-1",
          tone === "negative" && "text-chart-2"
        )}
      >
        {value}
      </p>
    </div>
  );
}

// One row of niche-specific snapshot cards — mirrors funnel-client.tsx's own
// isEcommerce/isCallBased conditional sections (that page already tailors MOF's
// cart-funnel fields and BOF's calls section to niche; Overview didn't do the
// same until now). Nothing renders for lead_gen/info_product/other, same as
// funnel-client.tsx today.
function EcommerceSnapshotCard({
  clientId,
  range,
  aov,
}: {
  clientId: string;
  range: { from: string; to: string };
  aov: number | null;
}) {
  const { data } = useQuery({
    queryKey: ["mof", clientId, range.from, range.to],
    queryFn: () => getMof(clientId, range),
  });
  // Weighted by customer count, not a plain average of campaigns — a campaign
  // with 2 customers and one with 200 shouldn't count equally toward the
  // account-wide figure.
  const { data: ltv } = useQuery({
    queryKey: ["ltv", clientId, range.from, range.to],
    queryFn: () => getLtv(clientId, range),
  });
  const avgLtv = useMemo(() => {
    if (!ltv || ltv.campaigns.length === 0) return null;
    const totalCustomers = ltv.campaigns.reduce((sum, c) => sum + c.customers, 0);
    if (totalCustomers === 0) return null;
    const weighted = ltv.campaigns.reduce((sum, c) => sum + c.avgLtvLifetime * c.customers, 0);
    return weighted / totalCustomers;
  }, [ltv]);

  if (!data) return null;

  return (
    <Card className="px-4">
      <CardHeader className="flex flex-row items-center justify-between px-0">
        <CardTitle className="text-sm">Ecommerce Snapshot</CardTitle>
        <Link href={`/clients/${clientId}/funnel`} className="text-xs font-medium text-primary hover:underline">
          View funnel →
        </Link>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-6 px-0">
        {data.people && (
          <>
            <SnapshotStat
              label="New Visitors"
              tooltip={`People visiting for the first time in this range. ${data.people.source === "shopify" ? "Total people from Shopify (bots excluded); Shopify doesn't report new vs returning, so the split uses Kado's tracking." : "From Kado's tracking (bots excluded)."}`}
              value={formatNumber(data.people.newPeople)}
            />
            <SnapshotStat
              label="Returning Visitors"
              tooltip="People who had visited before this range and came back."
              value={formatNumber(data.people.returningPeople)}
            />
          </>
        )}
        <SnapshotStat
          label="AOV"
          tooltip="Average order value: total revenue ÷ number of orders."
          value={aov === null ? "-" : formatCurrency(aov)}
          tone="positive"
        />
        <SnapshotStat
          label="Avg Customer LTV"
          tooltip="Average lifetime value across customers acquired in this range, weighted by how many customers each campaign brought in."
          value={avgLtv === null ? "-" : formatCurrency(avgLtv)}
          tone="positive"
        />
        <SnapshotStat label="Added to Cart" tooltip={data.sessionSource === "kado" || !data.sessionSource ? "People who added at least one item to cart in this range (bots excluded)." : "Shopify sessions where something was added to cart (Kado's own count on days Shopify isn't synced)."} value={formatNumber(data.addToCartCount)} />
        <SnapshotStat
          label="Conversion Rate"
          tooltip={
            data.conversionSource === "shopify"
              ? `From Shopify: sessions that completed checkout ÷ sessions. Kado's own (orders ÷ visits): ${formatPercent(data.kadoConversionRate ?? null)}.`
              : "Orders ÷ visits. Connect the Shopify app in Settings to also see Shopify's own conversion rate."
          }
          value={formatPercent(data.conversionRate ?? null)}
          tone="positive"
        />
        <SnapshotStat
          label="Checkout Initiated"
          tooltip={data.checkoutSource === "shopify" ? "Checkouts started, from Shopify." : "Estimated: at least the number of orders, since Shopify's checkout can't be seen by the site pixel. Add Shopify's Checkout creation webhook for exact counts."}
          value={formatNumber(data.initiateCheckoutCount)}
        />
        <SnapshotStat
          label="Cart Abandonment"
          tooltip={data.sessionSource === "kado" || !data.sessionSource ? "Share of people who added to cart but didn't place an order in this range." : `From Shopify: sessions with an add to cart that didn't complete checkout${data.boughtLaterPct ? `, minus the ${formatPercent(data.boughtLaterPct)} Kado saw come back and buy within 7 days. Shopify alone: ${formatPercent(data.rawCartAbandonmentRate ?? null)}.` : "."}`}
          value={formatPercent(data.cartAbandonmentRate)}
          tone="negative"
        />
      </CardContent>
    </Card>
  );
}

function SaasSnapshotCard({
  clientId,
  range,
  cost,
}: {
  clientId: string;
  range: { from: string; to: string };
  cost: number;
}) {
  const { data } = useQuery({
    queryKey: ["subscriptions", clientId, range.from, range.to],
    queryFn: () => getSubscriptions(clientId, range),
  });
  // Same weighted-by-customer-count LTV as EcommerceSnapshotCard, reused here as
  // the numerator for LTV:CAC — a campaign with 2 customers and one with 200
  // shouldn't count equally toward the account-wide figure.
  const { data: ltv } = useQuery({
    queryKey: ["ltv", clientId, range.from, range.to],
    queryFn: () => getLtv(clientId, range),
  });
  const { avgLtv, totalCustomers } = useMemo(() => {
    if (!ltv || ltv.campaigns.length === 0) return { avgLtv: null, totalCustomers: 0 };
    const customers = ltv.campaigns.reduce((sum, c) => sum + c.customers, 0);
    if (customers === 0) return { avgLtv: null, totalCustomers: 0 };
    const weighted = ltv.campaigns.reduce((sum, c) => sum + c.avgLtvLifetime * c.customers, 0);
    return { avgLtv: weighted / customers, totalCustomers: customers };
  }, [ltv]);
  const cac = totalCustomers > 0 ? cost / totalCustomers : null;
  const ltvToCac = avgLtv !== null && cac !== null && cac > 0 ? avgLtv / cac : null;

  if (!data) return null;

  return (
    <Card className="px-4">
      <CardHeader className="flex flex-row items-center justify-between px-0">
        <CardTitle className="text-sm">SaaS Snapshot</CardTitle>
        <Link
          href={`/clients/${clientId}/subscriptions`}
          className="text-xs font-medium text-primary hover:underline"
        >
          View subscriptions →
        </Link>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-6 px-0">
        <SnapshotStat
          label="Current MRR"
          tooltip="Monthly recurring revenue right now: a live snapshot, not scoped to the selected date range."
          value={formatCurrency(data.currentMrr)}
          tone="positive"
        />
        <SnapshotStat
          label="ARR"
          tooltip="Annual recurring revenue: current MRR × 12, a live snapshot like MRR."
          value={formatCurrency(data.arr)}
          tone="positive"
        />
        <SnapshotStat
          label="Net Revenue Retention"
          tooltip="What happened to existing subscribers' revenue over this range (expansion, contraction, and churn). New-customer MRR is deliberately excluded, this measures retention/growth of who was already there. Above 100% means upgrades outpaced downgrades and cancellations."
          value={formatPercent(data.nrr)}
          tone={data.nrr !== null && data.nrr >= 100 ? "positive" : "negative"}
        />
        <SnapshotStat
          label="LTV : CAC"
          tooltip="Average customer lifetime value ÷ customer acquisition cost (ad spend ÷ new customers in this range). 3:1 or higher is generally considered healthy for a SaaS business."
          value={ltvToCac === null ? "-" : `${ltvToCac.toFixed(1)}:1`}
          tone={ltvToCac !== null && ltvToCac >= 3 ? "positive" : undefined}
        />
        <SnapshotStat
          label="Churn Rate"
          tooltip="Share of active subscriptions canceled in this range."
          value={formatPercent(data.churnRate)}
          tone="negative"
        />
        <SnapshotStat
          label="Trial Conversion"
          tooltip="Share of trials in this range that converted to a paid subscription."
          value={formatPercent(data.trialConversionRate)}
        />
      </CardContent>
    </Card>
  );
}

function CallsSnapshotCard({ clientId, range }: { clientId: string; range: { from: string; to: string } }) {
  const { data } = useQuery({
    queryKey: ["calls", clientId, range.from, range.to],
    queryFn: () => getCalls(clientId, range),
  });
  if (!data) return null;

  return (
    <Card className="px-4">
      <CardHeader className="flex flex-row items-center justify-between px-0">
        <CardTitle className="text-sm">Calls Snapshot</CardTitle>
        <Link href={`/clients/${clientId}/funnel`} className="text-xs font-medium text-primary hover:underline">
          View funnel →
        </Link>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-6 px-0">
        <SnapshotStat label="Total Calls" tooltip="Number of tracked calls in this range." value={formatNumber(data.totalCalls)} />
        <SnapshotStat
          label="Qualified Rate"
          tooltip="Share of calls manually marked qualified on the Funnel page."
          value={formatPercent(data.qualifiedRate)}
          tone="positive"
        />
        <SnapshotStat
          label="Top Campaign"
          tooltip="The campaign that drove the most calls in this range."
          value={data.byCampaign[0]?.campaign_name ?? "-"}
        />
      </CardContent>
    </Card>
  );
}

function NicheSnapshotRow({
  clientId,
  range,
  niche,
  aov,
  cost,
}: {
  clientId: string;
  range: { from: string; to: string };
  niche: Niche | undefined;
  aov: number | null;
  cost: number;
}) {
  if (isEcomLike(niche)) return <EcommerceSnapshotCard clientId={clientId} range={range} aov={aov} />;
  if (niche === "saas") return <SaasSnapshotCard clientId={clientId} range={range} cost={cost} />;
  if (niche === "call" || niche === "lead_gen") return <CallsSnapshotCard clientId={clientId} range={range} />;
  return null;
}

function BestPerformingCard({
  clientId,
  range,
  goal,
}: {
  clientId: string;
  range: { from: string; to: string };
  goal: "leads" | "sales";
}) {
  const { data, isLoading } = useQuery({
    queryKey: ["campaigns", clientId, range.from, range.to, "creative"],
    queryFn: () => getFunnel(clientId, range, "creative"),
  });

  const topRows = useMemo(
    () => [...(data?.campaigns ?? [])].sort((a, b) => b.revenue - a.revenue).slice(0, BEST_PERFORMING_LIMIT),
    [data]
  );

  return (
    <Card className="overflow-x-auto px-0">
      <CardHeader className="flex flex-row items-center justify-between px-4">
        <CardTitle className="text-sm">Best Performing Ads</CardTitle>
        <Link
          href={`/clients/${clientId}/campaigns?view=creative`}
          className="text-xs font-medium text-primary hover:underline"
        >
          View all
        </Link>
      </CardHeader>
      <CardContent className="px-0">
        {isLoading && <Skeleton className="mx-4 h-48" />}
        {!isLoading && (
          <CampaignBreakdownTable
            rows={topRows}
            nameColumnLabel="Ad"
            goal={goal}
            getHref={(row) =>
              row.platform && row.campaignName
                ? `/clients/${clientId}/campaigns/${encodeURIComponent(row.platform)}/${encodeURIComponent(row.campaignName)}/creatives/${encodeURIComponent(row.name)}`
                : null
            }
          />
        )}
      </CardContent>
    </Card>
  );
}

export function OverviewClient({ clientId }: { clientId: string }) {
  const { preset, setPreset, customRange, setCustomRange, range } = useDateRangeState("30d");
  const [view, setView] = useState<OverviewView>("pro");


  const { data, isLoading, isError } = useQuery({
    queryKey: ["overview", clientId, range.from, range.to],
    queryFn: () => getOverview(clientId, range),
  });
  const { data: clients } = useQuery({ queryKey: ["clients"], queryFn: getClients });
  const niche = clients?.find((c) => c.id === clientId)?.niche;
  const goal = campaignGoalForNiche(niche ?? "other");

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <ClientKicker clientId={clientId} />
          <h1 className="text-lg font-semibold">Overview</h1>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <SegmentedToggle
            value={view}
            onChange={setView}
            options={[
              { value: "basic", label: "Basic View" },
              { value: "pro", label: "Pro View" },
            ]}
          />
        </div>
      </div>

      {isError && (
        <p className="text-sm text-status-critical">Failed to load report. Is the API running?</p>
      )}

      {isLoading && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-24 w-full" />
          ))}
        </div>
      )}

      {data && view === "basic" && (
        <>
          <HeroKpiRow data={data} goal={goal} clientId={clientId} />

          <RevenueTrendCard clientId={clientId} range={range} preset={preset} leadBusiness={!isEcomLike(niche)} />

          <div className="flex flex-col gap-3">
            <p className="px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {isEcomLike(niche) ? "Orders" : "Funnel"}
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {isEcomLike(niche) ? (
                <>
                  <KpiTile
                    label="Orders"
                    tooltip="Total number of completed purchases in this date range."
                    value={formatNumber(data.sales)}
                    fromDate={data.from}
                  />
                  <KpiTile
                    label="AOV"
                    tooltip="Average order value: total revenue ÷ number of orders."
                    value={data.sales > 0 ? formatCurrency(data.revenue / data.sales) : "-"}
                    fromDate={data.from}
                  />
                </>
              ) : (
                <>
                  <KpiTile
                    label="Leads"
                    tooltip="Total number of leads captured in this date range."
                    value={formatNumber(data.leads)}
                    fromDate={data.from}
                  />
                  <KpiTile
                    label="Sales"
                    tooltip="Total number of purchases in this date range."
                    value={formatNumber(data.sales)}
                    fromDate={data.from}
                  />
                </>
              )}
            </div>
          </div>
        </>
      )}

      {data && view === "pro" && (
        <>
          <HeroKpiRow data={data} goal={goal} clientId={clientId} />

          <RevenueTrendCard clientId={clientId} range={range} preset={preset} leadBusiness={!isEcomLike(niche)} />

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            <div className="lg:col-span-2">
              <StatChartCard
                title="Profitability"
                data={data.series.map((p) => ({ label: p.date, cost: p.cost, revenue: p.revenue, profit: p.trueProfit }))}
                stats={[
                  {
                    key: "cost",
                    label: "Ad Spend",
                    value: formatCurrency(data.cost),
                    color: "var(--color-chart-2)",
                    tooltip: "Total ad spend across every connected platform in this date range, plus any manually-added custom costs.",
                  },
                  {
                    key: "revenue",
                    label: "Total Revenue",
                    value: formatCurrency(data.revenue),
                    color: "var(--color-chart-1)",
                    tooltip: "Every purchase recorded in this date range, whether or not it could be matched back to an ad-driven session.",
                  },
                  {
                    key: "profit",
                    label: "Profit",
                    value: formatCurrency(data.trueProfit),
                    color: "var(--color-chart-3)",
                    tooltip: "Total revenue minus ad spend (COGS-adjusted if a margin config is set in Settings).",
                  },
                ]}
                series={[
                  { key: "revenue", label: "Revenue", color: "var(--color-chart-1)" },
                  { key: "cost", label: "Ad Spend", color: "var(--color-chart-2)" },
                  { key: "profit", label: "Profit", color: "var(--color-chart-3)", fillArea: false },
                ]}
              />
            </div>
            {isEcomLike(niche) ? (
              <CartConversionCard clientId={clientId} range={range} />
            ) : (
              <ConversionCard leads={data.leads} sales={data.sales} />
            )}
          </div>

          {/* Real costs (fix/costs): actual COGS, fees, fulfillment and the agency fee. Team only. */}
          {isEcomLike(niche) && <RealProfitCard clientId={clientId} from={range.from} to={range.to} />}

          <NicheSnapshotRow
            clientId={clientId}
            range={range}
            niche={niche}
            aov={data.sales > 0 ? data.revenue / data.sales : null}
            cost={data.cost}
          />

          {/* Performance spike flags (api lib/spikeFlags.ts): only shows when something flagged. */}
          <PerformanceFlagsCard clientId={clientId} />

          <BudgetPacingCard clientId={clientId} />

          <ForecastSection clientId={clientId} />

          <BestPerformingCard clientId={clientId} range={range} goal={goal} />

          {isEcomLike(niche) && <TopProductsCard clientId={clientId} range={range} />}
        </>
      )}
    </div>
  );
}
