"use client";

import Link from "next/link";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getCreativeAdDetail, type CreativeForecast, type CreativeMetrics, type CreativeScore } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { SegmentedToggle } from "@/components/segmented-toggle";
import { RetentionChart, TREND_LABEL, TrendMetric, WeeklyTrendChart } from "@/components/creative-charts";
import { InfoTooltip } from "@/components/ui/info-tooltip";
import { CLICK_METRICS, MetricDef, RESULT_METRICS, SCORE_INFO, SCORE_LABEL, scoreWords, VIDEO_METRICS } from "@/lib/creative-format";
import { formatDateShort } from "@/lib/format";
import { ClientKicker } from "@/components/client-kicker";
import { Metric } from "../creative-performance-client";

// One ad from the Creative tab (2026-12-15): every number for the last 90 days
// or all time against the client's average, the retention curve, the weekly
// trend, and the ad's copy, so the hook, the body and the words can be judged.

type Period = "last90" | "allTime";

export function CreativeAdClient({ clientId, adId }: { clientId: string; adId: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["creative-ad", clientId, adId], queryFn: () => getCreativeAdDetail(clientId, adId) });
  const [period, setPeriod] = useState<Period>("last90");
  const [trend, setTrend] = useState<TrendMetric | null>(null);
  if (isLoading) return <div className="p-4 md:p-6"><Skeleton className="h-96 w-full" /></div>;
  if (error || !data) return <p className="p-4 text-sm text-muted-foreground md:p-6">No data for this ad.</p>;

  const isVideo = data.kind === "video";
  const shown: Period = period === "last90" && data.last90 ? "last90" : "allTime";
  const m: CreativeMetrics = shown === "last90" ? data.last90! : data.allTime;
  const avg = data.average[shown];
  const score = data.score[shown];
  const fc = data.forecast[shown];
  const trendMetric: TrendMetric = trend ?? (isVideo ? "hookRate" : "ctr");
  const trendOptions: TrendMetric[] = isVideo ? ["hookRate", "holdRate", "ctr", "roas", "spend"] : ["ctr", "roas", "spend"];

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <div>
        <ClientKicker clientId={clientId} />
        <Link href={`/clients/${clientId}/creative-performance`} className="text-xs text-muted-foreground hover:text-foreground">
          ← Creative
        </Link>
        <h1 className="mt-0.5 text-lg font-semibold">{data.adName ?? data.adId}</h1>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {KIND_WORD[data.kind]}
          {data.warm ? " · Retargeting" : ""} · {data.campaignName ?? "No campaign name"}
          {data.adsetName ? ` · ${data.adsetName}` : ""}
          {data.firstDate && data.lastDate ? ` · ran ${formatDateShort(data.firstDate)} to ${formatDateShort(data.lastDate)}` : ""}
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,320px)_1fr]">
        <Card className="px-4">
          <CardContent className="space-y-4 px-0">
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

          <ScoreCard score={score} qualifies={data.qualifies[shown]} rule={data.qualifyRule} />
          <Section title="Results" defs={RESULT_METRICS} m={m} avg={avg} />
          {isVideo && <Section title="Video" defs={VIDEO_METRICS} m={m} avg={avg} />}
          <Section title="Clicks and costs" defs={CLICK_METRICS} m={m} avg={avg} />
          <ForecastCard fc={fc} />

          {isVideo && m.video && (
            <Card className="px-4">
              <CardHeader className="px-0">
                <CardTitle>Retention: % of plays still watching</CardTitle>
              </CardHeader>
              <CardContent className="px-0">
                <RetentionChart points={m.video.retention} average={avg?.video?.retention ?? null} />
                <p className="mt-2 text-xs text-muted-foreground">
                  A steep drop between Start and 25% is the hook; between 25% and 75% is the body. Meta doesn&apos;t report the second people clicked, only the totals.
                </p>
              </CardContent>
            </Card>
          )}

          <Card className="px-4">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 px-0">
              <CardTitle>Week by week (all time)</CardTitle>
              <SegmentedToggle<TrendMetric> value={trendMetric} onChange={setTrend} options={trendOptions.map((t) => ({ value: t, label: TREND_LABEL[t] }))} />
            </CardHeader>
            <CardContent className="px-0">
              <WeeklyTrendChart weeks={data.weeks} metric={trendMetric} />
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

