"use client";

import { useCanEdit } from "@/lib/use-can-edit";
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  getCreativeTesting,
  getCreativePlanPreview,
  getOwnTestCampaigns,
  getWarmAudiences,
  createWarmAudiences,
  WarmAudience,
  setOwnTestCampaigns,
  updateCreativeTestingSettings,
  CreativeTestAd,
  CreativeTestingData,
  CreativeTestingSettings,
  getCreativeScoring,
  rescoreCreatives,
  CreativeScoring,
  ScoreConfidence,
} from "@/lib/api";
import { ClientKicker } from "@/components/client-kicker";
import { SegmentedToggle } from "@/components/segmented-toggle";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatCurrency, formatPercent } from "@/lib/format";
import { SettingsCard, SaveNote } from "@/components/settings-ui";
import { Power, SlidersHorizontal, Plug } from "lucide-react";
import { cn } from "@/lib/utils";
import { AdHealthCard } from "./ad-health-card";

// Creative Testing (2026-12-11). The agent writes weekly test batches, the
// team approves each ad set in Slack, Kado builds it in Meta, judges every ad
// each morning and posts winners with a Graduate button. This page shows all
// of it, plus the client's creative testing settings. Approve and Graduate
// stay in Slack so there's one place to decide.

type Tab = "tests" | "scoring" | "own" | "angles" | "elements" | "settings";
const TABS: { value: Tab; label: string }[] = [
  { value: "tests", label: "Tests" },
  { value: "scoring", label: "Scoring" },
  { value: "own", label: "Your campaigns" },
  { value: "angles", label: "Angles" },
  { value: "elements", label: "Design elements" },
  { value: "settings", label: "Settings" },
];

const ELEMENT_LABEL: Record<string, string> = {
  domain: "Domain",
  cta_button: "CTA button",
  black_owned: "Black owned",
  catalog_claim: "Catalog claim",
  licensed_badge: "Licensed badge",
  tagline: "Tagline",
  offer: "Offer",
  price: "Price",
  shipping: "Shipping",
  review: "Review",
};

const STATUS_LABEL: Record<string, string> = {
  pending_approval: "Waiting for approval",
  approved: "Approved, building",
  building: "Building in Meta",
  live: "Live",
  failed: "Failed, needs manual upload",
  manual_done: "Uploaded by hand",
  rejected: "Rejected (redo owed)",
  ended: "Ended",
};

function ResultBadge({ ad }: { ad: CreativeTestAd }) {
  if (ad.graduated_to) return <Badge className="bg-status-good/15 text-status-good">Graduated</Badge>;
  const r = ad.result;
  if (r === "winner") return <Badge className="bg-status-good/15 text-status-good">Winner</Badge>;
  if (r === "watch") return <Badge className="bg-status-warning/15 text-status-warning">Watch</Badge>;
  if (r === "killed") return <Badge variant="destructive">Killed</Badge>;
  if (r === "unread") return <Badge variant="secondary">Unread</Badge>;
  if (r === "rejected_by_meta") return <Badge variant="destructive">Meta rejected</Badge>;
  return <Badge variant="outline">Testing</Badge>;
}

// Pre-launch score (2026-12-23): 0 to 100 from this client's own finished
// tests, 50 = average for the account. Advice only (api creativeTesting/scoring.ts).
const SCORE_CLS = (score: number) =>
  score >= 60 ? "bg-status-good/15 text-status-good" : score < 40 ? "bg-status-critical/15 text-status-critical" : "bg-muted text-foreground";

function ScoreBadge({ score, confidence, title }: { score: number; confidence: ScoreConfidence | null | undefined; title?: string }) {
  return (
    <Badge className={SCORE_CLS(score)} title={title}>
      Score {score}
      <span className="font-normal opacity-70">{confidence ? ` · ${confidence}` : ""}</span>
    </Badge>
  );
}

