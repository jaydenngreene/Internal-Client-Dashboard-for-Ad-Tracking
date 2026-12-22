"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BudgetChangeError, BudgetChangeResult, BudgetList, BudgetOwner, changeBudget, getBudgets } from "@/lib/budgets-api";
import { confirmText, lastChangedText, money, parseCustom, ruleWarnings, STEPS, stepped, tone, type BudgetRules } from "@/lib/budgets";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

// Change Meta budgets from the dashboard (2026-12-21, Jayden). One row per
// budget: the campaign when it runs CBO, otherwise each ad set under its
// campaign. Each row says how long ago that budget last changed (in Kado or
// Ads Manager): red under 48 hours, amber until the 72-hour cooldown ends.
// +10% +20% -10% -20% and Custom ask first ("Raise X from $50.00 to
// $55.00/day?"). Inside the cooldown or past 20%, the confirm shows why and
// offers "Change anyway". The API re-reads the live budget and checks again;
// media buyers and up only.

const TONE_TEXT = { critical: "text-status-critical", warning: "text-status-warning", ok: "text-muted-foreground" } as const;

type Choice = { after: number; body: { mode: "pct"; pct: number } | { mode: "amount"; daily: number } };

/** One budget with its buttons. Also used on a campaign's page (its CBO budget, or each ad set's). */
export function BudgetRow({ clientId, owner, currency, rules, depth, subtitle }: {
  clientId: string;
  owner: BudgetOwner;
  currency: string;
  rules: BudgetRules;
  depth: number;
  subtitle: string;
}) {
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState<Choice | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [customText, setCustomText] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);
  const [done, setDone] = useState<BudgetChangeResult | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const daily = owner.daily;

  const mutation = useMutation({
    mutationFn: (override: boolean) =>
      changeBudget(clientId, { objectId: owner.objectId, level: owner.level, expected: daily ?? 0, override, ...choice!.body }),
    onSuccess: (r) => {
      setDone(r);
      setChoice(null);
      setCustomOpen(false);
      setCustomText("");
      queryClient.invalidateQueries({ queryKey: ["budgets", clientId] });
    },
    onError: (e) => {
      // The budget moved since the page loaded: show the new number first.
      if (e instanceof BudgetChangeError && e.reason === "stale") {
        setNotice(e.message);
        setChoice(null);
        queryClient.invalidateQueries({ queryKey: ["budgets", clientId] });
      }
    },
  });
  const err = mutation.error instanceof BudgetChangeError ? mutation.error : (mutation.error as Error | null);
  const overridable = err instanceof BudgetChangeError && err.overridable;

  const pick = (c: Choice) => {
    mutation.reset();
    setDone(null);
    setNotice(null);
    setChoice(c);
  };
  const cancel = () => {
    setChoice(null);
    mutation.reset();
  };
  const applyCustom = () => {
    if (daily === null) return;
    const p = parseCustom(customText, daily);
    if (!p.ok) return setCustomError(p.message);
    setCustomError(null);
    pick({ after: p.value, body: { mode: "amount", daily: p.value } });
  };

  const warnings = choice ? ruleWarnings(owner, choice.after, rules) : [];
  const t = tone(owner);
  const editable = daily !== null && !owner.lifetime;

  return (
    <div className="flex flex-col gap-2 border-b border-border py-3 last:border-b-0" style={{ paddingLeft: depth * 20 }}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium" title={owner.name}>{owner.name}</p>
          <p className="text-xs text-muted-foreground">{subtitle}</p>
          <p className={cn("mt-1 text-xs", t === "ok" ? "text-muted-foreground" : cn("font-medium", TONE_TEXT[t]))}>
            {lastChangedText(owner)}
          </p>
          {owner.cooldown.label && <p className={cn("text-xs", TONE_TEXT[t])}>{owner.cooldown.label}</p>}
        </div>
        <div className="shrink-0 text-left sm:text-right">
          {daily !== null ? (
            <p className="text-lg font-semibold tabular-nums">{money(daily, currency)}<span className="text-sm font-normal text-muted-foreground">/day</span></p>
          ) : (
            <p className="text-sm text-muted-foreground">{owner.lifetime ? "Lifetime budget" : "No daily budget"}</p>
          )}
        </div>
      </div>

      {owner.lifetime && <p className="text-xs text-muted-foreground">Lifetime budgets can&apos;t be changed here. Change it in Ads Manager.</p>}

      {editable && !choice && (
        <div className="flex flex-wrap items-center gap-1.5">
          {STEPS.map((pct) => {
            const after = stepped(daily, pct);
            return (
              <Button
                key={pct}
                size="xs"
                variant="outline"
                disabled={after < 1}
                title={`${pct > 0 ? "Raise" : "Lower"} to ${money(after, currency)}/day`}
                onClick={() => pick({ after, body: { mode: "pct", pct } })}
              >
                {pct > 0 ? `+${pct}%` : `${pct}%`}
                <span className="text-muted-foreground tabular-nums">{money(after, currency)}</span>
              </Button>
            );
          })}
          {customOpen ? (
            <span className="flex items-center gap-1.5">
              <Input
                autoFocus
                inputMode="decimal"
                placeholder={`New daily budget (${currency})`}
                value={customText}
                onChange={(e) => setCustomText(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && applyCustom()}
                className="h-6 w-44 text-xs"
              />
              <Button size="xs" onClick={applyCustom}>Next</Button>
              <Button size="xs" variant="ghost" onClick={() => { setCustomOpen(false); setCustomError(null); }}>Cancel</Button>
            </span>
          ) : (
            <Button size="xs" variant="outline" onClick={() => { setDone(null); setCustomOpen(true); }}>Custom</Button>
          )}
        </div>
      )}
      {customError && <p className="text-xs text-status-critical">{customError}</p>}

      {editable && choice && (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-2.5">
          <p className="text-sm">{confirmText(owner.name, daily, choice.after, currency)}</p>
          {warnings.map((w) => (
            <p key={w} className="text-xs font-medium text-status-warning">{w}</p>
          ))}
          {err && <p className={cn("text-xs", overridable ? "font-medium text-status-warning" : "text-status-critical")}>{err.message}</p>}
          <div className="flex flex-wrap items-center gap-2">
            {warnings.length > 0 || overridable ? (
              <Button size="xs" variant="destructive" disabled={mutation.isPending} onClick={() => mutation.mutate(true)}>
                {mutation.isPending ? "Saving..." : "Change anyway"}
              </Button>
            ) : (
              <Button size="xs" disabled={mutation.isPending} onClick={() => mutation.mutate(false)}>
                {mutation.isPending ? "Saving..." : "Yes, change it"}
              </Button>
            )}
            <Button size="xs" variant="ghost" disabled={mutation.isPending} onClick={cancel}>Cancel</Button>
          </div>
        </div>
      )}

      {notice && <p className="text-xs font-medium text-status-warning">{notice}</p>}

      {done && (
        <p className="text-xs text-status-good">
          {`${done.changedBy} changed it from ${money(done.before, done.currency)} to ${money(done.after, done.currency)}/day on ${done.atLabel}.`}
          {done.notes.length > 0 && ` Noted in the change log: ${done.notes.join(", ").toLowerCase()}.`}
        </p>
      )}
    </div>
  );
}

