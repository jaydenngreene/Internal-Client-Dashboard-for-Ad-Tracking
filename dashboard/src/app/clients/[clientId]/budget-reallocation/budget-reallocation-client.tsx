"use client";

import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  getBudgetReallocations,
  confirmBudgetReallocation,
  dismissBudgetReallocation,
  decideBudgetPairSide,
  BudgetReallocationSuggestion,
  BudgetReallocationStatus,
} from "@/lib/api";
import { formatCurrency } from "@/lib/format";
import { useCanEdit } from "@/lib/use-can-edit";
import { SegmentedToggle } from "@/components/segmented-toggle";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { RecommendationOutcome, ConfidenceBadge } from "@/components/recommendation-outcome";

const STATUS_OPTIONS: { value: BudgetReallocationStatus; label: string }[] = [
  { value: "pending", label: "Pending Review" },
  { value: "confirmed", label: "Confirmed" },
  { value: "dismissed", label: "Dismissed" },
  { value: "failed", label: "Failed" },
  { value: "expired", label: "Expired" },
];

const STEPS = [10, 15, 20] as const;

/** One ad set of a pair: -/+10/15/20% (asks "Are you sure?" inline) or keep as is. */
function PairSide({ item, side, clientId }: { item: BudgetReallocationSuggestion; side: "from" | "to"; clientId: string }) {
  const queryClient = useQueryClient();
  const canEdit = useCanEdit(clientId);
  const [asking, setAsking] = useState<10 | 15 | 20 | null>(null);
  const decide = useMutation({
    mutationFn: (pct: 10 | 15 | 20 | null) => decideBudgetPairSide(item.id, side, pct),
    onSettled: () => {
      setAsking(null);
      queryClient.invalidateQueries({ queryKey: ["budget-reallocations", clientId] });
    },
  });
  const up = side === "to";
  const name = (up ? item.to_campaign_name ?? item.to_campaign_id : item.from_campaign_name ?? item.from_campaign_id) ?? "";
  const daily = (up ? item.to_daily_budget : item.from_daily_budget) ?? null;
  const roas = up ? item.to_roas : item.from_roas;
  const spend = up ? item.to_spend : item.from_spend;
  const suggested = up ? item.step_percent : item.from_step_percent;
  const decision = up ? item.to_decision : item.from_decision;
  const amt = (pct: number) => (daily !== null ? Math.round(daily * pct) / 100 : null);
  const sign = up ? "+" : "−";

  return (
    <div className="flex flex-col gap-2 rounded-md border px-3 py-2">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <p>
          <span className={up ? "font-medium text-status-good" : "font-medium text-status-critical"}>{up ? "Raise" : "Cut"}</span> {name}
        </p>
        {suggested != null && <span className="shrink-0 text-xs text-muted-foreground">Kado suggests {sign}{Math.round(suggested * 100)}%</span>}
      </div>
      <p className="text-xs text-muted-foreground">
        ROAS last 7 days {roas !== null ? `${roas.toFixed(2)}x` : "—"} · spend {spend !== null ? formatCurrency(spend) : "—"} ·{" "}
        {daily !== null ? `${formatCurrency(daily)}/day now` : "daily budget unknown"}
      </p>
      {decision && decision !== "working" ? (
        <p className="text-xs font-medium">{decision === "kept" ? "Kept as is" : `Done: ${decision}`}</p>
      ) : item.status !== "pending" || !canEdit ? null : asking !== null ? (
        <div className="flex flex-col gap-2 rounded-md bg-muted px-3 py-2 text-xs">
          <p>
            {amt(asking) !== null
              ? up
                ? `Are you sure you want to add ${formatCurrency(amt(asking)!)} a day to ${name}? It goes from ${formatCurrency(daily!)} to ${formatCurrency(daily! + amt(asking)!)} a day.`
                : `Are you sure you want to take ${formatCurrency(amt(asking)!)} a day off ${name}? It goes from ${formatCurrency(daily!)} to ${formatCurrency(daily! - amt(asking)!)} a day.`
              : `Are you sure you want to ${up ? "raise" : "cut"} ${name} by ${asking}%?`}
          </p>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => decide.mutate(asking)} disabled={decide.isPending}>
              {decide.isPending ? "Updating budget…" : up ? "Yes, raise it" : "Yes, cut it"}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setAsking(null)} disabled={decide.isPending}>
              No
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {STEPS.map((pct) => (
            <Button key={pct} size="sm" variant={up ? "default" : "outline"} onClick={() => setAsking(pct)} disabled={decide.isPending}>
              {sign}
              {pct}%{amt(pct) !== null ? ` (${sign}${formatCurrency(amt(pct)!)})` : ""}
            </Button>
          ))}
          <Button size="sm" variant="ghost" onClick={() => decide.mutate(null)} disabled={decide.isPending}>
            Keep as is
          </Button>
        </div>
      )}
      {decide.isError && <p className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{(decide.error as Error).message}</p>}
    </div>
  );
}

