"use client";

import { useMutation } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { ClientKicker } from "@/components/client-kicker";
import { DateRangeSelect } from "@/components/date-range-select";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useDateRangeState } from "@/lib/date-range";
import { downloadClientExport } from "@/lib/api";
import { paceModeFor } from "@/components/revenue-trend-card";

const FILES: { name: string; what: string }[] = [
  { name: "README.md", what: "Headline numbers, trend and pace vs earlier periods, margins, target, and what every file and column means" },
  { name: "daily.csv", what: "Spend, store revenue/orders, refunds, traced sales, blended ROAS, leads and sessions per day" },
  { name: "periods.csv", what: "This range next to the periods before it: revenue, profit, orders, new customers, spend, blended ROAS, and on-pace projections (plus the revenue goal, if set)" },
  { name: "campaigns.csv / adsets.csv / ads.csv", what: "Range totals per campaign, ad set and ad, traced and blended, with creative copy on ads" },
  { name: "ad_daily.csv", what: "Daily spend, impressions, clicks, frequency and video views per ad" },
  { name: "orders.csv", what: "Every order: product, refund, first-time customer or not, and the ad that drove it" },
  { name: "products.csv", what: "Orders and revenue per product" },
  { name: "traffic.csv", what: "Sessions and visitors per day by source and campaign" },
  { name: "recommendations.csv", what: "Kado's pause, budget and fatigue recommendations and how confirmed ones turned out" },
  { name: "meta_breakdowns / email_sms / other_costs", what: "Included when this client has that data" },
];

// Data Export (2026-12-04): replaces Gojo. Download everything for a range,
// then load it into this client's Claude project and ask questions there.
export function ExportClient({ clientId }: { clientId: string }) {
  const { preset, setPreset, customRange, setCustomRange, range } = useDateRangeState("30d");
  const download = useMutation({ mutationFn: () => downloadClientExport(clientId, range, paceModeFor(preset)) });

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <div>
        <ClientKicker clientId={clientId} />
        <h1 className="text-lg font-semibold">Data Export</h1>
        <p className="mt-0.5 max-w-2xl text-xs text-muted-foreground">
          Download every number Kado has for this client in a date range as a zip of spreadsheets, then upload the
          files to this client&apos;s Claude project and ask questions there.
        </p>
      </div>

      <Card className="px-4">
        <CardHeader className="px-0">
          <CardTitle>Date range</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 px-0">
          <div className="flex flex-wrap items-center gap-3">
            <DateRangeSelect
              value={preset}
              onChange={setPreset}
              customRange={customRange}
              onCustomRangeChange={setCustomRange}
            />
            <span className="text-xs text-muted-foreground">
              {range.from} to {range.to}
            </span>
          </div>
          <div className="flex items-center gap-3">
            <Button onClick={() => download.mutate()} disabled={download.isPending}>
              <Download className="mr-1.5 size-4" />
              {download.isPending ? "Building export…" : "Download export"}
            </Button>
            {download.isSuccess && <span className="text-xs text-status-good">Downloaded {download.data}</span>}
          </div>
          {download.isError && (
            <p className="text-xs text-status-critical">{(download.error as Error).message}</p>
          )}
          <p className="text-xs text-muted-foreground">
            No customer emails or phone numbers are included. Repeat customers share an anonymous customer ID.
            Unzip before uploading, and upload README.md along with the CSVs so Claude knows what each column means.
          </p>
        </CardContent>
      </Card>

      <Card className="px-4">
        <CardHeader className="px-0">
          <CardTitle>What&apos;s in the zip</CardTitle>
        </CardHeader>
        <CardContent className="px-0">
          <ul className="flex flex-col gap-2 text-sm">
            {FILES.map((f) => (
              <li key={f.name} className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
                <code className="shrink-0 text-xs font-medium sm:w-72">{f.name}</code>
                <span className="text-xs text-muted-foreground">{f.what}</span>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
