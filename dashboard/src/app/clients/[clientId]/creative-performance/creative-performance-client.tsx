"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { getCreativeOverview, type CreativeKind, type CreativeMetrics, type CreativePeriod, type CreativeTopList, type RankedCreative } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { RetentionChart } from "@/components/creative-charts";
import { CLICK_METRICS, MetricDef, RESULT_METRICS, VIDEO_METRICS, versus, VS_CLASS, VS_WORD } from "@/lib/creative-format";
import { formatDateShort } from "@/lib/format";

// Creative tab (2026-12-15, Jayden): the client's top 3 video ads and top 3
// static ads, last 90 days and all time. Not a copy of Campaigns: only the
// winners, with the numbers that say why they win. Click one for everything.

export function CreativePerformanceClient({ clientId }: { clientId: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["creative-performance", clientId], queryFn: () => getCreativeOverview(clientId) });
  if (isLoading) return <Skeleton className="h-96 w-full" />;
  if (error || !data) return <p className="text-sm text-muted-foreground">Couldn&apos;t load creative numbers. Try again in a minute.</p>;
  if (!data.last90 || !data.allTime) return <p className="text-sm text-muted-foreground">No Meta ad data for this client yet.</p>;

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Creative</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {data.rule} Each number is compared with this client&apos;s average for that kind of ad: green with a check is 10%+ better, red with ! is 10%+ worse.
        </p>
      </div>
      <KindSection clientId={clientId} kind="video" last90={data.last90} allTime={data.allTime} />
      <KindSection clientId={clientId} kind="static" last90={data.last90} allTime={data.allTime} />
    </div>
  );
}

function KindSection({ clientId, kind, last90, allTime }: { clientId: string; kind: CreativeKind; last90: CreativePeriod; allTime: CreativePeriod }) {
  const a = last90[kind];
  const b = allTime[kind];
  const same = a.ads.length > 0 && a.ads.map((x) => x.adId).join() === b.ads.map((x) => x.adId).join();
  return (
    <section className="space-y-4">
      <h2 className="text-lg font-semibold">{kind === "video" ? "Video ads" : "Static ads"}</h2>
      <div className="grid gap-6 xl:grid-cols-2">
        <Column clientId={clientId} kind={kind} title={`Last 90 days (${formatDateShort(last90.from)} to ${formatDateShort(last90.to)})`} list={a} avg={last90.average[kind]} />
        <Column clientId={clientId} kind={kind} title="All time" list={b} avg={allTime.average[kind]} note={same ? "Same top ads as the last 90 days." : null} />
      </div>
    </section>
  );
}

function Column({ clientId, kind, title, list, avg, note }: { clientId: string; kind: CreativeKind; title: string; list: CreativeTopList; avg: CreativeMetrics | null; note?: string | null }) {
  return (
    <div className="space-y-3">
      <h3 className="text-sm font-medium text-muted-foreground">{title}</h3>
      {(list.note || note) && <p className="text-sm text-muted-foreground">{[note, list.note].filter(Boolean).join(" ")}</p>}
      {list.ads.map((ad, i) => (
        <AdCard key={ad.adId} clientId={clientId} rank={i + 1} kind={kind} ad={ad} avg={avg} />
      ))}
    </div>
  );
}

function AdCard({ clientId, rank, kind, ad, avg }: { clientId: string; rank: number; kind: CreativeKind; ad: RankedCreative; avg: CreativeMetrics | null }) {
  const m = ad.metrics;
  const defs: MetricDef[] = kind === "video" ? [...RESULT_METRICS, ...VIDEO_METRICS.slice(0, 3), CLICK_METRICS[2]] : [...RESULT_METRICS, CLICK_METRICS[1], CLICK_METRICS[2], CLICK_METRICS[4], CLICK_METRICS[5]];
  return (
    <Link href={`/clients/${clientId}/creative-performance/${ad.adId}`} className="block rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
      <Card className="transition-colors hover:border-primary/60">
        <CardContent className="flex gap-4 p-4">
          <div className="w-24 shrink-0">
            {ad.thumbnailUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={ad.thumbnailUrl} alt={`${ad.adName ?? "Ad"} thumbnail`} className="aspect-[4/5] w-24 rounded-md border object-cover" />
            ) : (
              <div className="flex aspect-[4/5] w-24 items-center justify-center rounded-md border text-xs text-muted-foreground">No image</div>
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-3">
            <div>
              <p className="truncate font-medium">
                <span className="text-muted-foreground">#{rank}</span> {ad.adName ?? ad.adId}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {ad.campaignName ?? "No campaign name"}
                {ad.firstDate && ad.lastDate ? ` · ran ${formatDateShort(ad.firstDate)} to ${formatDateShort(ad.lastDate)}` : ""}
              </p>
            </div>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
              {defs.map((d) => (
                <Metric key={d.key} def={d} m={m} avg={avg} />
              ))}
            </dl>
            {kind === "video" && m.video && <RetentionChart compact points={m.video.retention} average={avg?.video?.retention ?? null} />}
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}

export function Metric({ def, m, avg }: { def: MetricDef; m: CreativeMetrics; avg: CreativeMetrics | null | undefined }) {
  const vs = versus(def, m, avg);
  return (
    <div title={`${def.help}${avg && def.get(avg) !== null ? `. Client average: ${def.show(def.get(avg))}` : ""}`}>
      <dt className="text-xs text-muted-foreground">{def.label}</dt>
      <dd className={`text-sm font-semibold tabular-nums ${vs ? VS_CLASS[vs] : ""}`}>
        {def.show(def.get(m))}
        {vs && (
          <span aria-label={VS_WORD[vs]} className="ml-1 text-xs">
            {vs === "good" ? "✓" : "!"}
          </span>
        )}
      </dd>
    </div>
  );
}
