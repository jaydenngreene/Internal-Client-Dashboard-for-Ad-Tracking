"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownRight, ArrowRight, ArrowUpRight, CheckCircle2, Target, XCircle } from "lucide-react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, XAxis, YAxis } from "recharts";
import { ChartConfig, ChartContainer, ChartTooltip } from "@/components/ui/chart";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { InfoTooltip } from "@/components/ui/info-tooltip";
import { getPace, type DateRange, type PaceMetric, type PaceMode, type PacePeriod, type PaceReport } from "@/lib/api";
import type { RangePreset } from "@/lib/date-range";
import { formatCurrency, formatDateShort } from "@/lib/format";
import { cn } from "@/lib/utils";

// Trend & pace (2026-12-08). Follows the page's date range: the picked range
// is the latest bar, next to earlier periods of the same length (or the last
// 6 calendar months for This month / Last month). All numbers come from the
// API's pace engine (api/src/lib/pace.ts), the same one the Data Export,
// pace alerts and report emails use. Up/down is judged per complete day, so
// an in-progress period never reads as a drop. ROAS is blended.

const FLAT_BAND = 5;

export function paceModeFor(preset: RangePreset): PaceMode {
  return preset === "this_month" || preset === "last_month" ? "months" : "days";
}

type TileMetric = Exclude<PaceMetric, "spend">;
type Tile = { key: TileMetric; label: string; money: boolean };
const TILES: Tile[] = [
  { key: "revenue", label: "Revenue", money: true },
  { key: "profit", label: "Profit", money: true },
  { key: "orders", label: "Orders", money: false },
  { key: "newCustomers", label: "New customers", money: false },
  { key: "returningCustomers", label: "Returning customers", money: false },
];

// Lead and service businesses (2026-12-26): leads, booked calls, phone calls
// and closed sales instead of orders and new vs returning customers.
function leadTiles(report: PaceReport | undefined): Tile[] {
  const sum = (k: PaceMetric) => (report ? report.periods.reduce((s, p) => s + p.totals[k], 0) : 0);
  // Kado's own form fills when the pixel sees any; otherwise what Meta reports (instant forms).
  const leads: Tile = sum("leads") > 0 || sum("metaLeads") === 0
    ? { key: "leads", label: "Leads", money: false }
    : { key: "metaLeads", label: "Leads (Meta)", money: false };
  const tiles: Tile[] = [leads, { key: "bookedCalls", label: "Booked calls (Meta)", money: false }];
  if (sum("calls") > 0) tiles.push({ key: "calls", label: "Phone calls", money: false });
  tiles.push({ key: "orders", label: "Sales", money: false }, { key: "revenue", label: "Revenue", money: true });
  return tiles;
}

const config = {
  actual: { label: "Actual", color: "var(--color-chart-1)" },
  pace: { label: "On pace", color: "var(--color-chart-1)" },
} satisfies ChartConfig;

