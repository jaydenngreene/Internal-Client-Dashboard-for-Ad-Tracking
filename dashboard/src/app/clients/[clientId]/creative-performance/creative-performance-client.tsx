"use client";

import Link from "next/link";
import { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { getCreativeOverview, type CreativeKind, type CreativeMetrics, type CreativePeriod, type RankedCreative } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { InfoTooltip } from "@/components/ui/info-tooltip";
import { ClientKicker } from "@/components/client-kicker";
import { SegmentedToggle } from "@/components/segmented-toggle";
import { RetentionChart } from "@/components/creative-charts";
import { CLICK_METRICS, MetricDef, RESULT_METRICS, SCORE_INFO, scoreBreakdown, scoreWords, VIDEO_METRICS, versus, VS_CLASS, VS_WORD } from "@/lib/creative-format";
import { formatDateShort } from "@/lib/format";
import { cn } from "@/lib/utils";

// Creative tab (2026-12-15, Jayden): the client's best-made video, static and
// catalog ads (top 3 each, last 90 days or all time), ranked by a creative
// score (CTR, add-to-cart rate, hook and hold vs the client's average). Not a
// copy of Campaigns: only the winners and why. Click one for everything.
// Laid out like the other report pages (kicker, small title, controls right,
// one titled card per section).

type Period = "last90" | "allTime";

const KIND_TITLE: Record<CreativeKind, string> = { video: "Video ads", static: "Static ads", catalog: "Catalog ads" };
const KIND_INFO: Partial<Record<CreativeKind, string>> = {
  catalog: "Ads that pull products from the store catalog. Ranked on their own, since they mostly retarget people who already know the brand.",
};

export function CreativePerformanceClient({ clientId }: { clientId: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["creative-performance", clientId], queryFn: () => getCreativeOverview(clientId) });
  const [period, setPeriod] = useState<Period>("last90");

  const view: CreativePeriod | null = data ? data[period] : null;
  const range = view ? (period === "last90" ? `${formatDateShort(view.from)} to ${formatDateShort(view.to)}` : `Since ${formatDateShort(view.from)}`) : null;

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <ClientKicker clientId={clientId} />
          <h1 className="flex items-center gap-1.5 text-lg font-semibold">
            Creative
            {data && <InfoTooltip text={`${data.rule} ROAS, purchases and cost per purchase are shown but don't rank.`} />}
          </h1>
          <p className="mt-0.5 max-w-2xl text-xs text-muted-foreground">
            The best-made ads{range ? ` (${range})` : ""}. Under each number is this client&apos;s average: <span className={VS_CLASS.good}>✓</span> is 10%+ better,{" "}
            <span className={VS_CLASS.bad}>!</span> is 10%+ worse.
          </p>
        </div>
        <SegmentedToggle<Period>
          value={period}
          onChange={setPeriod}
          options={[
            { value: "last90", label: "Last 90 days" },
            { value: "allTime", label: "All time" },
          ]}
        />
      </div>

      {isLoading && <Skeleton className="h-96 w-full" />}
      {!isLoading && (error || !data) && <p className="text-sm text-status-critical">Couldn&apos;t load creative numbers. Try again in a minute.</p>}
      {data && !view && <p className="text-sm text-muted-foreground">No Meta ad data for this client yet.</p>}

      {data && view && (
        <>
          <KindCard key={`${period}-video`} clientId={clientId} kind="video" view={view} sameAsRecent={period === "allTime" && same(data.last90, data.allTime, "video")} />
          <KindCard key={`${period}-static`} clientId={clientId} kind="static" view={view} sameAsRecent={period === "allTime" && same(data.last90, data.allTime, "static")} />
          {view.catalog.ran > 0 && (
            <KindCard key={`${period}-catalog`} clientId={clientId} kind="catalog" view={view} sameAsRecent={period === "allTime" && same(data.last90, data.allTime, "catalog")} />
          )}
        </>
      )}
    </div>
  );
}

function same(a: CreativePeriod | null, b: CreativePeriod | null, kind: CreativeKind): boolean {
  if (!a || !b || !a[kind].ads.length) return false;
  return a[kind].ads.map((x) => x.adId).join() === b[kind].ads.map((x) => x.adId).join();
}

const PER_PAGE = 3;

function KindCard({ clientId, kind, view, sameAsRecent }: { clientId: string; kind: CreativeKind; view: CreativePeriod; sameAsRecent: boolean }) {
  const list = view[kind];
  // Up to 5 come back; 3 show at a time, with an arrow to #4 and #5.
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(list.ads.length / PER_PAGE));
  const current = Math.min(page, pages - 1);
  const first = current * PER_PAGE;
  const shown = list.ads.slice(first, first + PER_PAGE);
  const note = [sameAsRecent ? "Same top ads as the last 90 days." : null, list.note].filter(Boolean).join(" ");
  return (
    <Card className="relative px-4">
      <CardHeader className="px-0">
        <CardTitle className="flex items-center gap-1.5">
          {KIND_TITLE[kind]}
          {KIND_INFO[kind] && <InfoTooltip text={KIND_INFO[kind]!} />}
          <span className="ml-1 text-xs font-normal text-muted-foreground">
            {list.qualified} of {list.ran} qualified
          </span>
        </CardTitle>
        {note && <p className="mt-0.5 max-w-2xl text-xs text-muted-foreground">{note}</p>}
        {pages > 1 && (
          <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground sm:absolute sm:right-4 sm:top-4 sm:mt-0">
            <span className="tabular-nums">
              {first + 1} to {first + shown.length} of {list.ads.length}
            </span>
            <PageButton label="Previous ads" disabled={current === 0} onClick={() => setPage(current - 1)}>
              <ChevronLeft className="size-4" />
            </PageButton>
            <PageButton label="Next ads" disabled={current === pages - 1} onClick={() => setPage(current + 1)}>
              <ChevronRight className="size-4" />
            </PageButton>
          </div>
        )}
      </CardHeader>
      {list.ads.length > 0 && (
        <CardContent className="grid grid-cols-1 gap-4 px-0 lg:grid-cols-3">
          {shown.map((ad, i) => (
            <AdTile key={ad.adId} clientId={clientId} rank={first + i + 1} kind={kind} ad={ad} avg={view.average[kind]} />
          ))}
        </CardContent>
      )}
    </Card>
  );
}

