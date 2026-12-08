"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownRight, ArrowRight, ArrowUpRight } from "lucide-react";
import { Bar, BarChart, CartesianGrid, Cell, XAxis, YAxis } from "recharts";
import { ChartConfig, ChartContainer, ChartTooltip } from "@/components/ui/chart";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { InfoTooltip } from "@/components/ui/info-tooltip";
import { getOverview, type DateRange } from "@/lib/api";
import type { RangePreset } from "@/lib/date-range";
import { formatCurrency, formatDateShort } from "@/lib/format";
import { cn } from "@/lib/utils";

// Revenue trend (2026-12-08). Follows the page's date range: the picked range
// becomes the latest period, and the bars show it next to earlier periods of
// the same length (7 days → last 4 weeks, 30 days → last 6 months-ish, This
// month / Last month → last 6 calendar months). Up/down/flat is judged on
// revenue PER DAY, so a period that's still in progress (it includes today)
// or a shorter calendar month doesn't read as a drop.

const FLAT_BAND = 5; // within ±5% counts as flat
const MAX_HISTORY_DAYS = 400;

interface Bucket {
  from: string;
  to: string;
  label: string;
  rangeLabel: string;
  days: number;
}

function parse(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function iso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addDays(isoDate: string, n: number): string {
  const d = parse(isoDate);
  d.setDate(d.getDate() + n);
  return iso(d);
}

function daysBetween(from: string, to: string): number {
  return Math.round((parse(to).getTime() - parse(from).getTime()) / 86400000) + 1;
}

function periodsFor(length: number): number {
  const wanted = length <= 14 ? 4 : length <= 62 ? 6 : 4;
  return Math.max(2, Math.min(wanted, Math.floor(MAX_HISTORY_DAYS / length)));
}

function buildBuckets(range: DateRange, preset: RangePreset): Bucket[] {
  if (preset === "this_month" || preset === "last_month") {
    const end = parse(range.to);
    return Array.from({ length: 6 }, (_, i) => {
      const start = new Date(end.getFullYear(), end.getMonth() - (5 - i), 1);
      const monthEnd = new Date(start.getFullYear(), start.getMonth() + 1, 0);
      const to = i === 5 ? range.to : iso(monthEnd);
      const from = iso(start);
      const label = new Intl.DateTimeFormat("en-US", { month: "short", year: "2-digit" }).format(start);
      return { from, to, label, rangeLabel: `${formatDateShort(from)} to ${formatDateShort(to)}`, days: daysBetween(from, to) };
    });
  }
  const length = daysBetween(range.from, range.to);
  const count = periodsFor(length);
  return Array.from({ length: count }, (_, i) => {
    const to = addDays(range.to, -(count - 1 - i) * length);
    const from = addDays(to, -(length - 1));
    const rangeLabel = `${formatDateShort(from)} to ${formatDateShort(to)}`;
    return { from, to, label: length === 1 ? formatDateShort(to) : `${formatDateShort(from)}–${formatDateShort(to)}`, rangeLabel, days: length };
  });
}

type Verdict = "up" | "down" | "flat";
const VERDICT: Record<Verdict, { label: string; icon: typeof ArrowUpRight; className: string }> = {
  up: { label: "Trending up", icon: ArrowUpRight, className: "text-status-good" },
  down: { label: "Trending down", icon: ArrowDownRight, className: "text-status-critical" },
  flat: { label: "Flat", icon: ArrowRight, className: "text-muted-foreground" },
};

function verdictOf(pct: number | null): Verdict {
  if (pct === null || Math.abs(pct) < FLAT_BAND) return "flat";
  return pct > 0 ? "up" : "down";
}

function signedPct(pct: number | null): string {
  if (pct === null) return "n/a";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

const config = { revenue: { label: "Revenue", color: "var(--color-chart-1)" } } satisfies ChartConfig;

interface Point extends Bucket {
  revenue: number;
  perDay: number | null;
  partial: boolean;
  completeDays: number;
}

export function RevenueTrendCard({
  clientId,
  range,
  preset,
}: {
  clientId: string;
  range: DateRange;
  preset: RangePreset;
}) {
  const buckets = useMemo(() => buildBuckets(range, preset), [range, preset]);
  const fetchRange = { from: buckets[0].from, to: buckets[buckets.length - 1].to };
  const { data, isLoading, isError } = useQuery({
    queryKey: ["revenue-trend", clientId, fetchRange.from, fetchRange.to],
    queryFn: () => getOverview(clientId, fetchRange),
  });

  const model = useMemo(() => {
    if (!data) return null;
    const today = iso(new Date());
    const byDate = new Map(data.series.map((p) => [p.date, p.revenue]));
    const points: Point[] = buckets.map((b) => {
      let revenue = 0;
      let completeRevenue = 0;
      let completeDays = 0;
      for (let d = b.from; d <= b.to; d = addDays(d, 1)) {
        const v = byDate.get(d) ?? 0;
        revenue += v;
        if (d < today) {
          completeRevenue += v;
          completeDays += 1;
        }
      }
      return {
        ...b,
        revenue,
        completeDays,
        partial: b.to >= today,
        perDay: completeDays > 0 ? completeRevenue / completeDays : null,
      };
    });
    const cur = points[points.length - 1];
    const prev = points[points.length - 2];
    const change = cur.perDay !== null && prev.perDay ? ((cur.perDay - prev.perDay) / prev.perDay) * 100 : null;

    // Direction across all periods: least-squares slope of revenue/day,
    // as % of the average per period.
    const ys = points.map((p, i) => ({ x: i, y: p.perDay })).filter((p): p is { x: number; y: number } => p.y !== null);
    let trend: number | null = null;
    if (ys.length >= 3) {
      const mx = ys.reduce((s, p) => s + p.x, 0) / ys.length;
      const my = ys.reduce((s, p) => s + p.y, 0) / ys.length;
      const num = ys.reduce((s, p) => s + (p.x - mx) * (p.y - my), 0);
      const den = ys.reduce((s, p) => s + (p.x - mx) ** 2, 0);
      trend = my > 0 && den > 0 ? (num / den / my) * 100 : null;
    }
    const earlier = points.slice(0, -1);
    const earlierAvg = earlier.reduce((s, p) => s + p.revenue, 0) / earlier.length;
    const pace = cur.partial && cur.perDay !== null ? cur.perDay * cur.days : null;
    return { points, cur, prev, change, trend, earlierAvg, pace };
  }, [data, buckets]);

  const unit = preset === "this_month" || preset === "last_month" ? "month" : "period";

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <div className="flex items-center gap-1.5">
          <CardTitle>Revenue trend</CardTitle>
          <InfoTooltip text="Store revenue (refunds excluded) for the selected date range next to earlier periods of the same length, so you can see whether revenue is trending up, down or flat. Change and trend compare revenue per day, so a period still in progress or a shorter month isn't counted as a drop. Within ±5% counts as flat." />
        </div>
        <p className="text-xs text-muted-foreground">
          {buckets.length} {unit === "month" ? "months" : `periods of ${buckets[0].days} day${buckets[0].days === 1 ? "" : "s"}`}, ending{" "}
          {formatDateShort(buckets[buckets.length - 1].to)}
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 px-0">
        {isLoading && <Skeleton className="h-72 w-full" />}
        {isError && <p className="text-sm text-status-critical">Couldn&apos;t load the revenue trend.</p>}
        {model && (
          <>
            <div className="flex flex-wrap items-start gap-x-8 gap-y-3">
              <div className="flex flex-col gap-1">
                <p className="text-xs font-medium text-muted-foreground">
                  This {unit}
                  {model.cur.partial ? " (so far)" : ""}
                </p>
                <p className="text-xl font-semibold tabular-nums text-foreground">{formatCurrency(model.cur.revenue)}</p>
                <p className="text-xs text-muted-foreground">
                  {model.pace !== null ? `On pace for ${formatCurrency(model.pace)}` : model.cur.rangeLabel}
                </p>
              </div>
              <div className="flex flex-col gap-1">
                <p className="text-xs font-medium text-muted-foreground">Previous {unit}</p>
                <p className="text-xl font-semibold tabular-nums text-foreground">{formatCurrency(model.prev.revenue)}</p>
                <p className="text-xs text-muted-foreground">{model.prev.rangeLabel}</p>
              </div>
              <Change label={`Change vs previous ${unit}`} pct={model.change} note="revenue per day" />
              <Change
                label={`Trend over ${model.points.length} ${unit === "month" ? "months" : "periods"}`}
                pct={model.trend}
                note={`per ${unit} · avg ${formatCurrency(model.earlierAvg)} before this one`}
              />
            </div>
            <ChartContainer config={config} className="aspect-auto h-64 w-full">
              <BarChart data={model.points} margin={{ left: 0, right: 12, top: 12, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke="var(--border)" />
                <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} minTickGap={8} fontSize={11} />
                <YAxis
                  tickLine={false}
                  axisLine={false}
                  tickMargin={8}
                  width={56}
                  tickFormatter={(v: number) => (v >= 1000 ? `$${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : `$${v}`)}
                />
                <ChartTooltip
                  cursor={{ fill: "var(--muted)", opacity: 0.4 }}
                  content={({ active, payload }) => {
                    const p = active ? (payload?.[0]?.payload as Point | undefined) : undefined;
                    if (!p) return null;
                    return (
                      <div className="rounded-lg border bg-background px-3 py-2 text-xs shadow-md">
                        <p className="font-medium text-foreground">{p.rangeLabel}{p.partial ? " (in progress)" : ""}</p>
                        <p className="mt-1 tabular-nums text-foreground">{formatCurrency(p.revenue)} revenue</p>
                        <p className="tabular-nums text-muted-foreground">
                          {p.perDay !== null ? `${formatCurrency(p.perDay)}/day` : "no complete days yet"}
                        </p>
                      </div>
                    );
                  }}
                />
                <Bar dataKey="revenue" radius={[4, 4, 0, 0]} maxBarSize={56} isAnimationActive={false}>
                  {model.points.map((p) => (
                    <Cell key={p.from} fill="var(--color-revenue)" fillOpacity={p.partial ? 0.45 : 1} />
                  ))}
                </Bar>
              </BarChart>
            </ChartContainer>
            {model.cur.partial && (
              <p className="text-xs text-muted-foreground">
                The lighter bar is still in progress (it includes today), so it&apos;s compared per day, not by total.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function Change({ label, pct, note }: { label: string; pct: number | null; note: string }) {
  const v = VERDICT[verdictOf(pct)];
  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className={cn("flex items-center gap-1 text-xl font-semibold tabular-nums", v.className)}>
        <v.icon className="size-5" />
        {signedPct(pct)}
      </p>
      <p className="text-xs text-muted-foreground">
        <span className={cn("font-medium", v.className)}>{pct === null ? "Not enough history" : v.label}</span> · {note}
      </p>
    </div>
  );
}
