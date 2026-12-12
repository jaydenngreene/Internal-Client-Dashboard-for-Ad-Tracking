"use client";

import { useCanEdit } from "@/lib/use-can-edit";
import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  getPauseCandidates,
  confirmPauseCandidate,
  dismissPauseCandidate,
  PauseCandidate,
  PauseCandidateStatus,
} from "@/lib/api";
import { SegmentedToggle } from "@/components/segmented-toggle";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatCurrency } from "@/lib/format";
import { RecommendationOutcome, ConfidenceBadge } from "@/components/recommendation-outcome";

const STATUS_OPTIONS: { value: PauseCandidateStatus; label: string }[] = [
  { value: "pending", label: "Pending Review" },
  { value: "confirmed", label: "Confirmed" },
  { value: "dismissed", label: "Dismissed" },
  { value: "failed", label: "Failed" },
  { value: "expired", label: "Expired" },
];

function CandidateCard({ candidate, clientId }: { candidate: PauseCandidate; clientId: string }) {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["pause-candidates", clientId] });

  const confirm = useMutation({
    mutationFn: () => confirmPauseCandidate(candidate.id),
    onSuccess: invalidate,
    onError: invalidate, // a failed confirm still moves the candidate to 'failed' server-side
  });
  const dismiss = useMutation({
    mutationFn: () => dismissPauseCandidate(candidate.id),
    onSuccess: invalidate,
  });

  const canEdit = useCanEdit(clientId);
  const isPending = candidate.status === "pending" && canEdit === true;

  return (
    <Card className="px-4 py-3">
      <CardContent className="flex flex-col gap-2 px-0">
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-sm font-medium">{candidate.ad_name ?? candidate.ad_id}</p>
            <p className="text-xs text-muted-foreground">
              {candidate.campaign_name ?? "No campaign"}
              {candidate.adset_name ? <> &rsaquo; {candidate.adset_name}</> : null} &middot; {candidate.platform}
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <Badge variant="outline">{new Date(candidate.created_at).toLocaleDateString()}</Badge>
            <ConfidenceBadge confidence={candidate.confidence} />
          </div>
        </div>

        <p className="whitespace-pre-line text-sm text-foreground/90">{candidate.reason}</p>

        {candidate.spend !== null && candidate.target_roas !== null && candidate.blended_revenue !== null ? (
          <>
            <div className="grid grid-cols-3 gap-2 text-xs">
              <div>
                <p className="text-muted-foreground">Blended ROAS ({candidate.window_days}d)</p>
                <p className="font-medium">
                  {candidate.roas?.toFixed(2)}x <span className="text-muted-foreground">/ {candidate.recent_roas?.toFixed(2)}x 7d</span>
                </p>
              </div>
              <div>
                <p className="text-muted-foreground">Target</p>
                <p className="font-medium">{candidate.target_roas.toFixed(2)}x</p>
              </div>
              <div>
                <p className="text-muted-foreground">Spend / sales</p>
                <p className="font-medium">
                  {formatCurrency(candidate.spend)} / {candidate.blended_sales?.toFixed(1)}
                </p>
              </div>
            </div>
            {candidate.status === "pending" && (
              <p className="rounded-md bg-status-critical/10 px-3 py-2 text-xs text-status-critical">
                At target, {formatCurrency(candidate.spend)} should have brought back{" "}
                <span className="font-semibold">{formatCurrency(candidate.spend * candidate.target_roas)}</span>. It
                brought back {formatCurrency(candidate.blended_revenue)} blended (
                {formatCurrency(candidate.traced_revenue ?? 0)} click-traced), about{" "}
                <span className="font-semibold">
                  {formatCurrency(Math.max(candidate.spend * candidate.target_roas - candidate.blended_revenue, 0))}
                </span>{" "}
                short over {candidate.window_days} days.
              </p>
            )}
          </>
        ) : (
          candidate.daily_spend !== null &&
          candidate.baseline_roas !== null &&
          candidate.daily_revenue !== null && (
            <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
              Flagged by the old one-day check: {formatCurrency(candidate.daily_spend)} spent,{" "}
              {formatCurrency(candidate.daily_revenue)} back vs. a usual {candidate.baseline_roas.toFixed(1)}x.
            </p>
          )
        )}

        <RecommendationOutcome
          confirmed={candidate.status === "confirmed"}
          verdict={candidate.outcome_verdict}
          preProfit={candidate.outcome_pre_profit}
          postProfit={candidate.outcome_post_profit}
        />

        {candidate.error && (
          <p className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{candidate.error}</p>
        )}
        {confirm.isError && (
          <p className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {(confirm.error as Error).message}
          </p>
        )}

        {isPending && (
          <div className="flex gap-2">
            <Button size="sm" onClick={() => confirm.mutate()} disabled={confirm.isPending || dismiss.isPending}>
              {confirm.isPending ? "Pausing…" : "Pause this ad"}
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

// Renders just this recommendation type's own controls + content — no page
// chrome of its own (ClientKicker/h1/outer padding). Mounted as one tab inside
// the Recommendations hub (recommendations-client.tsx), which supplies the
// shared header; this used to be its own standalone page.
export function PauseCandidatesClient({ clientId }: { clientId: string }) {
  const [status, setStatus] = useState<PauseCandidateStatus>("pending");

  const { data: candidates, isLoading } = useQuery({
    queryKey: ["pause-candidates", clientId, status],
    queryFn: () => getPauseCandidates(clientId, status),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="max-w-xl text-sm text-muted-foreground">
          Ads whose blended ROAS is below your target over both the last 14 and last 7 days, with enough spend
          to be sure. Nothing pauses automatically: confirm to pause, or dismiss to keep it running. Flags that
          stop applying expire on their own.
        </p>
        <SegmentedToggle value={status} onChange={(v) => setStatus(v as PauseCandidateStatus)} options={STATUS_OPTIONS} />
      </div>

      {isLoading && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      )}

      {!isLoading && candidates?.length === 0 && (
        <Card className="px-4 py-8">
          <CardContent className="px-0 text-center text-sm text-muted-foreground">
            No {status} candidates yet.
          </CardContent>
        </Card>
      )}

      {!isLoading && candidates && candidates.length > 0 && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {candidates.map((c) => (
            <CandidateCard key={c.id} candidate={c} clientId={clientId} />
          ))}
        </div>
      )}
    </div>
  );
}
