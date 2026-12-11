"use client";

import { useCanEdit } from "@/lib/use-can-edit";
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  getCreativeTesting,
  getCreativePlanPreview,
  updateCreativeTestingSettings,
  CreativeTestAd,
  CreativeTestingData,
  CreativeTestingSettings,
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

// Creative Testing (2026-12-11). The agent writes weekly test batches, the
// team approves each ad set in Slack, Kado builds it in Meta, judges every ad
// each morning and posts winners with a Graduate button. This page shows all
// of it, plus the client's creative testing settings. Approve and Graduate
// stay in Slack so there's one place to decide.

type Tab = "tests" | "angles" | "elements" | "settings";
const TABS: { value: Tab; label: string }[] = [
  { value: "tests", label: "Tests" },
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
                    {s.angle ?? "No angle"} · launches {s.launch_date}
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
                      <div className="flex items-center gap-1">
                        <ResultBadge ad={a} />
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

type Draft = Record<keyof CreativeTestingSettings, string | boolean>;
const toDraft = (s: CreativeTestingSettings): Draft => ({
  enabled: s.enabled,
  auto_pause_kills: s.auto_pause_kills,
  test_mode: s.test_mode,
  brand_code: s.brand_code ?? "",
  // Entered per day; Kado stores the month (x 30.4 days).
  cold_test_budget: s.cold_test_budget === null ? "" : String(Math.round((s.cold_test_budget / DAYS_PER_MONTH) * 100) / 100),
  cold_target_cpa: s.cold_target_cpa?.toString() ?? "",
  target_roas: s.target_roas?.toString() ?? "",
  pixel_id: s.pixel_id ?? "",
  page_id: s.page_id ?? "",
  url_tags: s.url_tags ?? "",
  scale_daily_budget: s.scale_daily_budget?.toString() ?? "",
});

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

const DAYS_PER_MONTH = 30.4;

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
            <p className="font-medium">
              {mode === "volume" ? "Volume" : "Standard"}: {cadence(chosen, mode)}
            </p>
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

function SettingsTab({ clientId, data }: { clientId: string; data: CreativeTestingData }) {
  const qc = useQueryClient();
  const canEdit = useCanEdit(clientId);
  const [draft, setDraft] = useState<Draft>(() => toDraft(data.settings));
  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(draft)) body[k] = typeof v === "string" ? v.trim() : v;
      const daily = String(draft.cold_test_budget).trim();
      body.cold_test_budget = daily === "" ? "" : String(Math.round(Number(daily) * DAYS_PER_MONTH * 100) / 100);
      return updateCreativeTestingSettings(clientId, body as Partial<CreativeTestingSettings>);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["creative-testing", clientId] }),
  });
  const set = (k: keyof Draft) => (e: React.ChangeEvent<HTMLInputElement>) => setDraft((d) => ({ ...d, [k]: e.target.value }));

  return (
    <div className="flex max-w-2xl flex-col gap-5">
      <PlanPreview
        clientId={clientId}
        daily={String(draft.cold_test_budget)}
        cpa={String(draft.cold_target_cpa)}
        mode={draft.test_mode as "standard" | "volume"}
        saved={String(draft.cold_test_budget) === toDraft(data.settings).cold_test_budget && String(draft.cold_target_cpa) === toDraft(data.settings).cold_target_cpa}
      />

      <div className="flex flex-wrap gap-6">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={draft.enabled as boolean} onChange={(e) => setDraft((d) => ({ ...d, enabled: e.target.checked }))} />
          Creative testing on
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={draft.auto_pause_kills as boolean}
            onChange={(e) => setDraft((d) => ({ ...d, auto_pause_kills: e.target.checked }))}
          />
          Kado pauses killed and unread test ads
        </label>
      </div>

      <Field label="Mode" hint="Standard: every ad gets about 2x target CPA. Volume: about 2x more ads, Meta picks; under-spent ads are unread, not losers.">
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
        <Field label="Target CPA (fallback)" hint="Kado uses the real 30-day CPA once there are 30 days of data. This number is only used before that.">
          <Input inputMode="decimal" value={draft.cold_target_cpa as string} onChange={set("cold_target_cpa")} placeholder="Kado default" />
        </Field>
        <Field label="Target ROAS" hint="A winner hits target CPA or this ROAS, with 2+ purchases.">
          <Input inputMode="decimal" value={draft.target_roas as string} onChange={set("target_roas")} />
        </Field>
        <Field label="SCALE starting budget / day" hint="Used once, when Kado makes the SCALE campaign. Empty: the first winner's test budget.">
          <Input inputMode="decimal" value={draft.scale_daily_budget as string} onChange={set("scale_daily_budget")} />
        </Field>
        <Field label="Brand code" hint="In campaign names: TEST_COLD_<code>, SCALE_COLD_<code>.">
          <Input value={draft.brand_code as string} onChange={set("brand_code")} />
        </Field>
        <Field label="Meta pixel id" hint="Purchases are optimized on this pixel.">
          <Input inputMode="numeric" value={draft.pixel_id as string} onChange={set("pixel_id")} />
        </Field>
        <Field label="Facebook page id" hint="Empty: Kado finds it if the ad account has one page.">
          <Input inputMode="numeric" value={draft.page_id as string} onChange={set("page_id")} />
        </Field>
      </div>
      <Field label="URL parameters" hint="Empty: Kado's standard tags (ids, so purchases match exactly).">
        <Input value={draft.url_tags as string} onChange={set("url_tags")} className="font-mono text-xs" placeholder="utm_source=facebook&utm_medium=paid&..." />
      </Field>

      <div className="flex items-center gap-3">
        <Button onClick={() => save.mutate()} disabled={save.isPending || canEdit !== true}>
          {save.isPending ? "Saving…" : "Save settings"}
        </Button>
        {save.isSuccess && <span className="text-sm text-status-good">Saved</span>}
        {save.isError && <span className="text-sm text-destructive">{(save.error as Error).message}</span>}
      </div>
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
      {data && tab === "angles" && <AnglesTab data={data} />}
      {data && tab === "elements" && <ElementsTab data={data} />}
      {data && tab === "settings" && <SettingsTab key={JSON.stringify(data.settings)} clientId={clientId} data={data} />}
    </div>
  );
}
