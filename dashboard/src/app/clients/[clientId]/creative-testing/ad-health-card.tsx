"use client";

import { useQuery } from "@tanstack/react-query";
import { ShieldAlert } from "lucide-react";
import { getAdHealth, AdHealth } from "@/lib/api";
import { useCanEdit } from "@/lib/use-can-edit";
import { SettingsCard } from "@/components/settings-ui";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

// Ad account health (2026-12-23): the Meta ad account's status, the 30-day
// rejection rate and every ad Meta has rejected right now. All of it comes
// from the 6:10 AM ET check (api lib/creativeTesting/rejectionMonitor.ts);
// opening the page never calls Meta. Media buyers and up.

const pct = (r: number) => `${(Math.round(r * 1000) / 10).toFixed(1).replace(/\.0$/, "")}%`;

function RateBadge({ level }: { level: AdHealth["level"] }) {
  if (level === "urgent") return <Badge variant="destructive">Urgent</Badge>;
  if (level === "warning") return <Badge className="bg-status-warning/15 text-foreground">Warning</Badge>;
  if (level === "ok") return <Badge variant="secondary">OK</Badge>;
  if (level === "too_few") return <Badge variant="outline">Too few ads to judge</Badge>;
  return null;
}

const when = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });

export function AdHealthCard({ clientId }: { clientId: string }) {
  const canEdit = useCanEdit(clientId);
  const { data, isLoading, error } = useQuery({
    queryKey: ["ad-health", clientId],
    queryFn: () => getAdHealth(clientId),
    enabled: canEdit === true,
  });
  if (canEdit !== true) return null;
  const down = data?.accountStatus != null && data.accountStatus !== 1;
  return (
    <SettingsCard
      title="Ad account health"
      icon={ShieldAlert}
      tone={down || data?.level === "urgent" ? "danger" : undefined}
      description="Rejected ads and the Meta ad account's status, checked every morning at 6:10 AM ET. Problems post in the team channel. Meta doesn't publish an exact rejection limit: the levels here are GCG's own."
    >
      {isLoading ? (
        <Skeleton className="h-32 w-full" />
      ) : error ? (
        <p className="text-sm text-destructive">{(error as Error).message}</p>
      ) : !data || !data.checkedOn ? (
        <p className="text-sm text-muted-foreground">Not checked yet. The first check runs tomorrow at 6:10 AM ET.</p>
      ) : (
        <div className="flex flex-col gap-4 text-sm">
          {data.error && (
            <p className="text-xs text-destructive">
              The last check ({data.checkedOn}) couldn&apos;t read Meta: {data.error}
            </p>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">Account status</span>
              <span className={cn("font-medium", down && "text-status-critical")}>{data.accountLabel}</span>
              {down && data.accountFix && <span className="text-xs text-muted-foreground">{data.accountFix}</span>}
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">Rejection rate, last 30 days</span>
              <span className="flex items-center gap-2 font-medium">
                {data.rate === null ? "No ads made" : pct(data.rate)}
                <RateBadge level={data.level} />
              </span>
              <span className="text-xs text-muted-foreground">
                {data.rejected30d ?? 0} rejected of {data.adsMade30d ?? 0} ads made. Warning at {pct(data.levels.warn)}, urgent at{" "}
                {pct(data.levels.urgent)}, once {data.levels.minAds}+ ads are made in 30 days.
              </span>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <span className="text-xs text-muted-foreground">Rejected right now ({data.ads.length})</span>
            {data.ads.length === 0 ? (
              <p className="text-muted-foreground">No rejected ads.</p>
            ) : (
              <ul className="flex flex-col gap-3">
                {data.ads.map((a) => (
                  <li key={a.meta_ad_id} className="flex flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{a.ad_name ?? a.meta_ad_id}</span>
                      <Badge variant={a.status === "DISAPPROVED" ? "destructive" : "outline"}>
                        {a.status === "DISAPPROVED" ? "Rejected" : "Has an issue"}
                      </Badge>
                      <span className="text-xs text-muted-foreground">since {when(a.first_seen)}</span>
                    </div>
                    {(a.campaign_name || a.adset_name) && (
                      <span className="text-xs text-muted-foreground">
                        {[a.campaign_name, a.adset_name].filter(Boolean).join(" · ")}
                      </span>
                    )}
                    <span className="text-xs">
                      {a.reasons.length ? a.reasons.join("; ") : "Meta didn't give a reason. Open the ad in Ads Manager to see it."}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {data.ads.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Fix: edit the ad to fix what Meta flagged and request a review in Ads Manager, or turn it off and replace it. Don&apos;t keep
                re-submitting the same ad.
              </p>
            )}
          </div>
        </div>
      )}
    </SettingsCard>
  );
}
