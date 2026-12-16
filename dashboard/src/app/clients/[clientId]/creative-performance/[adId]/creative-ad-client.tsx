"use client";

import Link from "next/link";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getCreativeAdDetail, type CreativeMetrics } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { SegmentedToggle } from "@/components/segmented-toggle";
import { RetentionChart, TREND_LABEL, TrendMetric, WeeklyTrendChart } from "@/components/creative-charts";
import { CLICK_METRICS, MetricDef, RESULT_METRICS, VIDEO_METRICS } from "@/lib/creative-format";
import { formatDateShort } from "@/lib/format";
import { Metric } from "../creative-performance-client";

// One ad from the Creative tab (2026-12-15): every number for the last 90 days
// or all time against the client's average, the retention curve, the weekly
// trend, and the ad's copy, so the hook, the body and the words can be judged.

type Period = "last90" | "allTime";

export function CreativeAdClient({ clientId, adId }: { clientId: string; adId: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["creative-ad", clientId, adId], queryFn: () => getCreativeAdDetail(clientId, adId) });
  const [period, setPeriod] = useState<Period>("last90");
  const [trend, setTrend] = useState<TrendMetric | null>(null);
  if (isLoading) return <Skeleton className="h-96 w-full" />;
  if (error || !data) return <p className="text-sm text-muted-foreground">No data for this ad.</p>;

  const isVideo = data.kind === "video";
  const m: CreativeMetrics = (period === "last90" ? data.last90 : data.allTime) ?? data.allTime;
  const trendMetric: TrendMetric = trend ?? (isVideo ? "hookRate" : "ctr");
  const trendOptions: TrendMetric[] = isVideo ? ["hookRate", "holdRate", "ctr", "roas", "spend"] : ["ctr", "roas", "spend"];

  return (
    <div className="space-y-6">
      <div>
        <Link href={`/clients/${clientId}/creative-performance`} className="text-sm text-muted-foreground hover:text-foreground">
          ← Creative
        </Link>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">{data.adName ?? data.adId}</h1>
        <p className="text-sm text-muted-foreground">
          {isVideo ? "Video" : "Static"} · {data.campaignName ?? "No campaign name"}
          {data.adsetName ? ` · ${data.adsetName}` : ""}
          {data.firstDate && data.lastDate ? ` · ran ${formatDateShort(data.firstDate)} to ${formatDateShort(data.lastDate)}` : ""}
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,320px)_1fr]">
        <Card>
          <CardContent className="space-y-4 p-4">
            {isVideo && data.media.assetUrl ? (
              <video src={data.media.assetUrl} poster={data.media.thumbnailUrl ?? undefined} controls preload="metadata" className="w-full rounded-md border" />
            ) : data.media.thumbnailUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={data.media.assetUrl ?? data.media.thumbnailUrl} alt={`${data.adName ?? "Ad"} creative`} className="w-full rounded-md border" />
            ) : (
              <p className="text-sm text-muted-foreground">Meta didn&apos;t return the creative.</p>
            )}
            <Copy label="Primary text" text={data.copy.primaryText} />
            <Copy label="Headline" text={data.copy.headline} />
            <Copy label="Description" text={data.copy.description} />
            {data.copy.landingUrl && (
              <div>
                <p className="text-xs text-muted-foreground">Link</p>
                <a href={data.copy.landingUrl} target="_blank" rel="noreferrer" className="break-all text-sm underline">
                  {data.copy.landingUrl}
                </a>
              </div>
            )}
          </CardContent>
        </Card>

        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SegmentedToggle<Period>
              value={period}
              onChange={setPeriod}
              options={[
                { value: "last90", label: "Last 90 days" },
                { value: "allTime", label: "All time" },
              ]}
            />
            <p className="text-xs text-muted-foreground">
              {data.source === "meta" ? "Purchases and ROAS on Meta's numbers (Kado tracking is off)." : "Purchases and ROAS on Kado's numbers."} Kado ROAS {fmtX(m.kadoRoas)}, Meta ROAS {fmtX(m.metaRoas)}.
            </p>
          </div>
          {period === "last90" && !data.last90 && <p className="text-sm text-muted-foreground">This ad didn&apos;t run in the last 90 days. Showing all time.</p>}

          <Section title="Results" defs={RESULT_METRICS} m={m} avg={data.average} />
          {isVideo && <Section title="Video" defs={VIDEO_METRICS} m={m} avg={data.average} />}
          <Section title="Clicks and costs" defs={CLICK_METRICS} m={m} avg={data.average} />

          {isVideo && m.video && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Retention: % of plays still watching</CardTitle>
              </CardHeader>
              <CardContent>
                <RetentionChart points={m.video.retention} average={data.average?.video?.retention ?? null} />
                <p className="mt-2 text-xs text-muted-foreground">
                  A steep drop between Start and 25% is the hook; between 25% and 75% is the body. Meta doesn&apos;t report the second people clicked, only the totals.
                </p>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
              <CardTitle className="text-base">Week by week (all time)</CardTitle>
              <SegmentedToggle<TrendMetric> value={trendMetric} onChange={setTrend} options={trendOptions.map((t) => ({ value: t, label: TREND_LABEL[t] }))} />
            </CardHeader>
            <CardContent>
              <WeeklyTrendChart weeks={data.weeks} metric={trendMetric} />
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

const fmtX = (v: number | null) => (v === null ? "-" : `${v.toFixed(2)}x`);

function Copy({ label, text }: { label: string; text: string | null }) {
  if (!text) return null;
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="whitespace-pre-wrap text-sm">{text}</p>
    </div>
  );
}

function Section({ title, defs, m, avg }: { title: string; defs: MetricDef[]; m: CreativeMetrics; avg: CreativeMetrics | null }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3">
          {defs.map((d) => (
            <div key={d.key}>
              <Metric def={d} m={m} avg={avg} />
              <p className="text-[11px] text-muted-foreground">avg {avg && d.get(avg) !== null ? d.show(d.get(avg)) : "-"}</p>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}