function PairCard({ item, clientId }: { item: BudgetReallocationSuggestion; clientId: string }) {
  return (
    <Card className="px-4 py-3">
      <CardContent className="flex flex-col gap-2 px-0">
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-sm font-medium">Shift budget between ad sets</p>
            <p className="text-xs text-muted-foreground">
              {item.from_parent_name ? `In ${item.from_parent_name} · ` : ""}each side is its own call
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <Badge variant="outline" className="text-[10px]">
              {new Date(item.created_at).toLocaleDateString()}
            </Badge>
            <ConfidenceBadge confidence={item.confidence} />
          </div>
        </div>
        <p className="whitespace-pre-line text-sm text-foreground/90">{item.reasoning}</p>
        <PairSide item={item} side="from" clientId={clientId} />
        <PairSide item={item} side="to" clientId={clientId} />
        <RecommendationOutcome
          confirmed={item.status === "confirmed"}
          verdict={item.outcome_verdict}
          preProfit={item.outcome_pre_profit}
          postProfit={item.outcome_post_profit}
        />
        {item.error && <p className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{item.error}</p>}
      </CardContent>
    </Card>
  );
}

function SuggestionCard({ item, clientId }: { item: BudgetReallocationSuggestion; clientId: string }) {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["budget-reallocations", clientId] });

  const confirm = useMutation({
    mutationFn: () => confirmBudgetReallocation(item.id),
    onSuccess: invalidate,
    onError: invalidate,
  });
  const dismiss = useMutation({
    mutationFn: () => dismissBudgetReallocation(item.id),
    onSuccess: invalidate,
  });

  const canEdit = useCanEdit(clientId);
  const isPending = item.status === "pending" && canEdit === true;
  const isIncrease = item.kind === "increase";
  const isShift = item.kind === "shift";
  const name = isIncrease ? item.to_campaign_name ?? item.to_campaign_id : item.from_campaign_name ?? item.from_campaign_id;
  const parent = isIncrease ? item.to_parent_name : item.from_parent_name;
  const roas = isIncrease ? item.to_roas : item.from_roas;
  const spend = isIncrease ? item.to_spend : item.from_spend;
  const pct = item.step_percent !== null ? Math.round(item.step_percent * 100) : null;
  const confirmLabel = isShift ? "Confirm shift" : isIncrease ? `Raise budget ${pct ?? ""}%` : `Cut budget ${pct ?? ""}%`;

  return (
    <Card className="px-4 py-3">
      <CardContent className="flex flex-col gap-2 px-0">
        <div className="flex items-start justify-between gap-2">
          <div>
            {isShift ? (
              <p className="text-sm font-medium">
                {item.from_campaign_name ?? item.from_campaign_id} → {item.to_campaign_name ?? item.to_campaign_id}
              </p>
            ) : (
              <p className="text-sm font-medium">
                <span className={isIncrease ? "text-status-good" : "text-status-critical"}>
                  {isIncrease ? "Scale" : "Cut"}
                </span>{" "}
                {name}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              {item.level === "adset" ? `Ad set${parent ? ` in ${parent}` : ""}` : "Campaign"} &middot; {item.platform}
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <Badge variant="outline" className="text-[10px]">
              {new Date(item.created_at).toLocaleDateString()}
            </Badge>
            <ConfidenceBadge confidence={item.confidence} />
          </div>
        </div>

        <p className="whitespace-pre-line text-sm text-foreground/90">{item.reasoning}</p>

        {!isShift && (
          <div className="grid grid-cols-3 gap-2 text-xs">
            <div>
              <p className="text-muted-foreground">Blended ROAS (14d)</p>
              <p className="font-medium">
                {roas !== null ? `${roas.toFixed(2)}x` : "—"}
                {item.target_roas !== null && (
                  <span className="text-muted-foreground"> vs {item.target_roas.toFixed(2)}x</span>
                )}
              </p>
            </div>
            <div>
              <p className="text-muted-foreground">Spend (14d)</p>
              <p className="font-medium">{spend !== null ? formatCurrency(spend) : "—"}</p>
            </div>
            <div>
              <p className="text-muted-foreground">Daily budget</p>
              <p className="font-medium">
                {item.current_daily_budget !== null && item.suggested_daily_budget !== null
                  ? `${formatCurrency(item.current_daily_budget)} → ${formatCurrency(item.suggested_daily_budget)}`
                  : `${isIncrease ? "+" : "−"}${pct ?? 20}%`}
              </p>
            </div>
          </div>
        )}
        {isShift && (
          <p className="text-xs text-muted-foreground">
            Suggested shift:{" "}
            <span className="font-medium text-foreground">{formatCurrency(item.suggested_shift_amount)}/day</span>
          </p>
        )}

        <RecommendationOutcome
          confirmed={item.status === "confirmed"}
          verdict={item.outcome_verdict}
          preProfit={item.outcome_pre_profit}
          postProfit={item.outcome_post_profit}
        />

        {item.error && (
          <p className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{item.error}</p>
        )}
        {confirm.isError && (
          <p className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {(confirm.error as Error).message}
          </p>
        )}

        {isPending && (
          <div className="flex gap-2">
            <Button size="sm" onClick={() => confirm.mutate()} disabled={confirm.isPending || dismiss.isPending}>
              {confirm.isPending ? "Updating budget…" : confirmLabel}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => dismiss.mutate()}
              disabled={confirm.isPending || dismiss.isPending}
            >
              Dismiss
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// Renders just this recommendation type's own controls + content, mounted as
// one tab inside the Recommendations hub — see pause-candidates-client.tsx's
// header comment for the full reasoning.
export function BudgetReallocationClient({ clientId }: { clientId: string }) {
  const [status, setStatus] = useState<BudgetReallocationStatus>("pending");

  const { data: items, isLoading } = useQuery({
    queryKey: ["budget-reallocations", clientId, status],
    queryFn: () => getBudgetReallocations(clientId, status),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="max-w-xl text-sm text-muted-foreground">
          Campaigns (campaign budget) and ad sets (ad set budget) clearly above or below your target on blended
          ROAS over 14 and 7 days. Scale-ups also need real sales and a steady cost per sale. Steps are capped at
          20% so Meta doesn&apos;t restart learning. Nothing changes until you confirm.
        </p>
        <SegmentedToggle value={status} onChange={(v) => setStatus(v as BudgetReallocationStatus)} options={STATUS_OPTIONS} />
      </div>

      {isLoading && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      )}

      {!isLoading && items?.length === 0 && (
        <Card className="px-4 py-8">
          <CardContent className="px-0 text-center text-sm text-muted-foreground">
            No {status} suggestions yet.
          </CardContent>
        </Card>
      )}

      {items && items.length > 0 && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {items.map((item) => (
            item.kind === "pair" ? (
              <PairCard key={item.id} item={item} clientId={clientId} />
            ) : (
              <SuggestionCard key={item.id} item={item} clientId={clientId} />
            )
          ))}
        </div>
      )}
    </div>
  );
}
