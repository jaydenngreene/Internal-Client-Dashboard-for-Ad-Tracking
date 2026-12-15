"use client";

import { useQuery } from "@tanstack/react-query";
import { getPublicShareOverview } from "@/lib/api";
import { formatCurrency, formatDateShort, formatNumber } from "@/lib/format";
import { TrendChart } from "@/components/trend-chart";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

// The client-facing white-label report (Step 40) — deliberately its own small,
// self-contained page: no sidebar, no login, no access to anything else in this
// app. Reached only via a per-client link generated in Settings.
// 2026-12-14: Sales, Ad spend, Return on ad spend and Orders only (no profit or ROI).
export function ShareReportClient({ token }: { token: string }) {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["public-share", token],
    queryFn: () => getPublicShareOverview(token),
    retry: false,
  });

  return (
    <div className="mx-auto flex min-h-dvh max-w-4xl flex-col gap-5 px-3 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-4 sm:gap-6 sm:p-6">
      <div className="flex items-center gap-2 pt-4">
        {data?.brandLogoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- agency-hosted URL, not a local asset Next can optimize
          <img src={data.brandLogoUrl} alt={data.clientName} className="h-6 max-w-40 object-contain" />
        ) : (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element -- static local asset, but Next/Image's fixed-size requirement doesn't fit this inline-with-text layout */}
            <img src="/kado-logo.png" alt="" className="size-5 rounded object-cover" />
            <span className="text-sm font-medium text-muted-foreground">Kado</span>
          </>
        )}
      </div>

      {isLoading && (
        <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-3">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-24 w-full" />
          ))}
        </div>
      )}

      {isError && (
        <Card className="px-4 py-8">
          <CardContent className="px-0 text-center text-sm text-muted-foreground">
            {(error as Error).message === "Invalid or revoked link"
              ? "This link is invalid or has been revoked. Ask your agency for a current one."
              : "Couldn't load this report right now."}
          </CardContent>
        </Card>
      )}

      {data && (
        <>
          <div style={data.brandAccentColor ? { borderLeft: `3px solid ${data.brandAccentColor}`, paddingLeft: "0.75rem" } : undefined}>
            <h1 className="text-xl font-semibold" style={data.brandAccentColor ? { color: data.brandAccentColor } : undefined}>
              {data.clientName}
            </h1>
            <p className="text-sm text-muted-foreground">
              {formatDateShort(data.from)} - {formatDateShort(data.to)}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
            <Card className="px-4">
              <CardContent className="px-0">
                <p className="text-xs font-medium text-muted-foreground">Sales</p>
                <p className="mt-1 text-xl font-semibold tabular-nums sm:text-2xl">{formatCurrency(data.revenue)}</p>
              </CardContent>
            </Card>
            <Card className="px-4">
              <CardContent className="px-0">
                <p className="text-xs font-medium text-muted-foreground">Ad spend</p>
                <p className="mt-1 text-xl font-semibold tabular-nums sm:text-2xl">{formatCurrency(data.cost)}</p>
              </CardContent>
            </Card>
            <Card className="px-4">
              <CardContent className="px-0">
                <p className="text-xs font-medium text-muted-foreground">Return on ad spend</p>
                <p className="mt-1 text-xl font-semibold tabular-nums sm:text-2xl">{data.roas === null ? "n/a" : `$${data.roas.toFixed(2)}`}</p>
                <p className="text-xs text-muted-foreground">in sales for every $1 spent</p>
              </CardContent>
            </Card>
            <Card className="px-4">
              <CardContent className="px-0">
                <p className="text-xs font-medium text-muted-foreground">Orders</p>
                <p className="mt-1 text-xl font-semibold tabular-nums sm:text-2xl">{formatNumber(data.orders)}</p>
              </CardContent>
            </Card>
          </div>

          <Card className="px-4">
            <CardHeader className="px-0">
              <CardTitle>Ad spend vs sales</CardTitle>
            </CardHeader>
            <CardContent className="px-0">
              <TrendChart series={data.series.map((p) => ({ ...p, profit: 0 }))} hideProfit revenueLabel="Sales" />
            </CardContent>
          </Card>

          <p className="pb-6 text-center text-xs text-muted-foreground">Powered by Kado</p>
        </>
      )}
    </div>
  );
}
