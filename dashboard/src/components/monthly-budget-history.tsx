"use client";

import { useQuery } from "@tanstack/react-query";
import { History } from "lucide-react";
import { SettingsCard } from "@/components/settings-ui";
import { Skeleton } from "@/components/ui/skeleton";
import { getToken } from "@/lib/auth";

// Monthly ad budget history (2026-12-14, SOP 7b): every change to the monthly
// ad budget, from Settings or from a "Raise the monthly budget and do it"
// click in Slack, with who and why, plus today's headroom and pacing.
// Read-only; the budget itself is set in General > Monthly ad budget.

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

interface Change {
  id: string;
  before: number | null;
  after: number | null;
  changedBy: string | null;
  via: string | null;
  reason: string | null;
  createdAt: string;
}

interface HistoryResponse {
  history: Change[];
  pacing: string | null;
  headroom: { known: boolean; headroomDaily: number | null; message: string | null };
}

async function fetchHistory(clientId: string): Promise<HistoryResponse> {
  const token = getToken();
  const res = await fetch(`${API_URL}/clients/${clientId}/monthly-budget-history`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`Monthly budget history failed (${res.status})`);
  return res.json();
}

const money = (n: number | null) =>
  n === null ? "not set" : `$${n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

// Times a person reads are New York time.
const when = (iso: string) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso)) + " ET";

const VIA: Record<string, string> = { settings: "Settings", slack: "Slack", dashboard: "Dashboard" };

export function MonthlyBudgetHistory({ clientId }: { clientId: string }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["monthly-budget-history", clientId],
    queryFn: () => fetchHistory(clientId),
    retry: false,
  });

  // Until the API route is live (it is registered in api/src/index.ts after
  // the data-time branch merges) the card stays hidden instead of erroring.
  if (isError) return null;

  return (
    <div className="mx-auto w-full max-w-6xl px-4 pb-6 md:px-6">
      <SettingsCard
        title="Monthly ad budget history"
        icon={History}
        description={data?.pacing ?? data?.headroom?.message ?? undefined}
      >
        <div className="flex flex-col gap-2">
          {isLoading && <Skeleton className="h-20 w-full" />}
          {data && data.history.length === 0 && (
            <p className="text-xs text-muted-foreground">No changes recorded yet.</p>
          )}
          {data && data.history.length > 0 && (
            <ul className="flex flex-col divide-y divide-border text-sm">
              {data.history.map((c) => (
                <li key={c.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                  <span>
                    {money(c.before)} to <span className="font-medium">{money(c.after)}</span>
                    {c.reason ? <span className="text-muted-foreground">: {c.reason}</span> : null}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {c.changedBy ?? "Someone"} in {VIA[c.via ?? "settings"] ?? c.via}, {when(c.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SettingsCard>
    </div>
  );
}
