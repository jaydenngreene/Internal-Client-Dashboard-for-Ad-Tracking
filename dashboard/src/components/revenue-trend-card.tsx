"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownRight, ArrowRight, ArrowUpRight } from "lucide-react";
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import {
  ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { InfoTooltip } from "@/components/ui/info-tooltip";
import { getOverview } from "@/lib/api";
import { formatCurrency, formatDateShort } from "@/lib/format";
import { cn } from "@/lib/utils";

// Month-over-month revenue trend (2026-12-08). Always the last 30 complete
// days vs the 30 before them, whatever range the page is set to, so the
// "are we going up, down or flat" read is the same every time you look.
// Lines are 7-day rolling averages: daily store revenue is too spiky to read
// a direction from. Today is left out because a partial day always looks
// like a drop.

const DAYS = 30;
const SMOOTH = 7;
const FLAT_BAND = 5; // within ±5% counts as flat

function localIso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function shift(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return localIso(d);
}

const config = {
  current: { label: "Last 30 days", color: "var(--color-chart-1)" },
  previous: { label: "Previous 30 days", color: "var(--muted-foreground)" },
} satisfies ChartConfig;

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

function pctChange(now: number, before: number): number | null {
  return before > 0 ? ((now - before) / before) * 100 : null;
}

function signedPct(pct: number | null): string {
  if (pct === null) return "n/a";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

export function RevenueTrendCard({ clientId }: { clientId: string }) {
  // 2 x 30 days plus a 6-day warm-up so the first previous-period point is
  // already a full 7-day average.
  const range = { from: shift(-(DAYS * 2 + SMOOTH - 1)), to: shift(-1) };
  const { data, isLoading, isError } = useQuery({
    queryKey: ["revenue-trend", clientId, range.from, range.to],
    queryFn: () => getOverview(clientId, range),
  });

  const model = useMemo(() => {
    if (!data) return null;
    const rev = data.series.map((p) => p.revenue);
    const dates = data.series.map((p) => p.date);
    const n = rev.length;
    if (n < DAYS * 2) return null;
    const avg = (end: number) => {
      const start = Math.max(0, end - SMOOTH + 1);
      const slice = rev.slice(start, end + 1);
      return slice.reduce((s, v) => s + v, 0) / slice.length;
    };
    const curStart = n - DAYS;
    const prevStart = n - DAYS * 2;
    const points = Array.from({ length: DAYS }, (_, i) => ({
      label: formatDateShort(dates[curStart + i]),
      previousDate: formatDateShort(dates[prevStart + i]),
      current: Math.round(avg(curStart + i)),
      previous: Math.round(avg(prevStart + i)),
    }));
    const sum = (a: number, b: number) => rev.slice(a, b).reduce((s, v) => s + v, 0);
    const current = sum(curStart, n);
    const previous = sum(prevStart, curStart);
    const last7 = sum(n - 7, n) / 7;
    const prior23 = sum(curStart, n - 7) / (DAYS - 7);
    return {
      points,
      current,
      previous,
      change: pctChange(current, previous),
      last7,
      momentum: pctChange(last7, prior23),
      currentRange: `${formatDateShort(dates[curStart])} to ${formatDateShort(dates[n - 1])}`,
      previousRange: `${formatDateShort(dates[prevStart])} to ${formatDateShort(dates[curStart - 1])}`,
    };
  }, [data]);

  const verdict = verdictOf(model?.change ?? null);
  const V = VERDICT[verdict];
  const momentumVerdict = verdictOf(model?.momentum ?? null);

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <div className="flex items-center gap-1.5">
          <CardTitle>Revenue trend: month over month</CardTitle>
          <InfoTooltip text="Store revenue (refunds excluded) for the last 30 complete days vs the 30 days before. Lines are 7-day rolling averages so the direction is readable. Within ±5% counts as flat. Today is excluded because it isn't over yet. Always uses these fixed windows, not the date range picker." />
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 px-0">
        {isLoading && <Skeleton className="h-72 w-full" />}
        {isError && <p className="text-sm text-status-critical">Couldn&apos;t load the revenue trend.</p>}
        {!isLoading && !isError && !model && (
          <p className="text-sm text-muted-foreground">Not enough history yet: this needs 60 days of data.</p>
        )}
        {model && (
          <>
            <div className="flex flex-wrap items-start gap-x-8 gap-y-3">
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-1.5">
                  <span className="size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: config.current.color }} />
                  <p className="text-xs font-medium text-muted-foreground">Last 30 days</p>
                </div>
                <p className="text-xl font-semibold tabular-nums text-foreground">{formatCurrency(model.current)}</p>
                <p className="text-xs text-muted-foreground">{model.currentRange}</p>
              </div>
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-1.5">
                  <span className="size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: config.previous.color }} />
                  <p className="text-xs font-medium text-muted-foreground">Previous 30 days</p>
                </div>
                <p className="text-xl font-semibold tabular-nums text-foreground">{formatCurrency(model.previous)}</p>
                <p className="text-xs text-muted-foreground">{model.previousRange}</p>
              </div>
              <div className="flex flex-col gap-1">
                <p className="text-xs font-medium text-muted-foreground">Change</p>
                <p className={cn("flex items-center gap-1 text-xl font-semibold tabular-nums", V.className)}>
                  <V.icon className="size-5" />
                  {signedPct(model.change)}
                </p>
                <p className={cn("text-xs font-medium", V.className)}>
                  {model.change === null ? "No revenue in the previous 30 days to compare" : V.label}
                </p>
              </div>
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-1.5">
                  <p className="text-xs font-medium text-muted-foreground">Last 7 days pace</p>
                  <InfoTooltip text="Average revenue per day over the last 7 days, compared with the 23 days before that in the same 30-day window. Shows whether the most recent week is speeding up or slowing down." />
                </div>
                <p className="text-xl font-semibold tabular-nums text-foreground">{formatCurrency(model.last7)}/day</p>
                <p className={cn("text-xs font-medium", VERDICT[momentumVerdict].className)}>
                  {signedPct(model.momentum)} vs earlier this month
                </p>
              </div>
            </div>
            <ChartContainer config={config} className="aspect-auto h-64 w-full">
              <LineChart data={model.points} margin={{ left: 0, right: 12, top: 12, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke="var(--border)" />
                <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} minTickGap={32} />
                <YAxis
                  tickLine={false}
                  axisLine={false}
                  tickMargin={8}
                  width={56}
                  tickFormatter={(v: number) => (v >= 1000 ? `$${(v / 1000).toFixed(1)}k` : `$${v}`)}
                />
                <ChartTooltip
                  content={
                    <ChartTooltipContent
                      indicator="line"
                      labelFormatter={(label, payload) => {
                        const prev = payload?.[0]?.payload?.previousDate;
                        return `${label}${prev ? ` vs ${prev}` : ""} (7-day avg/day)`;
                      }}
                      formatter={(value, name) => (
                        <div className="flex w-full items-center justify-between gap-3">
                          <span className="text-muted-foreground">
                            {config[name as keyof typeof config]?.label ?? name}
                          </span>
                          <span className="font-medium tabular-nums text-foreground">
                            {formatCurrency(Number(value))}
                          </span>
                        </div>
                      )}
                    />
                  }
                />
                <Line
                  dataKey="previous"
                  type="monotone"
                  stroke="var(--color-previous)"
                  strokeWidth={2}
                  strokeDasharray="4 4"
                  dot={false}
                  isAnimationActive={false}
                />
                <Line
                  dataKey="current"
                  type="monotone"
                  stroke="var(--color-current)"
                  strokeWidth={2}
                  dot={false}
                  isAnimationActive={false}
                />
                <ChartLegend content={<ChartLegendContent />} />
              </LineChart>
            </ChartContainer>
          </>
        )}
      </CardContent>
    </Card>
  );
}
