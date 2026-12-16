"use client";

import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import { ChartConfig, ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import type { CreativeWeek, RetentionPoint } from "@/lib/api";
import { formatDateShort } from "@/lib/format";

// Creative tab charts (2026-12-15). Colors are the dashboard's chart tokens:
// chart-1 for this ad, chart-3 (dashed) for the client's average, validated
// for color-blind separation in light and dark mode. One y-axis per chart.

const retentionConfig = {
  ad: { label: "This ad", color: "var(--color-chart-1)" },
  avg: { label: "Client average", color: "var(--color-chart-3)" },
} satisfies ChartConfig;

/** % of plays still watching at each point of the video. */
export function RetentionChart({ points, average, compact = false }: { points: RetentionPoint[]; average?: RetentionPoint[] | null; compact?: boolean }) {
  const data = points.map((p, i) => ({ point: p.point, ad: p.pct, avg: average?.[i]?.pct ?? null }));
  if (!data.some((d) => d.ad !== null && d.point !== "Start")) {
    return <p className="text-xs text-muted-foreground">No retention data from Meta yet.</p>;
  }
  return (
    <ChartContainer config={retentionConfig} className={compact ? "aspect-auto h-28 w-full" : "aspect-auto h-64 w-full"}>
      <LineChart data={data} margin={{ left: 0, right: 12, top: 8, bottom: 0 }} accessibilityLayer>
        <CartesianGrid vertical={false} stroke="var(--border)" />
        <XAxis dataKey="point" tickLine={false} axisLine={false} tickMargin={6} fontSize={compact ? 10 : 12} />
        <YAxis domain={[0, 100]} tickLine={false} axisLine={false} width={compact ? 30 : 40} tickFormatter={(v) => `${v}%`} fontSize={compact ? 10 : 12} />
        <ChartTooltip content={<ChartTooltipContent formatter={(v, name) => `${retentionConfig[name as "ad" | "avg"]?.label ?? name}: ${Number(v).toFixed(1)}% still watching`} />} />
        {average && <Line dataKey="avg" type="monotone" stroke="var(--color-avg)" strokeWidth={2} strokeDasharray="5 4" dot={false} isAnimationActive={false} connectNulls />}
        <Line dataKey="ad" type="monotone" stroke="var(--color-ad)" strokeWidth={2} dot={{ r: compact ? 2.5 : 4 }} isAnimationActive={false} connectNulls />
        {average && <ChartLegend content={<ChartLegendContent />} />}
      </LineChart>
    </ChartContainer>
  );
}

export type TrendMetric = "hookRate" | "holdRate" | "ctr" | "roas" | "spend";
export const TREND_LABEL: Record<TrendMetric, string> = { hookRate: "Hook rate", holdRate: "Hold rate", ctr: "Link CTR", roas: "ROAS", spend: "Spend" };

function trendValue(w: CreativeWeek, m: TrendMetric): number | null {
  const v = w[m];
  if (v === null) return null;
  return m === "hookRate" || m === "holdRate" || m === "ctr" ? v * 100 : v;
}
export function formatTrend(m: TrendMetric, v: number | null): string {
  if (v === null) return "-";
  if (m === "roas") return `${v.toFixed(2)}x`;
  if (m === "spend") return `$${v.toFixed(0)}`;
  return `${v.toFixed(m === "ctr" ? 2 : 1)}%`;
}

/** One metric, week by week (weeks start Monday, ET). */
export function WeeklyTrendChart({ weeks, metric }: { weeks: CreativeWeek[]; metric: TrendMetric }) {
  const config = { v: { label: TREND_LABEL[metric], color: "var(--color-chart-1)" } } satisfies ChartConfig;
  const data = weeks.map((w) => ({ label: `Wk of ${formatDateShort(w.week)}`, v: trendValue(w, metric) }));
  if (!data.some((d) => d.v !== null)) return <p className="text-sm text-muted-foreground">No {TREND_LABEL[metric].toLowerCase()} data for this ad yet.</p>;
  return (
    <ChartContainer config={config} className="aspect-auto h-64 w-full">
      <LineChart data={data} margin={{ left: 0, right: 12, top: 8, bottom: 0 }} accessibilityLayer>
        <CartesianGrid vertical={false} stroke="var(--border)" />
        <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} minTickGap={24} />
        <YAxis tickLine={false} axisLine={false} width={48} tickFormatter={(v) => formatTrend(metric, v)} />
        <ChartTooltip content={<ChartTooltipContent formatter={(v) => `${TREND_LABEL[metric]}: ${formatTrend(metric, Number(v))}`} />} />
        <Line dataKey="v" type="monotone" stroke="var(--color-v)" strokeWidth={2} dot={{ r: 4 }} isAnimationActive={false} connectNulls />
      </LineChart>
    </ChartContainer>
  );
}
