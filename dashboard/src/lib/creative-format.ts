import type { CreativeMetrics } from "@/lib/api";

// Creative tab (2026-12-15): how each number is shown and compared with the
// client's average for that kind of ad. Green = 10%+ better, red = 10%+ worse.

export type Better = "higher" | "lower";
export interface MetricDef { key: string; label: string; help: string; info?: string; better: Better; get: (m: CreativeMetrics) => number | null; show: (v: number | null) => string }

const money = (v: number | null) => (v === null ? "-" : `$${v.toLocaleString("en-US", { maximumFractionDigits: v >= 100 ? 0 : 2, minimumFractionDigits: v >= 100 ? 0 : 2 })}`);
const pct = (d = 1) => (v: number | null) => (v === null ? "-" : `${(v * 100).toFixed(d)}%`);
const whole = (v: number | null) => (v === null ? "-" : Math.round(v).toLocaleString("en-US"));
const x = (v: number | null) => (v === null ? "-" : `${v.toFixed(2)}x`);
const secs = (v: number | null) => (v === null ? "-" : `${v.toFixed(1)}s`);

export const RESULT_METRICS: MetricDef[] = [
  { key: "spend", label: "Spend", help: "Ad spend in the period", better: "higher", get: (m) => m.spend, show: money },
  { key: "purchases", label: "Purchases", help: "On the client's decision source", better: "higher", get: (m) => m.purchases, show: whole },
  { key: "roas", label: "ROAS", help: "Revenue / spend, decision source", better: "higher", get: (m) => m.roas, show: x },
  { key: "cpa", label: "Cost per purchase", help: "Spend / purchases", better: "lower", get: (m) => m.cpa, show: money },
];
export const CLICK_METRICS: MetricDef[] = [
  { key: "impressions", label: "Impressions", help: "Times the ad was shown", better: "higher", get: (m) => m.impressions, show: whole },
  { key: "cpm", label: "CPM", help: "Cost per 1,000 impressions", better: "lower", get: (m) => m.cpm, show: money },
  { key: "ctr", label: "Link CTR", help: "Link clicks / impressions", info: "Link click-through rate: out of every 100 people who saw the ad, how many clicked the link to the website. Link clicks divided by impressions.", better: "higher", get: (m) => m.ctr, show: pct(2) },
  { key: "outboundCtr", label: "Outbound CTR", help: "Clicks that left Meta for the site / impressions", better: "higher", get: (m) => (m.outboundClicks > 0 ? m.outboundCtr : null), show: pct(2) },
  { key: "cpc", label: "Cost per click", help: "Spend / link clicks", better: "lower", get: (m) => m.cpc, show: money },
  { key: "atcRate", label: "Add-to-cart rate", help: "Add to carts / link clicks", info: "Out of every 100 people who clicked through to the site, how many added something to their cart. Shows whether the ad brings in buyers, not just clickers. The landing page affects it too.", better: "higher", get: (m) => m.atcRate, show: pct(1) },
];
export const VIDEO_METRICS: MetricDef[] = [
  { key: "hookRate", label: "Hook rate", help: "3-second views / impressions: did the opening stop the scroll", info: "Out of every 100 people who saw the video, how many watched at least 3 seconds. Shows whether the opening stops the scroll. 3-second views divided by impressions.", better: "higher", get: (m) => m.video?.hookRate ?? null, show: pct(1) },
  { key: "holdRate", label: "Hold rate", help: "ThruPlays (15 sec or the end) / 3-second views: did the people it hooked keep watching", info: "Out of every 100 people the hook caught (watched 3+ seconds), how many kept watching to 15 seconds or the end. Shows whether the video keeps people after the hook. ThruPlays divided by 3-second views.", better: "higher", get: (m) => m.video?.holdRate ?? null, show: pct(1) },
  { key: "bodyRetention", label: "Body retention", help: "Watched 75% / watched 25%: does the middle keep people", better: "higher", get: (m) => m.video?.bodyRetention ?? null, show: pct(0) },
  { key: "avgWatch", label: "Avg watch time", help: "Average seconds watched per play", better: "higher", get: (m) => m.video?.avgWatchSec ?? null, show: secs },
  { key: "avgPct", label: "Avg % watched", help: "Average watch time / video length", better: "higher", get: (m) => m.video?.avgPctWatched ?? null, show: pct(0) },
  { key: "views3s", label: "3-second views", help: "People who watched 3+ seconds (the count behind hook rate). Shows how much to trust the rate", better: "higher", get: (m) => m.video?.views3s ?? null, show: whole },
  { key: "thruplays", label: "ThruPlays", help: "Watched 15 seconds or to the end (the count behind hold rate)", better: "higher", get: (m) => (m.video && m.video.holdRate !== null ? m.video.thruplays : null), show: whole },
  { key: "complete", label: "Watched to the end", help: "100% views / plays", better: "higher", get: (m) => (m.video && m.video.plays > 0 ? (m.video.retention[5]?.pct ?? 0) / 100 : null), show: pct(1) },
];

/** Compared with the client's average: "good", "bad" or null (close, or no average). */
export function versus(def: MetricDef, m: CreativeMetrics, avg: CreativeMetrics | null | undefined): "good" | "bad" | null {
  // Counts depend on budget, not on how good the ad is: never colored.
  if (!avg || ["spend", "purchases", "impressions", "views3s", "thruplays"].includes(def.key)) return null;
  const v = def.get(m);
  const a = def.get(avg);
  if (v === null || a === null || a === 0) return null;
  const r = v / a;
  if (def.better === "higher") return r >= 1.1 ? "good" : r <= 0.9 ? "bad" : null;
  return r <= 0.9 ? "good" : r >= 1.1 ? "bad" : null;
}

export const VS_CLASS = { good: "text-status-good", bad: "text-status-critical" } as const;
export const VS_WORD = { good: "better than average", bad: "worse than average" } as const;

export const SCORE_LABEL = { ctr: "CTR", atcRate: "Add-to-cart rate", hookRate: "Hook rate", holdRate: "Hold rate" } as const;

/** "1.32" -> "32% better than average"; "0.90" -> "10% worse than average". */
export function scoreWords(score: number | null): string {
  if (score === null) return "No score yet";
  const d = Math.round((score - 1) * 100);
  return d === 0 ? "Same as average" : `${Math.abs(d)}% ${d > 0 ? "better" : "worse"} than average`;
}

/** One line per rate: "CTR 1.6x avg (30%)". */
export function scoreBreakdown(parts: { key: keyof typeof SCORE_LABEL; weight: number; vsAverage: number }[]): string {
  return parts.map((p) => `${SCORE_LABEL[p.key]} ${p.vsAverage.toFixed(2)}x avg (counts ${Math.round(p.weight * 100)}%)`).join(" · ");
}

export const SCORE_INFO =
  "How well this creative does against this client's average for this kind of ad. 1.00 = average, 1.18 = 18% better, 0.90 = 10% worse. Videos: CTR counts 30%, add-to-cart rate 30%, hook rate 20%, hold rate 20%. Statics and catalog ads: CTR and add-to-cart rate, 50% each. No single rate counts for more than 3x the average.";