function TestsTab({ data }: { data: CreativeTestingData }) {
  const adsByAdset = useMemo(() => {
    const m = new Map<string, CreativeTestAd[]>();
    for (const a of data.ads) {
      const k = a.adset_name ?? "";
      m.set(k, [...(m.get(k) ?? []), a]);
    }
    return m;
  }, [data.ads]);
  const tests = data.adsets.filter((s) => s.kind === "test");
  if (!tests.length)
    return (
      <Card className="px-4 py-8">
        <CardContent className="px-0 text-center text-sm text-muted-foreground">
          No test batches yet. The creative agent writes them on Thursday nights once testing is turned on in Settings.
        </CardContent>
      </Card>
    );
  return (
    <div className="flex flex-col gap-4">
      {tests.map((s) => {
        const ads = adsByAdset.get(s.name) ?? [];
        const spend = ads.reduce((n, a) => n + a.spend, 0);
        const purchases = ads.reduce((n, a) => n + a.purchases, 0);
        return (
          <Card key={s.id} className="px-4 py-3">
            <CardContent className="flex flex-col gap-3 px-0">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="font-mono text-sm font-medium">{s.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {s.is_iteration ? "Iterations: new hooks on proven ads" : s.angle ?? "No angle"} · launches {s.launch_date}
                    {s.daily_budget !== null ? ` · ${formatCurrency(s.daily_budget)}/day` : ""}
                    {s.redo_round > 0 ? ` · redo ${s.redo_round}` : ""}
                  </p>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-muted-foreground">
                    {formatCurrency(spend)} spent · {purchases.toFixed(0)} purchases
                  </span>
                  <Badge variant={s.status === "failed" || s.status === "rejected" ? "destructive" : "outline"}>
                    {STATUS_LABEL[s.status] ?? s.status}
                  </Badge>
                </div>
              </div>
              {s.reject_note && <p className="rounded-md bg-muted px-3 py-2 text-xs">Rejected because: {s.reject_note}</p>}
              {s.error && <p className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{s.error}</p>}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {ads.map((a) => (
                  <div key={a.id} className="flex gap-3 rounded-md border p-2">
                    {a.image_url ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={a.image_url} alt={a.concept_id} className="h-28 w-[90px] shrink-0 rounded object-cover" />
                    ) : (
                      <div className="flex h-28 w-[90px] shrink-0 items-center justify-center rounded bg-muted text-[10px] text-muted-foreground">
                        No image yet
                      </div>
                    )}
                    <div className="flex min-w-0 flex-col gap-1 text-xs">
                      <div className="flex flex-wrap items-center gap-1">
                        <ResultBadge ad={a} />
                        {a.score !== null && a.score !== undefined && (
                          <ScoreBadge
                            score={a.score}
                            confidence={a.score_confidence}
                            title={(a.score_reasons ?? []).map((r) => r.text).join("\n") || undefined}
                          />
                        )}
                      </div>
                      <p className="truncate font-mono text-[11px]" title={a.concept_id}>
                        {a.concept_id.split("_").slice(4).join(" ")}
                      </p>
                      <p className="line-clamp-2 font-medium">{a.on_image_headline}</p>
                      {a.elements.length > 0 && (
                        <p className="text-muted-foreground">{a.elements.map((e) => ELEMENT_LABEL[e] ?? e).join(", ")}</p>
                      )}
                      <p className="text-muted-foreground">
                        {formatCurrency(a.spend)} · {a.purchases.toFixed(0)} purch · CPA {a.cpa !== null ? formatCurrency(a.cpa) : "-"} · CTR{" "}
                        {formatPercent(a.link_ctr)}
                      </p>
                      {(a.result_reason || a.decision?.reason) && (
                        <p className="line-clamp-3 text-muted-foreground" title={a.result_reason ?? a.decision?.reason}>
                          {a.result_reason ?? a.decision?.reason}
                        </p>
                      )}
                      {a.graduated_to && <p className="text-status-good">In {a.graduated_to}</p>}
                    </div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}

const KIND_LABEL: Record<CreativeScoring["features"][number]["kind"], string> = {
  angle: "Angles",
  angle_type: "Angle types",
  format: "Formats",
  hook: "Hooks",
  element: "Design elements",
};
const pct = (r: number | null) => (r === null ? "-" : `${Math.round(r * 100)}%`);

function ScoringTab({ clientId }: { clientId: string }) {
  const canEdit = useCanEdit(clientId);
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ["creative-scoring", clientId],
    queryFn: () => getCreativeScoring(clientId),
    enabled: canEdit === true,
  });
  const rescore = useMutation({
    mutationFn: () => rescoreCreatives(clientId),
    onSuccess: (r) => {
      qc.setQueryData(["creative-scoring", clientId], r);
      qc.invalidateQueries({ queryKey: ["creative-testing", clientId] });
    },
  });
  const [kind, setKind] = useState<CreativeScoring["features"][number]["kind"]>("angle_type");
  if (canEdit === false) return <p className="text-sm text-muted-foreground">The Scoring tab is for media buyers, account leads and admins on this client.</p>;
  if (isLoading || canEdit === undefined) return <Skeleton className="h-48 w-full" />;
  if (error) return <p className="text-sm text-destructive">{(error as Error).message}</p>;
  if (!data) return null;
  const kinds = (Object.keys(KIND_LABEL) as (keyof typeof KIND_LABEL)[]).filter((k) => data.features.some((f) => f.kind === k));
  const active = kinds.includes(kind) ? kind : kinds[0] ?? kind;
  const features = data.features.filter((f) => f.kind === active);
  const scoredDone = data.bands.reduce((n, b) => n + b.tests, 0);
  return (
    <div className="flex flex-col gap-4">
      <p className="max-w-3xl text-sm text-muted-foreground">
        Each new ad gets a score from 0 to 100 before it launches, from this client&apos;s own finished tests (winners vs killed; watch and
        unread are left out). 50 is average for this account. Each angle, angle type, format, hook and design element gets a win rate here,
        pulled toward the account average as if it had {data.constants.PRIOR_TESTS} more tests, so a lucky small sample doesn&apos;t count for
        much. The score only advises and never blocks anything. Your own hand-built campaigns aren&apos;t used, since their ads have no angle or
        format tags.
      </p>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge variant="outline">{data.finished_tests} finished tests</Badge>
        <Badge variant="outline">Account win rate {pct(data.base_rate)}</Badge>
        {data.finished_tests < data.constants.MIN_HISTORY && (
          <Badge className="bg-status-warning/15 text-status-warning">
            Not enough history yet: every score is low confidence until {data.constants.MIN_HISTORY} tests finish
          </Badge>
        )}
      </div>

      <SettingsCard
        title="Coming up, best score first"
        description="Ads that haven't launched yet. A score is saved when the batch is made, so it can be checked against the result later."
        footer={
          <div className="flex items-center gap-3">
            <Button size="sm" variant="outline" disabled={rescore.isPending || !data.upcoming.length} onClick={() => rescore.mutate()}>
              {rescore.isPending ? "Scoring" : "Score again from today's history"}
            </Button>
            {rescore.data && <span className="text-xs text-muted-foreground">Scored {rescore.data.rescored} ads again.</span>}
            {rescore.error && <span className="text-xs text-destructive">{(rescore.error as Error).message}</span>}
          </div>
        }
      >
        {!data.upcoming.length ? (
          <p className="text-sm text-muted-foreground">No ads waiting to launch.</p>
        ) : (
          <ul className="flex flex-col divide-y">
            {data.upcoming.map((c) => (
              <li key={c.id} className="flex flex-col gap-1 py-2.5 text-sm sm:flex-row sm:gap-4">
                <div className="w-40 shrink-0">
                  <ScoreBadge score={c.score} confidence={c.confidence} />
                  {!c.saved && <p className="mt-1 text-[11px] text-muted-foreground">Not saved yet</p>}
                </div>
                <div className="flex min-w-0 flex-col gap-0.5">
                  <p className="truncate font-mono text-xs" title={c.concept_id}>
                    {c.concept_id}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {[c.angle, c.angle_type?.replace(/_/g, " "), c.format.replace(/_/g, " "), `${c.hook_type.replace(/_/g, " ")} hook`]
                      .filter(Boolean)
                      .join(" · ")}
                    {c.adset_status ? ` · ${STATUS_LABEL[c.adset_status] ?? c.adset_status}` : ""}
                    {c.launch_date ? ` · launches ${c.launch_date}` : ""}
                  </p>
                  <ul className="mt-0.5 list-disc pl-4 text-xs">
                    {c.reasons.map((r) => (
                      <li key={r.text} className={r.kind === "recent_kill" ? "text-status-critical" : ""}>
                        {r.text}
                      </li>
                    ))}
                  </ul>
                </div>
              </li>
            ))}
          </ul>
        )}
      </SettingsCard>

      <SettingsCard title="What wins here" description="Win rate on finished tests. The smoothed rate is what the score uses: small samples stay close to the account average.">
        {!data.features.length ? (
          <p className="text-sm text-muted-foreground">No finished tests yet.</p>
        ) : (
          <div className="flex flex-col gap-3">
            <SegmentedToggle value={active} onChange={(v) => setKind(v as typeof kind)} options={kinds.map((k) => ({ value: k, label: KIND_LABEL[k] }))} />
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{KIND_LABEL[active].replace(/s$/, "")}</TableHead>
                  <TableHead className="text-right">Tests</TableHead>
                  <TableHead className="text-right">Winners</TableHead>
                  <TableHead className="text-right">Win rate</TableHead>
                  <TableHead className="text-right">Smoothed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {features.map((f) => (
                  <TableRow key={f.key} className={f.tests < 3 ? "text-muted-foreground" : ""}>
                    <TableCell className="font-medium">{f.label}</TableCell>
                    <TableCell className="text-right">{f.tests}</TableCell>
                    <TableCell className="text-right">{f.wins}</TableCell>
                    <TableCell className="text-right">{pct(f.rate)}</TableCell>
                    <TableCell className={cn("text-right", f.smoothed > data.base_rate ? "text-status-good" : f.smoothed < data.base_rate ? "text-status-critical" : "")}>
                      {pct(f.smoothed)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </SettingsCard>

      <SettingsCard
        title="How good is the score?"
        description="Ads that were scored before launch and have finished since: how often each score band won. If the score works, the higher bands win more often."
      >
        {!scoredDone ? (
          <p className="text-sm text-muted-foreground">No scored ads have finished yet. This fills in as scored ads get a winner or killed result.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Score</TableHead>
                <TableHead className="text-right">Finished ads</TableHead>
                <TableHead className="text-right">Winners</TableHead>
                <TableHead className="text-right">Win rate</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.bands.map((b) => (
                <TableRow key={b.label} className={b.tests < 5 ? "text-muted-foreground" : ""}>
                  <TableCell className="font-medium">{b.label}</TableCell>
                  <TableCell className="text-right">{b.tests}</TableCell>
                  <TableCell className="text-right">{b.winners}</TableCell>
                  <TableCell className="text-right">{pct(b.rate)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </SettingsCard>
    </div>
  );
}

const ANGLE_BADGE: Record<string, string> = {
  proven: "bg-status-good/15 text-status-good",
  testing: "bg-status-warning/15 text-status-warning",
};

function AnglesTab({ data }: { data: CreativeTestingData }) {
  if (!data.angles.length)
    return <p className="text-sm text-muted-foreground">No angles yet. The agent adds them before its first batch.</p>;
  return (
    <Card className="px-0 py-0">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Angle</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Weeks</TableHead>
            <TableHead className="text-right">Ads</TableHead>
            <TableHead className="text-right">Winners</TableHead>
            <TableHead className="text-right">Win rate</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.angles.map((a) => (
            <TableRow key={a.id}>
              <TableCell className="font-medium">{a.name}</TableCell>
              <TableCell className="text-muted-foreground">{a.angle_type.replace(/_/g, " ")}</TableCell>
              <TableCell>
                <Badge className={ANGLE_BADGE[a.status]} variant={ANGLE_BADGE[a.status] ? "default" : a.status === "retired" ? "secondary" : "outline"}>
                  {a.status}
                </Badge>
              </TableCell>
              <TableCell className="text-right">{a.weeks_run}</TableCell>
              <TableCell className="text-right">{a.ads_made}</TableCell>
              <TableCell className="text-right">{a.winners}</TableCell>
              <TableCell className="text-right">{a.win_rate === null ? "-" : `${a.win_rate}%`}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}

function ElementsTab({ data }: { data: CreativeTestingData }) {
  return (
    <div className="flex flex-col gap-3">
      <p className="max-w-2xl text-sm text-muted-foreground">
        Ads with each design element vs ads without it, over ads with a final result (winner, killed or graduated). Read
        a row once both sides have at least 5 ads.
      </p>
      {!data.elementStats.length ? (
        <p className="text-sm text-muted-foreground">No finished ads yet.</p>
      ) : (
        <Card className="px-0 py-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Element</TableHead>
                <TableHead className="text-right">Ads with / without</TableHead>
                <TableHead className="text-right">Win rate with / without</TableHead>
                <TableHead className="text-right">CPA with / without</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.elementStats.map((e) => {
                const rate = (x: { ads: number; winners: number }) => (x.ads ? `${Math.round((x.winners / x.ads) * 100)}%` : "-");
                const enough = e.with.ads >= 5 && e.without.ads >= 5;
                return (
                  <TableRow key={e.element} className={enough ? "" : "text-muted-foreground"}>
                    <TableCell className="font-medium">{ELEMENT_LABEL[e.element] ?? e.element}</TableCell>
                    <TableCell className="text-right">
                      {e.with.ads} / {e.without.ads}
                    </TableCell>
                    <TableCell className="text-right">
                      {rate(e.with)} / {rate(e.without)}
                    </TableCell>
                    <TableCell className="text-right">
                      {e.with.cpa !== null ? formatCurrency(e.with.cpa) : "-"} / {e.without.cpa !== null ? formatCurrency(e.without.cpa) : "-"}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}

type DraftKey = Exclude<keyof CreativeTestingSettings, "enabled" | "paused_at">;
type Draft = Record<DraftKey, string | boolean>;
const toDraft = (s: CreativeTestingSettings, defaults?: CreativeTestingData["defaults"]): Draft => ({
  auto_pause_kills: s.auto_pause_kills,
  test_mode: s.test_mode,
  brand_code: s.brand_code ?? "",
  // Entered per day; Kado stores the month (x 30.4 days).
  cold_test_budget: s.cold_test_budget === null ? "" : String(Math.round((s.cold_test_budget / DAYS_PER_MONTH) * 100) / 100),
  cold_target_cpa: s.cold_target_cpa?.toString() ?? "",
  target_roas: s.target_roas?.toString() ?? "",
  pixel_id: s.pixel_id ?? "",
  page_id: s.page_id ?? "",
  instagram_actor_id: s.instagram_actor_id ?? "",
  // Shown filled in with Kado's standard tags, so you can see what goes on every ad.
  url_tags: s.url_tags ?? defaults?.url_tags ?? "",
  scale_daily_budget: s.scale_daily_budget?.toString() ?? "",
  scale_refresh_days: s.scale_refresh_days?.toString() ?? "21",
  scale_bid_strategy: s.scale_bid_strategy ?? "lowest_cost",
  scale_cost_cap: s.scale_cost_cap?.toString() ?? "",
  iterate_min_roas: s.iterate_min_roas?.toString() ?? "3.5",
  conversion_event: s.conversion_event ?? "",
  quality_tag: s.quality_tag ?? "",
});

function Field({ label, hint, children }: { label: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="text-xs leading-relaxed text-muted-foreground">{hint}</span>}
    </label>
  );
}

/** The master switch. Saves on its own, right away. */
function TestingSwitch({ clientId, data, canEdit }: { clientId: string; data: CreativeTestingData; canEdit: boolean }) {
  const qc = useQueryClient();
  const on = data.settings.enabled;
  const [confirming, setConfirming] = useState(false);
  const toggle = useMutation({
    mutationFn: (next: boolean) => updateCreativeTestingSettings(clientId, { enabled: next }),
    onSuccess: () => {
      setConfirming(false);
      qc.invalidateQueries({ queryKey: ["creative-testing", clientId] });
    },
  });
  const res = toggle.data?.toggle;
  const failed = res?.campaigns.filter((c) => !c.ok) ?? [];
  return (
    <SettingsCard
      icon={Power}
      title={on ? "Creative testing is on" : "Creative testing is off"}
      description={
        on
          ? "New test batches every week, built in the TEST campaign and judged every morning."
          : `Paused${data.settings.paused_at ? ` since ${new Date(data.settings.paused_at).toLocaleDateString()}` : ""}. Your settings below are kept. Turn it back on and testing picks up where it left off.`
      }
      action={
        <button
          type="button"
          role="switch"
          aria-checked={on}
          disabled={!canEdit || toggle.isPending}
          onClick={() => (on ? setConfirming(true) : toggle.mutate(true))}
          className={cn(
            "relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50",
            on ? "bg-status-good" : "bg-muted-foreground/30"
          )}
        >
          <span className={cn("absolute top-0.5 size-5 rounded-full bg-white shadow transition-all", on ? "left-[22px]" : "left-0.5")} />
        </button>
      }
    >
      {confirming ? (
        <div className="flex flex-col gap-3 text-sm">
          <p>Turning it off will:</p>
          <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
            <li>Pause the TEST campaign in Meta (every test ad set stops spending).</li>
            <li>Stop new batches, builds and the daily judging.</li>
            <li>Leave the SCALE campaign and graduated winners running, untouched.</li>
            <li>Keep every setting. When you turn it back on, tests resume with their clocks moved forward by the days it was off.</li>
          </ul>
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" disabled={toggle.isPending} onClick={() => toggle.mutate(false)}>
              {toggle.isPending ? "Turning off…" : "Turn off testing"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
              Keep it on
            </Button>
          </div>
        </div>
      ) : res ? (
        <div className="text-xs">
          {res.enabled ? (
            <p className="text-status-good">
              Back on. {res.campaigns.length ? "TEST campaign running again in Meta." : ""}
              {res.shiftedDays > 0 ? ` Unfinished tests moved forward ${res.shiftedDays} day${res.shiftedDays === 1 ? "" : "s"}.` : ""}
            </p>
          ) : (
            <p className="text-muted-foreground">Off. {res.campaigns.length ? "TEST campaign paused in Meta. SCALE untouched." : "No TEST campaign in Meta yet."}</p>
          )}
          {failed.map((f) => (
            <p key={f.id} className="text-status-critical">
              Couldn&apos;t change campaign {f.id} in Meta: {f.error}. Change it by hand in Ads Manager.
            </p>
          ))}
        </div>
      ) : toggle.isError ? (
        <SaveNote error={toggle.error} />
      ) : null}
    </SettingsCard>
  );
}

const DAYS_PER_MONTH = 30.4;
const CONV_LABEL = { purchase: "purchases", lead: "leads", schedule: "booked calls" } as const;

/** What the typed daily budget buys, updated as you type, before saving. */
function PlanPreview({ clientId, daily, cpa, mode, saved }: { clientId: string; daily: string; cpa: string; mode: "standard" | "volume"; saved: boolean }) {
  const [q, setQ] = useState({ daily, cpa });
  // Wait for typing to pause before asking Kado.
  useEffect(() => {
    const t = setTimeout(() => setQ({ daily, cpa }), 400);
    return () => clearTimeout(t);
  }, [daily, cpa]);
  const { data: p, isFetching } = useQuery({
    queryKey: ["creative-plan-preview", clientId, q.daily, q.cpa],
    queryFn: () => getCreativePlanPreview(clientId, q.daily, q.cpa),
    placeholderData: (prev) => prev,
  });
  if (!p) return <Skeleton className="h-32 w-full" />;
  const chosen = mode === "volume" ? p.volume : p.standard;
  const other = mode === "volume" ? p.standard : p.volume;
  const cadence = (plan: NonNullable<typeof p.standard>, m: "standard" | "volume") => {
    if (plan.weekly) {
      const perWeek = plan.weekly.total;
      return `Every week: ${plan.weekly.slots} angles x ${plan.weekly.adsPerAdset} ads = ${perWeek} new ads a week (about ${Math.round(perWeek * 4.33)} a month)${plan.adsetDailyBudget ? `, ${formatCurrency(plan.adsetDailyBudget)}/day per ad set` : ""}.${m === "volume" ? " Meta picks which ads get the spend; ads it skips are unread, not losers." : ""}`;
    }
    if (plan.tooLow) {
      return `Every 2 weeks: 2 angles x 3 ads = 6 new ads (about 13 a month). Weekly testing needs ${formatCurrency(plan.tooLow.budgetFor2x3Weekly / DAYS_PER_MONTH)}/day.`;
    }
    return "";
  };
  const extraPct = p.metaDailySpend > 0 && p.testDaily ? Math.round((p.testDaily / p.metaDailySpend) * 100) : null;
  return (
    <Card className="px-4 py-3">
      <CardContent className={`flex flex-col gap-1.5 px-0 text-sm ${isFetching ? "opacity-70" : ""}`}>
        <p className="font-medium">{saved ? "Plan" : "Plan with these numbers (not saved yet)"}</p>
        {p.testDaily === null || !chosen ? (
          <p className="text-muted-foreground">No plan yet: needs a target CPA and some Meta spend.</p>
        ) : (
          <>
            <p>
              <span className="font-semibold">{formatCurrency(p.testDaily)}/day</span> test budget ={" "}
              <span className="font-semibold">{formatCurrency(p.testMonthly ?? 0)}/mo</span>
              {p.usingDefault ? " (Kado default: 25% of current spend)" : ""}.
              {extraPct !== null && (
                <span className="text-muted-foreground">
                  {" "}
                  That&apos;s {extraPct}% on top of the {formatCurrency(p.metaDailySpend)}/day Meta spends now ({formatCurrency(p.metaDailySpend + p.testDaily)}/day total).
                </span>
              )}
            </p>
            <p>
              Each ad needs {formatCurrency(chosen.spendPerAd)} to be judged (2x the {formatCurrency(p.targetCpa ?? 0)} target CPA), so{" "}
              <span className="font-semibold">{chosen.adsPerMonth} ads a month</span> can be fully judged
              {mode === "volume" ? `; volume mode launches about ${chosen.launchPerMonth}` : ""}.
            </p>
            {chosen.iterations && (
              <p className="font-medium">
                Iterations:{" "}
                {chosen.iterations.ads > 0
                  ? `${chosen.iterations.ads} ads, ${formatCurrency(chosen.iterations.dailyBudget)}/day, in their own ad set (new hooks on proven ads, same images).`
                  : chosen.iterations.waiting
                    ? "wait this week."
                    : "none due (no proven ads to iterate)."}
              </p>
            )}
            {chosen.iterations && chosen.iterations.wanted > 0 && <p className="text-muted-foreground">{chosen.iterations.reason}</p>}
            <p className="font-medium">
              Unique tests ({mode === "volume" ? "volume" : "standard"}): {cadence(chosen, mode)}
            </p>
            {chosen.angleRule && <p className="text-muted-foreground">{chosen.angleRule.reason}</p>}
            {other && (
              <p className="text-xs text-muted-foreground">
                {mode === "volume" ? "Standard" : "Volume"} would be: {cadence(other, mode === "volume" ? "standard" : "volume")}
              </p>
            )}
          </>
        )}
        {p.notes.map((n) => (
          <p key={n} className="text-xs text-muted-foreground">
            {n}
          </p>
        ))}
      </CardContent>
    </Card>
  );
}

const READINESS: Record<string, { label: string; cls: string }> = {
  ready: { label: "Ready for cost cap", cls: "bg-status-good/15 text-status-good" },
  borderline: { label: "Borderline", cls: "bg-status-warning/15 text-status-warning" },
  not_ready: { label: "Not enough sales yet", cls: "bg-muted text-muted-foreground" },
};

// SCALE bid strategy (2026-12-23): lowest cost, or cost cap once the client
// has the sales volume (api lib/creativeTesting/scaleBidding.ts).
function ScaleBidField({
  draft,
  setDraft,
  cc,
}: {
  draft: Draft;
  setDraft: React.Dispatch<React.SetStateAction<Draft>>;
  cc: CreativeTestingData["costCap"];
}) {
  const isCap = draft.scale_bid_strategy === "cost_cap";
  const r = cc ? READINESS[cc.readiness] : null;
  return (
    <div className="flex flex-col gap-3 sm:col-span-2">
      <Field
        label="SCALE bid strategy"
        hint={
          <>
            Cost cap keeps the average cost per purchase near the cap, so Meta spends less on bad days instead of chasing pricey
            buyers. It needs sales volume: about {cc?.readyAt ?? 35}+ Meta purchases a week.
            {cc && (
              <>
                {" "}
                This client: {cc.purchasesLast7} in the last 7 days.
              </>
            )}
            {cc?.liveScaleStrategy && cc.liveScaleStrategy !== draft.scale_bid_strategy && (
              <> The live SCALE campaign stays on {cc.liveScaleStrategy === "cost_cap" ? "cost cap" : "lowest cost"}: this is used for the next one, or change it in Ads Manager.</>
            )}
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-3">
          <SegmentedToggle
            value={draft.scale_bid_strategy as string}
            onChange={(v) => setDraft((d) => ({ ...d, scale_bid_strategy: v }))}
            options={[
              { value: "lowest_cost", label: "Lowest cost" },
              { value: "cost_cap", label: "Cost cap" },
            ]}
          />
          {r && <Badge className={r.cls}>{r.label}</Badge>}
        </div>
      </Field>
      {isCap && (
        <Field
          label="Cost cap per purchase"
          hint={`Empty: target CPA + 15%${cc?.autoCap ? ` (${formatCurrency(cc.autoCap)} now)` : ""}, so it follows the target. Change it in small steps (10 to 20%), a few days apart.`}
        >
          <Input
            inputMode="decimal"
            value={draft.scale_cost_cap as string}
            onChange={(e) => setDraft((d) => ({ ...d, scale_cost_cap: e.target.value }))}
            placeholder={cc?.autoCap ? String(cc.autoCap) : "Target CPA + 15%"}
          />
        </Field>
      )}
    </div>
  );
}

function SettingsTab({ clientId, data }: { clientId: string; data: CreativeTestingData }) {
  const qc = useQueryClient();
  const canEdit = useCanEdit(clientId);
  const initial = toDraft(data.settings, data.defaults);
  const [draft, setDraft] = useState<Draft>(initial);
  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(draft)) body[k] = typeof v === "string" ? v.trim() : v;
      const daily = String(draft.cold_test_budget).trim();
      body.cold_test_budget = daily === "" ? "" : String(Math.round(Number(daily) * DAYS_PER_MONTH * 100) / 100);
      // Kado's standard tags are the default: don't store a copy of them.
      if (data.defaults && String(draft.url_tags).trim() === data.defaults.url_tags) body.url_tags = "";
      return updateCreativeTestingSettings(clientId, body as Partial<CreativeTestingSettings>);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["creative-testing", clientId] }),
  });
  const set = (k: DraftKey) => (e: React.ChangeEvent<HTMLInputElement>) => setDraft((d) => ({ ...d, [k]: e.target.value }));
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const integrationPixel = data.defaults?.pixel_id ?? null;
  const biz = data.defaults?.business;

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <TestingSwitch clientId={clientId} data={data} canEdit={canEdit === true} />

      <PlanPreview
        clientId={clientId}
        daily={String(draft.cold_test_budget)}
        cpa={String(draft.cold_target_cpa)}
        mode={draft.test_mode as "standard" | "volume"}
        saved={String(draft.cold_test_budget) === initial.cold_test_budget && String(draft.cold_target_cpa) === initial.cold_target_cpa}
      />

      <SettingsCard
        icon={SlidersHorizontal}
        title="Testing rules"
        description="How much to test and what counts as a winner."
        footer={
          <>
            <SaveNote ok={!dirty && save.isSuccess} error={save.error} />
            <Button size="sm" onClick={() => save.mutate()} disabled={!dirty || save.isPending || canEdit !== true}>
              {save.isPending ? "Saving…" : "Save changes"}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-5">
          <Field label="Mode" hint="Standard: every ad gets about 2x target CPA. Volume: about 2x more ads, Meta picks; ads it barely spends on are unread, not losers, and get one more week in the next batch.">
            <SegmentedToggle
              value={draft.test_mode as string}
              onChange={(v) => setDraft((d) => ({ ...d, test_mode: v }))}
              options={[
                { value: "standard", label: "Standard" },
                { value: "volume", label: "Volume" },
              ]}
            />
          </Field>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Test budget per day" hint="On top of current spend. Empty: 25% of the last 3 days' Meta spend.">
              <Input inputMode="decimal" value={draft.cold_test_budget as string} onChange={set("cold_test_budget")} placeholder="Kado default" />
            </Field>
            <Field label="Target CPA (fallback)" hint="Kado uses the real 30-day CPA once there are 30 days of data. This is only used before that.">
              <Input inputMode="decimal" value={draft.cold_target_cpa as string} onChange={set("cold_target_cpa")} placeholder="Kado default" />
            </Field>
            <Field
              label="Target ROAS"
              hint="A winner needs 3+ purchases at target CPA or this ROAS, and must still be hitting it over its last 3 days. Set it above this client's break-even."
            >
              <Input inputMode="decimal" value={draft.target_roas as string} onChange={set("target_roas")} placeholder="e.g. 2.5" />
            </Field>
            <Field label="SCALE starting budget / day" hint="Used once, when Kado makes the SCALE campaign. Empty: the first winner's test budget.">
              <Input inputMode="decimal" value={draft.scale_daily_budget as string} onChange={set("scale_daily_budget")} placeholder="Kado default" />
            </Field>
            <ScaleBidField draft={draft} setDraft={setDraft} cc={data.costCap} />
            <Field
              label="SCALE refresh reminder (days)"
              hint="Once a graduated ad has run this long in SCALE, Kado reminds the team to plan a refresh: new hooks on it, or a new winner. 14 to 28 days."
            >
              <Input inputMode="numeric" value={draft.scale_refresh_days as string} onChange={set("scale_refresh_days")} placeholder="21" />
            </Field>
            <Field
              label="Iterate SCALE ads from ROAS"
              hint="A SCALE ad gets new hooks on its image only if its last 14 days hit this ROAS (or the target ROAS, if higher), along with 3x target CPA of spend, CPA on target, and conversion rate and link CTR at or above this client's median. Purchase-based clients only. Empty: 3.5."
            >
              <Input inputMode="decimal" value={draft.iterate_min_roas as string} onChange={set("iterate_min_roas")} placeholder="3.5" />
            </Field>
          </div>
          {biz && (
            <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3 text-sm">
              <p>
                <span className="font-medium">Business type: {biz.label}.</span>{" "}
                <span className="text-muted-foreground">
                  Ads are judged on {CONV_LABEL[biz.conversion]}
                  {biz.min_days_before_kill > 0 ? `, never killed in their first ${biz.min_days_before_kill} days (conversions come in late)` : ""}, and
                  killed ads are re-checked for late {CONV_LABEL[biz.conversion]} for {biz.recheck_hours} hours. Change the business type in
                  Settings &gt; General.
                </span>
              </p>
              {biz.type !== "ecommerce" && (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Field label="Judge ads on" hint={`Default for ${biz.label}: ${CONV_LABEL[biz.default_conversion]}.`}>
                    <select
                      className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                      value={draft.conversion_event as string}
                      onChange={(e) => setDraft((d) => ({ ...d, conversion_event: e.target.value }))}
                    >
                      <option value="">Default ({CONV_LABEL[biz.default_conversion]})</option>
                      <option value="purchase">Purchases</option>
                      <option value="lead">Leads</option>
                      <option value="schedule">Booked calls</option>
                    </select>
                  </Field>
                  {biz.checks_lead_quality && (
                    <Field
                      label="Good lead tag (GoHighLevel)"
                      hint="The tag GoHighLevel sends Kado when a lead shows, qualifies or books a job. Ads whose leads rarely get it can't be winners."
                    >
                      <Input value={draft.quality_tag as string} onChange={set("quality_tag")} placeholder="e.g. showed" />
                    </Field>
                  )}
                </div>
              )}
            </div>
          )}
          <label className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/20 p-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={draft.auto_pause_kills as boolean}
              onChange={(e) => setDraft((d) => ({ ...d, auto_pause_kills: e.target.checked }))}
            />
            <span>
              <span className="font-medium">Pause losers automatically</span>
              <span className="block text-xs text-muted-foreground">
                Each morning Kado pauses test ads it has judged killed or unread, and ends finished test ad sets. Unchecked, it
                only marks them and you pause by hand. It never touches SCALE.
              </span>
            </span>
          </label>
        </div>
      </SettingsCard>

      <SettingsCard
        icon={Plug}
        title="Meta setup"
        description="Filled in from Integrations where Kado can. Only change these if this client is different."
        footer={
          <>
            <SaveNote ok={!dirty && save.isSuccess} error={save.error} />
            <Button size="sm" onClick={() => save.mutate()} disabled={!dirty || save.isPending || canEdit !== true}>
              {save.isPending ? "Saving…" : "Save changes"}
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field
            label="Meta pixel"
            hint={
              draft.pixel_id
                ? "Using this pixel for test ad sets."
                : integrationPixel
                  ? `Using ${integrationPixel} from Integrations > ${data.defaults?.pixel_from ?? "Facebook Ads"}. Nothing to enter.`
                  : "Add it once in Integrations > Facebook Ads (or here)."
            }
          >
            <Input inputMode="numeric" value={draft.pixel_id as string} onChange={set("pixel_id")} placeholder={integrationPixel ?? "Pixel ID"} />
          </Field>
          <Field
            label="Facebook page"
            hint={draft.page_id ? "The page the ads run from." : "Empty: Kado finds it when the ad account can use one page, and saves it here after the first build."}
          >
            <Input inputMode="numeric" value={draft.page_id as string} onChange={set("page_id")} placeholder="Found automatically" />
          </Field>
          <Field
            label="Instagram account"
            hint={
              draft.instagram_actor_id
                ? "The Instagram account the ads run from."
                : "Empty: Kado uses the one the client's ads already run from. To set it, enter the account's ID from Meta Business settings > Instagram accounts."
            }
          >
            <Input inputMode="numeric" value={draft.instagram_actor_id as string} onChange={set("instagram_actor_id")} placeholder="Found automatically" />
          </Field>
          <Field
            label="Brand code"
            hint={`A short tag for this client in Meta campaign names, e.g. TEST_COLD_${(draft.brand_code as string) || "OKO"}. Empty: the client name.`}
          >
            <Input value={draft.brand_code as string} onChange={set("brand_code")} placeholder="e.g. OKO" />
          </Field>
        </div>
        <div className="mt-4">
          <Field
            label="URL parameters"
            hint="Kado's standard tags, already filled in: ids, so every purchase matches the exact ad. Only change this if the client's tracking needs something extra."
          >
            <Input value={draft.url_tags as string} onChange={set("url_tags")} className="font-mono text-xs" />
          </Field>
        </div>
      </SettingsCard>
    </div>
  );
}

// Your own test campaigns (2026-12-23): built by hand with your own spend,
// judged every morning at 5:20 AM ET with the same rules. Results go to the
// team channel with Graduate and Turn off buttons; Kado changes nothing alone.
function WarmAudiencesCard({ clientId }: { clientId: string }) {
  const canEdit = useCanEdit(clientId) === true;
  const [open, setOpen] = useState(false);
  const [made, setMade] = useState<WarmAudience[] | null>(null);
  const { data, isFetching, error, refetch } = useQuery({
    queryKey: ["warm-audiences", clientId],
    queryFn: () => getWarmAudiences(clientId),
    enabled: open,
  });
  const create = useMutation({
    mutationFn: () => createWarmAudiences(clientId),
    onSuccess: (r) => {
      setMade(r.audiences);
      refetch();
    },
  });
  const rows = made ?? data?.audiences ?? [];
  const missing = (data?.audiences ?? []).filter((a) => !a.metaId && !a.skip).length;
  return (
    <SettingsCard
      title="Warm audiences (for SCALE_WARM)"
      description="Makes the custom audiences SCALE_WARM needs in this client's Meta ad account, named HOT, WARM or EXCLUDE plus what each one is. Kado only makes the ones that aren't there yet and never edits or deletes an audience. You still build the SCALE_WARM campaign by hand."
      footer={
        !open ? (
          <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Check audiences</Button>
        ) : canEdit ? (
          <div className="flex items-center gap-3">
            <Button size="sm" disabled={isFetching || create.isPending || missing === 0} onClick={() => create.mutate()}>
              {create.isPending ? "Making audiences" : missing === 0 ? "All made" : `Create ${missing} warm audience${missing === 1 ? "" : "s"}`}
            </Button>
            {create.error && <span className="text-xs text-destructive">{(create.error as Error).message}</span>}
          </div>
        ) : undefined
      }
    >
      {!open ? (
        <p className="text-sm text-muted-foreground">Kado reads the ad account&apos;s audiences when you check.</p>
      ) : isFetching && !rows.length ? (
        <Skeleton className="h-32 w-full" />
      ) : error ? (
        <p className="text-sm text-destructive">{(error as Error).message}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {rows.map((a) => (
            <li key={a.key} className="flex flex-col gap-1 text-sm">
              <div className="flex items-center gap-2">
                <span className="font-medium">{a.name}</span>
                {a.error ? (
                  <Badge variant="destructive">Failed</Badge>
                ) : a.made ? (
                  <Badge>Made now</Badge>
                ) : a.metaId ? (
                  <Badge variant="secondary">In Meta</Badge>
                ) : a.skip ? (
                  <Badge variant="outline">Skipped</Badge>
                ) : (
                  <Badge variant="outline">Missing</Badge>
                )}
              </div>
              <span className="text-xs text-muted-foreground">{a.error ?? a.skip ?? a.description}</span>
            </li>
          ))}
        </ul>
      )}
    </SettingsCard>
  );
}

function OwnCampaignsTab({ clientId }: { clientId: string }) {
  const canEdit = useCanEdit(clientId) === true;
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ["own-test-campaigns", clientId],
    queryFn: () => getOwnTestCampaigns(clientId),
  });
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const current = useMemo(() => new Set((data?.picked ?? []).map((p) => p.meta_campaign_id)), [data]);
  const chosen = picked ?? current;
  const save = useMutation({
    mutationFn: () => setOwnTestCampaigns(clientId, [...chosen]),
    onSuccess: () => {
      setPicked(null);
      qc.invalidateQueries({ queryKey: ["own-test-campaigns", clientId] });
    },
  });
  if (isLoading) return <Skeleton className="h-48 w-full" />;
  if (error) return <p className="text-sm text-destructive">{(error as Error).message}</p>;
  if (!data) return null;
  const names = new Map<string, string>([
    ...data.picked.map((p) => [p.meta_campaign_id, p.name ?? p.meta_campaign_id] as [string, string]),
    ...data.recent.map((c) => [c.id, c.name ?? c.id] as [string, string]),
  ]);
  const options = [
    ...data.recent,
    ...data.picked.filter((p) => !data.recent.some((c) => c.id === p.meta_campaign_id)).map((p) => ({ id: p.meta_campaign_id, name: p.name, spend: 0, last: "" })),
  ];
  const changed = picked !== null && (picked.size !== current.size || [...picked].some((i) => !current.has(i)));
  const label = (r: string | null, off: string | null, grad: string | null) =>
    grad ? "Graduated" : off ? "Turned off" : r === "winner" ? "Winner" : r === "killed" ? "Loser" : r === "unread" ? "Unread" : r === "watch" ? "Watch" : "Testing";
  return (
    <div className="flex flex-col gap-4">
      <SettingsCard
        title="Your test campaigns"
        description="Campaigns you built yourself, with the spend you picked. Kado judges their ads every morning with the same test rules and posts winners (Graduate) and losers (Turn off) in the team channel. It never changes these campaigns unless someone clicks."
        footer={
          canEdit ? (
            <div className="flex items-center gap-3">
              <Button size="sm" disabled={!changed || save.isPending} onClick={() => save.mutate()}>
                {save.isPending ? "Saving" : "Save"}
              </Button>
              {save.error && <span className="text-xs text-destructive">{(save.error as Error).message}</span>}
            </div>
          ) : undefined
        }
      >
        {options.length === 0 ? (
          <p className="text-sm text-muted-foreground">No Meta campaigns with spend in the last 30 days.</p>
        ) : (
          <div className="flex flex-col gap-2">
            {options.map((c) => (
              <label key={c.id} className="flex items-center gap-3 text-sm">
                <input
                  type="checkbox"
                  disabled={!canEdit}
                  checked={chosen.has(c.id)}
                  onChange={(e) => {
                    const next = new Set(chosen);
                    if (e.target.checked) next.add(c.id);
                    else next.delete(c.id);
                    setPicked(next);
                  }}
                />
                <span className="font-medium">{c.name ?? c.id}</span>
                {c.last && (
                  <span className="text-xs text-muted-foreground">
                    {formatCurrency(c.spend)} in 30 days · last spend {c.last}
                  </span>
                )}
              </label>
            ))}
          </div>
        )}
      </SettingsCard>
      <Card className="px-0 py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Ad</TableHead>
              <TableHead>Campaign</TableHead>
              <TableHead>Result</TableHead>
              <TableHead>Why</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.ads.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="text-center text-sm text-muted-foreground">
                  No results yet. An ad gets a result once it has spent about 2x the target CPA (or 7 days pass).
                </TableCell>
              </TableRow>
            )}
            {data.ads.map((a) => (
              <TableRow key={a.id}>
                <TableCell className="font-medium">{a.ad_name ?? a.meta_ad_id}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{names.get(a.meta_campaign_id) ?? a.meta_campaign_id}</TableCell>
                <TableCell>
                  <Badge variant="outline">{label(a.result, a.turned_off_at, a.graduated_at)}</Badge>
                </TableCell>
                <TableCell className="max-w-md text-xs text-muted-foreground">{a.graduated_to ? `Into ${a.graduated_to}. ` : ""}{a.result_reason}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}

export function CreativeTestingClient({ clientId }: { clientId: string }) {
  const [tab, setTab] = useState<Tab>("tests");
  const { data, isLoading, error } = useQuery({
    queryKey: ["creative-testing", clientId],
    queryFn: () => getCreativeTesting(clientId),
  });

  const counts = useMemo(() => {
    const ads = data?.ads ?? [];
    return {
      live: (data?.adsets ?? []).filter((s) => s.kind === "test" && s.status === "live").length,
      winners: ads.filter((a) => a.result === "winner").length,
      graduated: ads.filter((a) => a.graduated_to).length,
      waiting: (data?.adsets ?? []).filter((s) => s.status === "pending_approval").length,
    };
  }, [data]);

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <ClientKicker clientId={clientId} />
          <h1 className="text-lg font-semibold">Creative Testing</h1>
          <p className="mt-0.5 max-w-2xl text-xs text-muted-foreground">
            Weekly static ad tests: approved in Slack, built by Kado in the TEST campaign, judged every morning. Winners
            graduate into SCALE from their Slack post.
          </p>
        </div>
        <SegmentedToggle value={tab} onChange={(v) => setTab(v as Tab)} options={TABS} />
      </div>

      {data && (
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge variant="outline">{data.settings.enabled ? "On" : "Off"}</Badge>
          <Badge variant="outline">{data.settings.test_mode === "volume" ? "Volume mode" : "Standard mode"}</Badge>
          <Badge variant="outline">{counts.live} live ad sets</Badge>
          <Badge variant="outline">{counts.waiting} waiting for approval</Badge>
          <Badge variant="outline">{counts.winners} winners</Badge>
          <Badge variant="outline">{counts.graduated} graduated</Badge>
        </div>
      )}

      {isLoading && <Skeleton className="h-48 w-full" />}
      {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
      {data && tab === "tests" && <TestsTab data={data} />}
      {tab === "scoring" && <ScoringTab clientId={clientId} />}
      {tab === "own" && <OwnCampaignsTab clientId={clientId} />}
      {data && tab === "angles" && <AnglesTab data={data} />}
      {data && tab === "elements" && <ElementsTab data={data} />}
      {data && tab === "settings" && <SettingsTab key={JSON.stringify([data.settings, data.defaults])} clientId={clientId} data={data} />}
      {tab === "settings" && <AdHealthCard clientId={clientId} />}
      {tab === "settings" && <WarmAudiencesCard clientId={clientId} />}
    </div>
  );
}
