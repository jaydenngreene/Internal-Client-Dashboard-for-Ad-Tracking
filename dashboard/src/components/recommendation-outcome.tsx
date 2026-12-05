import { formatCurrency } from "@/lib/format";
import type { OutcomeVerdict } from "@/lib/api";

const VERDICT_STYLE: Record<OutcomeVerdict, string> = {
  helped: "bg-status-good/10 text-status-good",
  hurt: "bg-status-critical/10 text-status-critical",
  neutral: "bg-muted text-muted-foreground",
};

const VERDICT_LABEL: Record<OutcomeVerdict, string> = {
  helped: "Helped",
  hurt: "Hurt",
  neutral: "No clear change",
};

// Result line on a confirmed recommendation card: blended profit in the
// affected campaign/ad set, 7 days before vs 7 days after confirming.
export function RecommendationOutcome({
  verdict,
  preProfit,
  postProfit,
  confirmed,
}: {
  verdict: OutcomeVerdict | null;
  preProfit: number | null;
  postProfit: number | null;
  confirmed: boolean;
}) {
  if (!confirmed) return null;
  if (verdict === null || preProfit === null || postProfit === null) {
    return (
      <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
        Result pending: measured 8 days after confirming (7 days before vs. 7 days after, blended profit).
      </p>
    );
  }
  const delta = postProfit - preProfit;
  return (
    <p className={`rounded-md px-3 py-2 text-xs ${VERDICT_STYLE[verdict]}`}>
      <span className="font-semibold">{VERDICT_LABEL[verdict]}.</span> Blended profit went from{" "}
      {formatCurrency(preProfit)} to {formatCurrency(postProfit)} over 7 days ({delta >= 0 ? "+" : ""}
      {formatCurrency(delta)}).
    </p>
  );
}

export function ConfidenceBadge({ confidence }: { confidence: "medium" | "high" | null }) {
  if (!confidence) return null;
  return (
    <span
      className={`rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ${
        confidence === "high" ? "bg-foreground text-background" : "bg-muted text-muted-foreground"
      }`}
    >
      {confidence} confidence
    </span>
  );
}