function PageButton({ label, disabled, onClick, children }: { label: string; disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex size-7 items-center justify-center rounded-md border border-border bg-background text-foreground transition-colors hover:border-primary/60 disabled:pointer-events-none disabled:opacity-40"
    >
      {children}
    </button>
  );
}

function AdTile({ clientId, rank, kind, ad, avg }: { clientId: string; rank: number; kind: CreativeKind; ad: RankedCreative; avg: CreativeMetrics | null }) {
  const m = ad.metrics;
  const defs: MetricDef[] =
    kind === "video"
      ? [...RESULT_METRICS, ...VIDEO_METRICS.slice(0, 2), CLICK_METRICS[2], CLICK_METRICS[5]]
      : [...RESULT_METRICS, CLICK_METRICS[1], CLICK_METRICS[2], CLICK_METRICS[4], CLICK_METRICS[5]];
  return (
    <Link
      href={`/clients/${clientId}/creative-performance/${ad.adId}`}
      className="group flex flex-col gap-3 rounded-lg border border-border bg-background p-3 transition-colors hover:border-primary/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
    >
      <div className="flex gap-3">
        {ad.thumbnailUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={ad.thumbnailUrl} alt={`${ad.adName ?? "Ad"} thumbnail`} className="aspect-[4/5] w-16 shrink-0 rounded-md border object-cover" />
        ) : (
          <div className="flex aspect-[4/5] w-16 shrink-0 items-center justify-center rounded-md border text-[10px] text-muted-foreground">No image</div>
        )}
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium group-hover:text-primary">
            <span className="text-muted-foreground">#{rank}</span> {ad.adName ?? ad.adId}
          </p>
          <p className="truncate text-xs text-muted-foreground">{ad.campaignName ?? "No campaign name"}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
            <span className="inline-flex items-center gap-1 rounded-md bg-secondary px-1.5 py-0.5 font-medium tabular-nums" title={scoreBreakdown(ad.scoreParts)}>
              Score {ad.score === null ? "-" : ad.score.toFixed(2)}
              {/* Inside the tile's link: a click on the "i" opens the tip, not the ad page. */}
              <span
                className="inline-flex"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
              >
                <InfoTooltip text={SCORE_INFO} />
              </span>
            </span>
            <span className="text-muted-foreground">{scoreWords(ad.score)}</span>
            {ad.warm && (
              <span className="rounded-md border px-1.5 py-0.5 text-muted-foreground" title="Retargeting: CTR and add-to-cart rate run higher than cold ads">
                Retargeting
              </span>
            )}
          </div>
        </div>
      </div>
      <dl className="grid grid-cols-3 gap-x-3 gap-y-2.5 border-t pt-3">
        {defs.map((d) => (
          <Metric key={d.key} def={d} m={m} avg={avg} showAvg />
        ))}
      </dl>
      {kind === "video" && m.video && (
        <div className="border-t pt-2">
          <p className="mb-1 text-[11px] font-medium text-muted-foreground">Still watching</p>
          <RetentionChart compact points={m.video.retention} average={avg?.video?.retention ?? null} />
        </div>
      )}
      {ad.firstDate && ad.lastDate && (
        <p className="text-[11px] text-muted-foreground">
          Ran {formatDateShort(ad.firstDate)} to {formatDateShort(ad.lastDate)}
        </p>
      )}
    </Link>
  );
}

export function Metric({ def, m, avg, showAvg = false }: { def: MetricDef; m: CreativeMetrics; avg: CreativeMetrics | null | undefined; showAvg?: boolean }) {
  const vs = versus(def, m, avg);
  return (
    <div title={def.help} className="min-w-0">
      <dt className="flex items-center gap-1 text-[11px] text-muted-foreground">
        <span className="truncate">{def.label}</span>
        {def.info && (
          // Tiles are links: a click on the "i" opens the tip, not the ad page.
          <span
            className="inline-flex"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            <InfoTooltip text={def.info} />
          </span>
        )}
      </dt>
      <dd className={cn("text-sm font-semibold tabular-nums", vs && VS_CLASS[vs])}>
        {def.show(def.get(m))}
        {vs && (
          <span aria-label={VS_WORD[vs]} className="ml-1 text-xs">
            {vs === "good" ? "✓" : "!"}
          </span>
        )}
      </dd>
      {showAvg && <p className="text-[11px] text-muted-foreground">avg {avg && def.get(avg) !== null ? def.show(def.get(avg)) : "-"}</p>}
    </div>
  );
}