type Verdict = "up" | "down" | "flat";
const VERDICT: Record<Verdict, { label: string; icon: typeof ArrowUpRight; className: string }> = {
  up: { label: "Up", icon: ArrowUpRight, className: "text-status-good" },
  down: { label: "Down", icon: ArrowDownRight, className: "text-status-critical" },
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

function fmt(v: number, money: boolean): string {
  return money ? formatCurrency(v) : Math.round(v).toLocaleString("en-US");
}

function periodLabel(p: PacePeriod, mode: PaceMode): string {
  if (mode === "months") {
    const [y, m] = p.from.split("-").map(Number);
    return new Intl.DateTimeFormat("en-US", { month: "short", year: "2-digit" }).format(new Date(y, m - 1, 1));
  }
  return p.days === 1 ? formatDateShort(p.to) : `${formatDateShort(p.from)}–${formatDateShort(p.to)}`;
}

export function RevenueTrendCard({
  clientId,
  range,
  preset,
  leadBusiness = false,
}: {
  clientId: string;
  range: DateRange;
  preset: RangePreset;
  /** Lead, call, SaaS and info clients: lead tiles instead of store tiles. */
  leadBusiness?: boolean;
}) {
  const mode = paceModeFor(preset);
  const [picked, setMetric] = useState<TileMetric | null>(null);
  const { data, isLoading, isError } = useQuery({
    queryKey: ["pace", clientId, range.from, range.to, mode],
    queryFn: () => getPace(clientId, range, mode),
  });
  const tiles = leadBusiness ? leadTiles(data) : TILES;
  const metric = picked && tiles.some((t) => t.key === picked) ? picked : tiles[0].key;

  const unit = mode === "months" ? "month" : "period";

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <div className="flex items-center gap-1.5">
          <CardTitle>Trend &amp; pace</CardTitle>
          <InfoTooltip text={leadBusiness ? "The selected date range next to earlier periods of the same length (or the last 6 calendar months for This month / Last month). Changes compare values per complete day, so a period still in progress isn't counted as a drop; within ±5% counts as flat. 'On pace for' = average per complete day so far × the period's full length. Leads are form fills the Kado pixel tracked (or Meta's count when the pixel has none). Booked calls are what Meta reports. Sales and revenue come from the client's CRM or payments." : "The selected date range next to earlier periods of the same length (or the last 6 calendar months for This month / Last month). Changes compare values per complete day, so a period still in progress or a shorter month isn't counted as a drop; within ±5% counts as flat. 'On pace for' = average per complete day so far × the period's full length. Profit is after ad spend and margins. ROAS is blended: store revenue ÷ ad spend."} />
        </div>
        {data && (
          <p className="text-xs text-muted-foreground">
            {data.periods.length} {mode === "months" ? "months" : `periods of ${data.current.days} day${data.current.days === 1 ? "" : "s"}`}, ending{" "}
            {formatDateShort(data.current.to)}
          </p>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4 px-0">
        {isLoading && <Skeleton className="h-80 w-full" />}
        {isError && <p className="text-sm text-status-critical">Couldn&apos;t load the trend.</p>}
        {data && (
          <>
            {data.goal && <GoalPanel report={data} unit={unit} />}

            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
              {tiles.map((t) => (
                <MetricTile
                  key={t.key}
                  report={data}
                  metric={t.key}
                  label={t.label}
                  money={t.money}
                  unit={unit}
                  selected={metric === t.key}
                  onSelect={() => setMetric(t.key)}
                />
              ))}
            </div>

            {leadBusiness ? (
              <p className="text-xs text-muted-foreground">
                Cost per lead:{" "}
                <span className="font-medium tabular-nums text-foreground">
                  {data.current.totals[tiles[0].key] > 0 ? formatCurrency(data.current.totals.spend / data.current.totals[tiles[0].key]) : "n/a"}
                </span>
                {data.previous.totals[tiles[0].key] > 0 && (
                  <> · previous {unit} {formatCurrency(data.previous.totals.spend / data.previous.totals[tiles[0].key])}</>
                )}
                {" "}· Ad spend {formatCurrency(data.current.totals.spend)}
              </p>
            ) : (
            <p className="text-xs text-muted-foreground">
              Blended ROAS:{" "}
              <span className="font-medium tabular-nums text-foreground">
                {data.current.blendedRoas !== null ? `${data.current.blendedRoas.toFixed(2)}x` : "n/a"}
              </span>
              {data.current.projectedBlendedRoas !== null && (
                <> · on pace for <span className="font-medium tabular-nums text-foreground">{data.current.projectedBlendedRoas.toFixed(2)}x</span></>
              )}
              {data.previous.blendedRoas !== null && (
                <> · previous {unit} {data.previous.blendedRoas.toFixed(2)}x</>
              )}
            </p>
            )}

            <PaceChart report={data} metric={metric} money={tiles.find((t) => t.key === metric)!.money} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

function MetricTile({
  report,
  metric,
  label,
  money,
  unit,
  selected,
  onSelect,
}: {
  report: PaceReport;
  metric: TileMetric;
  label: string;
  money: boolean;
  unit: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const cur = report.current;
  const change = report.change[metric];
  const v = VERDICT[verdictOf(change)];
  const trend = report.trend[metric];
  const tv = VERDICT[verdictOf(trend)];
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        "flex flex-col gap-1 rounded-lg border p-3 text-left transition-colors hover:bg-muted/40",
        selected ? "border-foreground/40 bg-muted/30" : "border-border"
      )}
    >
      <p className="text-xs font-medium text-muted-foreground">
        {label}
        {cur.partial ? " so far" : ""}
      </p>
      <p className="text-lg font-semibold tabular-nums text-foreground">{fmt(cur.totals[metric], money)}</p>
      {cur.projected && (
        <p className="text-xs text-muted-foreground">
          On pace for <span className="font-medium tabular-nums text-foreground">{fmt(cur.projected[metric], money)}</span>
        </p>
      )}
      <p className={cn("flex items-center gap-0.5 text-xs font-medium tabular-nums", v.className)}>
        <v.icon className="size-3.5" />
        {signedPct(change)} <span className="font-normal text-muted-foreground">per day vs last {unit}</span>
      </p>
      <p className="text-xs text-muted-foreground">
        Trend: <span className={cn("font-medium", tv.className)}>{trend === null ? "n/a" : `${tv.label} ${signedPct(trend)}/${unit}`}</span>
      </p>
    </button>
  );
}

function GoalPanel({ report, unit }: { report: PaceReport; unit: string }) {
  const g = report.goal!;
  const done = g.status === "hit" || g.status === "missed";
  const tone =
    g.status === "hit" || g.status === "ahead"
      ? "text-status-good"
      : g.status === "on_track"
        ? "text-foreground"
        : "text-status-critical";
  const statusLabel = { hit: "Goal hit", missed: "Goal missed", ahead: "Ahead of goal", on_track: "On track", behind: "Behind goal" }[g.status];
  const Icon = g.status === "hit" ? CheckCircle2 : g.status === "missed" ? XCircle : Target;
  const soFarPct = Math.min(100, (g.soFar / g.period) * 100);
  const pacePct = Math.min(100, g.pctOfGoal);
  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-xs font-medium text-muted-foreground">
          Revenue goal for this {unit}: <span className="font-semibold tabular-nums text-foreground">{formatCurrency(g.period)}</span>
          {report.mode === "days" && <> ({formatCurrency(g.monthly)}/month)</>}
        </p>
        <p className={cn("flex items-center gap-1 text-sm font-semibold", tone)}>
          <Icon className="size-4" />
          {statusLabel}
        </p>
      </div>
      <div
        className="relative h-2.5 w-full overflow-hidden rounded-full bg-muted"
        role="img"
        aria-label={`${soFarPct.toFixed(0)}% of goal so far, on pace for ${g.pctOfGoal.toFixed(0)}%`}
      >
        {!done && <div className="absolute inset-y-0 left-0 rounded-full bg-chart-1/30" style={{ width: `${pacePct}%` }} />}
        <div className="absolute inset-y-0 left-0 rounded-full bg-chart-1" style={{ width: `${soFarPct}%` }} />
      </div>
      <p className="text-xs text-muted-foreground">
        <span className="font-medium tabular-nums text-foreground">{formatCurrency(g.soFar)}</span> so far ({((g.soFar / g.period) * 100).toFixed(0)}%)
        {!done && (
          <>
            {" "}· on pace for <span className="font-medium tabular-nums text-foreground">{formatCurrency(g.projected)}</span> ({g.pctOfGoal.toFixed(0)}% of goal)
            {g.neededPerDay !== null && g.neededPerDay > 0 && (
              <>
                {" "}· needs <span className="font-medium tabular-nums text-foreground">{formatCurrency(g.neededPerDay)}/day</span> for the last{" "}
                {g.remainingDays} day{g.remainingDays === 1 ? "" : "s"}
                {report.current.perDay && <> (currently {formatCurrency(report.current.perDay.revenue)}/day)</>}
              </>
            )}
          </>
        )}
      </p>
    </div>
  );
}

interface ChartPoint {
  label: string;
  period: PacePeriod;
  actual: number;
  pace: number;
}

function PaceChart({ report, metric, money }: { report: PaceReport; metric: TileMetric; money: boolean }) {
  const points: ChartPoint[] = report.periods.map((p) => {
    const actual = p.totals[metric];
    const projected = p.projected?.[metric] ?? actual;
    return { label: periodLabel(p, report.mode), period: p, actual, pace: actual >= 0 && projected > actual ? projected - actual : 0 };
  });
  const goal = metric === "revenue" && report.goal ? report.goal.period : null;
  const tick = (v: number) => (money ? (Math.abs(v) >= 1000 ? `$${(v / 1000).toFixed(Math.abs(v) >= 10000 ? 0 : 1)}k` : `$${v}`) : `${v}`);

  return (
    <>
      <ChartContainer config={config} className="aspect-auto h-64 w-full">
        <BarChart data={points} margin={{ left: 0, right: 12, top: 16, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} minTickGap={8} fontSize={11} />
          <YAxis tickLine={false} axisLine={false} tickMargin={8} width={56} tickFormatter={tick} />
          {goal !== null && (
            <ReferenceLine
              y={goal}
              stroke="var(--muted-foreground)"
              strokeDasharray="4 4"
              label={{ value: "Goal", position: "insideTopRight", fontSize: 11, fill: "var(--muted-foreground)" }}
            />
          )}
          <ChartTooltip
            cursor={{ fill: "var(--muted)", opacity: 0.4 }}
            content={({ active, payload }) => {
              const pt = active ? (payload?.[0]?.payload as ChartPoint | undefined) : undefined;
              if (!pt) return null;
              const p = pt.period;
              return (
                <div className="rounded-lg border bg-background px-3 py-2 text-xs shadow-md">
                  <p className="font-medium text-foreground">
                    {formatDateShort(p.from)} to {formatDateShort(p.to)}
                    {p.partial ? " (in progress)" : ""}
                  </p>
                  <p className="mt-1 tabular-nums text-foreground">{fmt(p.totals[metric], money)}</p>
                  {p.projected && <p className="tabular-nums text-foreground">On pace for {fmt(p.projected[metric], money)}</p>}
                  <p className="tabular-nums text-muted-foreground">
                    {p.perDay ? `${fmt(p.perDay[metric], money)}/day` : "no complete days yet"}
                  </p>
                  <p className="tabular-nums text-muted-foreground">
                    Blended ROAS {p.blendedRoas !== null ? `${p.blendedRoas.toFixed(2)}x` : "n/a"}
                  </p>
                </div>
              );
            }}
          />
          <Bar dataKey="actual" stackId="a" fill="var(--color-actual)" radius={[4, 4, 0, 0]} maxBarSize={56} isAnimationActive={false} />
          <Bar
            dataKey="pace"
            stackId="a"
            fill="var(--color-pace)"
            fillOpacity={0.18}
            stroke="var(--color-pace)"
            strokeDasharray="3 3"
            radius={[4, 4, 0, 0]}
            maxBarSize={56}
            isAnimationActive={false}
          />
        </BarChart>
      </ChartContainer>
      {report.current.partial && (
        <p className="text-xs text-muted-foreground">
          The dashed top on the last bar is where it&apos;s on pace to finish. Click a tile above to chart that metric.
        </p>
      )}
    </>
  );
}