const fmtX = (v: number | null) => (v === null ? "-" : `${v.toFixed(2)}x`);
const KIND_WORD = { video: "Video", static: "Static", catalog: "Catalog" } as const;
const money = (v: number | null) => (v === null ? "-" : `$${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`);
const pct = (v: number, d: number) => `${(v * 100).toFixed(d)}%`;

function ScoreCard({ score, qualifies, rule }: { score: CreativeScore | null; qualifies: boolean; rule: string }) {
  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle className="flex flex-wrap items-center gap-1.5">
          Creative score {score?.score == null ? "-" : score.score.toFixed(2)}
          <InfoTooltip text={SCORE_INFO} />
          <span className="text-sm font-normal text-muted-foreground">{scoreWords(score?.score ?? null)}</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 px-0">
        {score && score.parts.length > 0 ? (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
            {score.parts.map((p) => (
              <div key={p.key}>
                <dt className="text-xs text-muted-foreground">
                  {SCORE_LABEL[p.key]} (counts {Math.round(p.weight * 100)}%)
                </dt>
                <dd className="text-sm font-semibold tabular-nums">{p.vsAverage.toFixed(2)}x the average</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="text-sm text-muted-foreground">Not enough data to compare with the client&apos;s average yet.</p>
        )}
        <p className="text-xs text-muted-foreground">
          {qualifies ? "This ad qualifies for the top 3 in this period." : `This ad doesn't qualify for the top 3 in this period (needs ${rule}).`}
        </p>
      </CardContent>
    </Card>
  );
}

function ForecastCard({ fc }: { fc: CreativeForecast | null }) {
  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>What if</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 px-0">
        {!fc ? (
          <p className="text-sm text-muted-foreground">Needs clicks, add to carts and purchases in this period to forecast.</p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              Same spend ({money(fc.spend)}) and CPM. Keeps this ad&apos;s cart-to-purchase rate ({pct(fc.cartToPurchase, 0)}) and average order (
              {money(fc.aov)}). A better hook or hold shows up here as a higher CTR. A guide, not a promise.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">If</th>
                    <th className="py-2 pr-4 text-right font-medium">Purchases</th>
                    <th className="py-2 pr-4 text-right font-medium">Revenue</th>
                    <th className="py-2 pr-4 text-right font-medium">Cost per purchase</th>
                    <th className="py-2 text-right font-medium">ROAS</th>
                  </tr>
                </thead>
                <tbody className="tabular-nums">
                  <tr className="border-b">
                    <td className="py-2 pr-4">
                      Today (CTR {pct(fc.now.ctr, 2)}, add-to-cart rate {pct(fc.now.atcRate, 1)})
                    </td>
                    <td className="py-2 pr-4 text-right">{Math.round(fc.now.purchases)}</td>
                    <td className="py-2 pr-4 text-right">{money(fc.now.revenue)}</td>
                    <td className="py-2 pr-4 text-right">{money(fc.now.cpa)}</td>
                    <td className="py-2 text-right">{fmtX(fc.now.roas)}</td>
                  </tr>
                  {fc.rows.map((r) => (
                    <tr key={r.label} className="border-b last:border-0">
                      <td className="py-2 pr-4">{r.label}</td>
                      <td className="py-2 pr-4 text-right">
                        {Math.round(r.purchases)} <span className="text-xs text-muted-foreground">(+{Math.round(r.extraPurchases)})</span>
                      </td>
                      <td className="py-2 pr-4 text-right">
                        {money(r.revenue)} <span className="text-xs text-muted-foreground">(+{money(r.extraRevenue)})</span>
                      </td>
                      <td className="py-2 pr-4 text-right">{money(r.cpa)}</td>
                      <td className="py-2 text-right">{fmtX(r.roas)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {fc.rows.length === 0 && (
              <p className="text-sm text-muted-foreground">This ad is already at or above the client average and the best ad on both rates.</p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}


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
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent className="px-0">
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
