"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { getRecommendationTarget, getRecommendationOutcomes } from "@/lib/api";
import { formatCurrency } from "@/lib/format";
import { SegmentedToggle } from "@/components/segmented-toggle";
import { ClientKicker } from "@/components/client-kicker";
import { PauseCandidatesClient } from "../pause-candidates/pause-candidates-client";
import { BudgetReallocationClient } from "../budget-reallocation/budget-reallocation-client";
import { CreativeFatigueClient } from "../creative-fatigue/creative-fatigue-client";
import { TrackingHealthClient } from "../tracking-health/tracking-health-client";
import { InvalidTrafficClient } from "../invalid-traffic/invalid-traffic-client";

// 2026-08-01 nav consolidation — these five were separate top-level nav items,
// all the same shape (a list of flagged items, confirm-or-dismiss / advisory
// only), per a platform UX audit that flagged Testing & Automation as flat and
// cluttered next to Campaigns' own precedent of folding related views into
// tabs instead of new nav items. Each type keeps its own internal component
// and query keys untouched — only the page chrome (ClientKicker/h1/outer
// padding) was pulled up into this shared shell, same split as Funnel's
// TOF/MOF/BOF toggle.
type RecType = "pause-candidates" | "budget-reallocation" | "creative-fatigue" | "tracking-health" | "invalid-traffic";

const TYPE_OPTIONS: { value: RecType; label: string }[] = [
  { value: "pause-candidates", label: "Pause Candidates" },
  { value: "budget-reallocation", label: "Budget" },
  { value: "creative-fatigue", label: "Creative Fatigue" },
  { value: "tracking-health", label: "Tracking Health" },
  { value: "invalid-traffic", label: "Invalid Traffic" },
];
const TYPE_VALUES = TYPE_OPTIONS.map((o) => o.value);

// What every recommendation is judged against, and how confirmed ones turned
// out (2026-12-04 rebuild). The scorecard is a before/after comparison, not a
// controlled test, so it's labelled as such.
function TargetAndScorecard({ clientId }: { clientId: string }) {
  const { data: target } = useQuery({
    queryKey: ["recommendation-target", clientId],
    queryFn: () => getRecommendationTarget(clientId),
  });
  const { data: outcomes } = useQuery({
    queryKey: ["recommendation-outcomes", clientId],
    queryFn: () => getRecommendationOutcomes(clientId),
  });

  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      <div className="rounded-lg border px-4 py-3">
        <p className="text-xs text-muted-foreground">Judging against</p>
        <p className="text-sm font-medium">{target ? target.label : "…"}</p>
        {target?.source === "none" && (
          <p className="mt-1 text-xs text-status-warning">
            Not enough sales history yet.{" "}
            <Link href={`/clients/${clientId}/settings`} className="underline">
              Set a target ROAS in Settings
            </Link>{" "}
            to get recommendations now.
          </p>
        )}
        {target?.breakEvenRoas != null && target.source !== "break_even" && (
          <p className="mt-1 text-xs text-muted-foreground">
            Never below break-even from your margins: {target.breakEvenRoas.toFixed(2)}x
          </p>
        )}
        {target?.baselineMonthlyRevenue != null && target.revenuePace30d != null && (
          <p
            className={`mt-1 text-xs ${
              target.revenuePace30d >= target.baselineMonthlyRevenue ? "text-status-good" : "text-status-warning"
            }`}
          >
            Revenue pace {formatCurrency(target.revenuePace30d)}/mo (last 14 days) vs. baseline{" "}
            {formatCurrency(target.baselineMonthlyRevenue)}/mo
            {target.revenuePace30d < target.baselineMonthlyRevenue &&
              ". Budget cuts on anything still above break-even are held back until it recovers"}
            .
          </p>
        )}
        <p className="mt-1 text-xs text-muted-foreground">
          All numbers are blended: real store revenue spread across ads by their share of click-traced sales.
        </p>
      </div>
      <div className="rounded-lg border px-4 py-3">
        <p className="text-xs text-muted-foreground">Track record (7 days before vs. after confirming)</p>
        {!outcomes || outcomes.confirmed === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing confirmed yet. Results show here 8 days after you confirm one.</p>
        ) : (
          <>
            <p className="text-sm font-medium">
              {outcomes.hitRate !== null ? `${Math.round(outcomes.hitRate * 100)}% helped` : "Awaiting first results"}
              {outcomes.evaluated > 0 && (
                <span className="font-normal text-muted-foreground">
                  {" "}
                  ({outcomes.helped} helped, {outcomes.neutral} no change, {outcomes.hurt} hurt)
                </span>
              )}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {outcomes.evaluated > 0 && (
                <>
                  Net blended profit change: {outcomes.profitDelta >= 0 ? "+" : ""}
                  {formatCurrency(outcomes.profitDelta)} over 7 days.{" "}
                </>
              )}
              {outcomes.awaiting > 0 && `${outcomes.awaiting} still being measured.`}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

export function RecommendationsClient({ clientId }: { clientId: string }) {
  // Lets the notifications bell and old bookmarked routes land directly on one
  // type, e.g. /recommendations?type=creative-fatigue — same pattern as
  // Campaigns' ?view= and Funnel's stage toggle.
  const searchParams = useSearchParams();
  const requested = searchParams.get("type");
  const initial = (TYPE_VALUES as string[]).includes(requested ?? "") ? (requested as RecType) : "pause-candidates";
  const [type, setType] = useState<RecType>(initial);

  // The notifications bell links from elsewhere on THIS SAME route (just a
  // different ?type=), which Next.js handles as a client-side navigation that
  // re-renders but doesn't remount the page — so the useState initializer
  // above only ever fires once. Without this, clicking "Creative fatigue" in
  // the bell while already viewing Pause Candidates would change the URL but
  // leave the visible tab unchanged. Only reacts to an actual change in the
  // URL's own type param, so it never fights a manual toggle click (which
  // updates local state but not the URL, same as Campaigns' view toggle).
  useEffect(() => {
    if (requested && (TYPE_VALUES as string[]).includes(requested)) {
      setType(requested as RecType);
    }
  }, [requested]);

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <ClientKicker clientId={clientId} />
          <h1 className="text-lg font-semibold">Recommendations</h1>
          <p className="mt-0.5 max-w-2xl text-xs text-muted-foreground">
            Flagged items across your account that need a decision. Nothing here acts on its own: confirm to act,
            or dismiss to leave it as is.
          </p>
        </div>
        <SegmentedToggle value={type} onChange={(v) => setType(v as RecType)} options={TYPE_OPTIONS} />
      </div>

      {(type === "pause-candidates" || type === "budget-reallocation") && <TargetAndScorecard clientId={clientId} />}

      {type === "pause-candidates" && <PauseCandidatesClient clientId={clientId} />}
      {type === "budget-reallocation" && <BudgetReallocationClient clientId={clientId} />}
      {type === "creative-fatigue" && <CreativeFatigueClient clientId={clientId} />}
      {type === "tracking-health" && <TrackingHealthClient clientId={clientId} />}
      {type === "invalid-traffic" && <InvalidTrafficClient clientId={clientId} />}
    </div>
  );
}