function Rows({ clientId, data }: { clientId: string; data: BudgetList }) {
  const { currency, rules } = data;
  return (
    <div className="flex flex-col">
      {data.campaigns.map((c) =>
        c.cbo && c.owner ? (
          <BudgetRow
            key={c.id}
            clientId={clientId}
            owner={c.owner}
            currency={currency}
            rules={rules}
            depth={0}
            subtitle={`Campaign budget (CBO), shared by ${c.adsetCount} ad set${c.adsetCount === 1 ? "" : "s"}`}
          />
        ) : (
          <div key={c.id} className="border-b border-border py-2 last:border-b-0">
            <p className="truncate text-sm font-medium" title={c.name}>{c.name}</p>
            <p className="text-xs text-muted-foreground">Ad set budgets (no campaign budget)</p>
            {c.adsets.length === 0 && <p className="pl-5 pt-1 text-xs text-muted-foreground">No active ad sets.</p>}
            {c.adsets.map((a) => (
              <BudgetRow key={a.objectId} clientId={clientId} owner={a} currency={currency} rules={rules} depth={1} subtitle="Ad set budget" />
            ))}
          </div>
        ),
      )}
    </div>
  );
}

export function BudgetsCard({ clientId }: { clientId: string }) {
  const [shown, setShown] = useState(false);
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["budgets", clientId],
    queryFn: () => getBudgets(clientId),
    enabled: shown,
  });
  const hours = data?.rules.cooldownHours ?? 72;
  const maxPct = Math.round((data?.rules.maxChangePct ?? 0.2) * 100);

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <div>
          <CardTitle>Budgets</CardTitle>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {`Daily budgets of active campaigns (CBO) and ad sets, live from Meta. Leave a budget alone for ${hours} hours after a change, and move it at most ${maxPct}% at a time. Red: changed under 48 hours ago. Amber: still inside the ${hours} hours.`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {shown && (
            <Button size="sm" variant="ghost" disabled={isFetching} onClick={() => refetch()}>
              {isFetching ? "Loading..." : "Refresh"}
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => setShown((s) => !s)}>
            {shown ? "Hide" : "Show"}
          </Button>
        </div>
      </CardHeader>
      {shown && (
        <CardContent className="flex flex-col gap-3">
          {isLoading && <Skeleton className="h-40 w-full" />}
          {isError && <p className="text-sm text-status-critical">{(error as Error).message}</p>}
          {data && !data.connected && <p className="text-sm text-muted-foreground">Meta isn&apos;t connected for this client.</p>}
          {data?.connected && data.currency !== data.baseCurrency && (
            <p className="text-xs text-muted-foreground">{`Amounts are in ${data.currency}, the ad account's currency.`}</p>
          )}
          {data?.connected && data.campaigns.length === 0 && <p className="text-sm text-muted-foreground">No active campaigns.</p>}
          {data?.connected && <Rows clientId={clientId} data={data} />}
        </CardContent>
      )}
    </Card>
  );
}
