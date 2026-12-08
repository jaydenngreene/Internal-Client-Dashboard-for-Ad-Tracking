"use client";

import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, AlertTriangle, CircleDashed } from "lucide-react";
import { getWebhookReceipts } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

const SHOPIFY_TOPICS: { topic: string; label: string }[] = [
  { topic: "orders", label: "Order creation" },
  { topic: "refunds", label: "Refund create" },
  { topic: "checkouts", label: "Checkout creation" },
];

function ago(iso: string): string {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs} hr ago`;
  return `${Math.round(hrs / 24)} days ago`;
}

// 2026-12-08: shows whether each Shopify webhook is actually reaching Kado.
// Receipts are only recorded from 2026-12-08 on.
export function WebhookStatusSection({ clientId }: { clientId: string }) {
  const { data } = useQuery({ queryKey: ["webhook-receipts", clientId], queryFn: () => getWebhookReceipts(clientId) });
  if (!data) return null;
  const byTopic = new Map(data.receipts.filter((r) => r.source === "shopify").map((r) => [r.topic, r]));

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>Shopify connection status</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 px-0 text-sm">
        {SHOPIFY_TOPICS.map(({ topic, label }) => {
          const r = byTopic.get(topic);
          const ok = r && r.last_status < 400;
          return (
            <div key={topic} className="flex items-center gap-2">
              {!r ? (
                <CircleDashed className="size-4 text-muted-foreground" aria-hidden />
              ) : ok ? (
                <CheckCircle2 className="size-4 text-status-good" aria-hidden />
              ) : (
                <AlertTriangle className="size-4 text-status-critical" aria-hidden />
              )}
              <span className="w-40 font-medium">{label}</span>
              <span className="text-muted-foreground">
                {!r
                  ? "Nothing received yet"
                  : ok
                    ? `Last received ${ago(r.last_received_at)} (${r.received_count} total)`
                    : `Rejected ${ago(r.last_received_at)} (status ${r.last_status}). ${r.last_status === 401 ? "The signing secret doesn't match; check the secret saved above." : ""}`}
              </span>
            </div>
          );
        })}
        <div className="flex items-center gap-2">
          {data.shopify_analytics.days > 0 ? (
            <CheckCircle2 className="size-4 text-status-good" aria-hidden />
          ) : (
            <CircleDashed className="size-4 text-muted-foreground" aria-hidden />
          )}
          <span className="w-40 font-medium">Sessions &amp; conversion</span>
          <span className="text-muted-foreground">
            {data.shopify_analytics.last_sync
              ? `Synced ${ago(data.shopify_analytics.last_sync)} (${data.shopify_analytics.days} days of data)`
              : "Not connected. Add the Shopify app Client ID and secret in the Shopify row above."}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {data.shopify_journey?.status === "ok" ? (
            <CheckCircle2 className="size-4 text-status-good" aria-hidden />
          ) : data.shopify_journey?.status === "no_permission" || data.shopify_journey?.status === "error" ? (
            <AlertTriangle className="size-4 text-status-warning" aria-hidden />
          ) : (
            <CircleDashed className="size-4 text-muted-foreground" aria-hidden />
          )}
          <span className="w-40 font-medium">Order visit history</span>
          <span className="text-muted-foreground">
            {!data.shopify_journey
              ? "Not checked yet (runs hourly once the Shopify app is connected)."
              : data.shopify_journey.status === "ok"
                ? `Working. ${data.shopify_journey.credited} orders credited to a tracked source (ad, email or referral link) from Shopify's visit history.`
                : data.shopify_journey.status === "no_permission"
                  ? "Needs the read_orders permission: add it to the Kado app, release the version, and approve the update on this store."
                  : data.shopify_journey.status === "error"
                    ? "Last check failed; it retries every hour."
                    : "Connect the Shopify app above."}
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          Tracking started Dec 8, 2026. Use Shopify&apos;s &quot;Send test notification&quot; on a webhook to check it right away.
        </p>
      </CardContent>
    </Card>
  );
}
