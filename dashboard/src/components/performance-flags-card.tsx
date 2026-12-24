"use client";

import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { InfoTooltip } from "@/components/ui/info-tooltip";
import { getPerformanceFlags } from "@/lib/api";

function dayLabel(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

// Performance spike flags (api lib/spikeFlags.ts), stored each morning at
// 7:45 AM ET. Read only. Hidden when nothing flagged in the last 2 days.
export function PerformanceFlagsCard({ clientId }: { clientId: string }) {
  const { data } = useQuery({
    queryKey: ["performance-flags", clientId],
    queryFn: () => getPerformanceFlags(clientId),
  });
  if (!data || !data.asOf || data.flags.length === 0) return null;

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle className="flex items-center gap-2 text-sm">
          Performance flags ({dayLabel(data.asOf)})
          <Badge variant="destructive" className="text-[10px]">
            {data.flags.length} {data.flags.length === 1 ? "flag" : "flags"}
          </Badge>
          <InfoTooltip text="CPA, ROAS or CPM far outside this client's normal range: the previous 14 days on Meta, test campaigns left out. Checked every morning at 7:45 AM ET." />
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 px-0 text-sm">
        {data.flags.map((f) => (
          <div key={`${f.metric}-${f.kind}`}>
            <p className="font-medium">
              {f.headline}
              {f.trackingSuspect && (
                <Badge variant="outline" className="ml-2 text-[10px]">
                  May be tracking
                </Badge>
              )}
            </p>
            <p className="text-muted-foreground">{f.line}</p>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
