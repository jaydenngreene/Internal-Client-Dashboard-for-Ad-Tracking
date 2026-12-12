"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { ArrowRight, ClipboardCheck, X } from "lucide-react";
import { getClientSetup, recheckClientSetup, setClientSetupItem, type ClientSetup, type SetupItem } from "@/lib/api";
import { useCanEdit, useClientRole } from "@/lib/use-can-edit";
import { Button } from "@/components/ui/button";

/** Where in Kado each item gets fixed. Items done outside Kado (client access, calls) have none. */
const ITEM_LINK: Record<string, (clientId: string) => string> = {
  ica_questionnaire: (id) => `/clients/${id}/ica`,
  meta_connected: (id) => `/clients/${id}/settings?tab=integrations&focus=integration-facebook-ads`,
  meta_spend: (id) => `/clients/${id}/settings?tab=integrations&focus=integration-facebook-ads`,
  shopify_connected: (id) => `/clients/${id}/settings?tab=integrations&focus=integration-shopify`,
  shopify_app: (id) => `/clients/${id}/settings?tab=integrations&focus=integration-shopify`,
  kado_pixel: (id) => `/clients/${id}/settings?tab=tracking`,
  klaviyo_connected: (id) => `/clients/${id}/settings?tab=integrations&focus=integration-klaviyo`,
  slack_team: (id) => `/clients/${id}/settings?tab=sharing&focus=slack-channels`,
  slack_client: (id) => `/clients/${id}/settings?tab=sharing&focus=slack-channels`,
  start_date: (id) => `/clients/${id}/settings?tab=general&focus=profile`,
  targets: (id) => `/clients/${id}/settings?tab=general&focus=goals`,
};

const GROUPS: SetupItem["group"][] = ["Kickoff", "Access", "Kado", "Agents"];
const GROUP_LABEL: Record<SetupItem["group"], string> = {
  Kickoff: "Kickoff",
  Access: "Access from the client",
  Kado: "Kado connections (checked automatically)",
  Agents: "Overnight agents",
};

/**
 * "Setup: N left" to-do on every client page (2026-12-11). Stays until every
 * item is done or marked not needed. Kado ticks connection items itself;
 * people tick the rest (media buyers, account leads, admins and the owner).
 * Owner-only items (the gcg-agents rules step) are Jayden's alone: everyone
 * else sees them read-only with a "Jayden only" badge.
 *
 * Slack (2026-12-11): the same items are a checklist in #client-<brand> and
 * #gcg-<brand>. When the client ticks one there it shows here as "Client says
 * done, check it" until someone confirms it or sends it back (which tells the
 * client in their Slack thread). Ticks here update both Slack lists.
 */
export function SetupChecklist({ clientId }: { clientId: string }) {
  const qc = useQueryClient();
  const canEdit = useCanEdit(clientId);
  const isOwner = useClientRole(clientId) === "owner";
  const [open, setOpen] = useState(false);
  const key = ["client-setup", clientId];
  const { data } = useQuery({ queryKey: key, queryFn: () => getClientSetup(clientId) });
  const onData = (d: ClientSetup) => qc.setQueryData(key, d);
  const recheck = useMutation({ mutationFn: () => recheckClientSetup(clientId), onSuccess: onData });
  const tick = useMutation({
    mutationFn: ({ item, status }: { item: string; status: "done" | "not_needed" | "todo" }) => setClientSetupItem(clientId, item, status),
    onSuccess: onData,
  });

  if (!data || data.left === 0) return null;
  const done = data.total - data.left;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="fixed bottom-5 right-5 z-40 flex items-center gap-2 rounded-full border bg-background px-4 py-2 text-sm font-medium shadow-lg hover:bg-muted"
      >
        <ClipboardCheck className="h-4 w-4" />
        Setup: {data.left} left
        <span className="text-xs text-muted-foreground">
          ({done}/{data.total})
        </span>
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/30" onClick={() => setOpen(false)}>
          <aside
            className="flex h-full w-full max-w-md flex-col overflow-y-auto bg-background p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
            aria-label="Client setup checklist"
          >
            <div className="mb-1 flex items-start justify-between gap-2">
              <div>
                <p className="text-lg font-semibold">Client setup</p>
                <p className="text-sm text-muted-foreground">
                  {data.left} of {data.total} left. This stays until everything is done.
                </p>
              </div>
              <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="rounded p-1 hover:bg-muted">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mb-4 h-2 overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-status-good" style={{ width: `${Math.round((done / Math.max(1, data.total)) * 100)}%` }} />
            </div>

            {GROUPS.map((g) => {
              const items = data.items.filter((i) => i.group === g);
              return (
                <section key={g} className="mb-4">
                  <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">{GROUP_LABEL[g]}</p>
                  <ul className="flex flex-col gap-2">
                    {items.map((i) => {
                      const canTick = i.ownerOnly ? isOwner : canEdit;
                      return (
                      <li key={i.key} className="rounded-md border px-3 py-2 text-sm">
                        <div className="flex items-start gap-2">
                          {i.kind === "manual" ? (
                            <input
                              type="checkbox"
                              className="mt-1"
                              checked={i.status === "done"}
                              ref={(el) => {
                                if (el) el.indeterminate = i.status === "client_done";
                              }}
                              disabled={!canTick || tick.isPending || i.status === "not_needed"}
                              onChange={(e) => tick.mutate({ item: i.key, status: e.target.checked ? "done" : "todo" })}
                              aria-label={i.label}
                            />
                          ) : (
                            <span
                              className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${
                                i.status === "done" ? "bg-status-good" : i.status === "not_yet" ? "bg-muted-foreground/40" : "bg-status-critical"
                              }`}
                              aria-hidden
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            {ITEM_LINK[i.key] && i.status !== "done" && i.status !== "not_needed" ? (
                              <Link
                                href={ITEM_LINK[i.key](clientId)}
                                onClick={() => setOpen(false)}
                                className="group inline-flex items-start gap-1 font-medium text-primary hover:underline"
                              >
                                {i.label}
                                <ArrowRight className="mt-0.5 size-3.5 shrink-0 transition-transform group-hover:translate-x-0.5" />
                              </Link>
                            ) : (
                              <p className={i.status === "done" || i.status === "not_needed" ? "text-muted-foreground line-through" : ""}>{i.label}</p>
                            )}
                            {i.ownerOnly && !isOwner && (
                              <span className="mt-1 inline-block rounded-full border px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                                Jayden only
                              </span>
                            )}
                            {i.kind === "auto" && i.detail && (
                              <p className="text-xs text-muted-foreground">
                                {i.status === "not_yet" ? "Doesn't apply yet: " : ""}
                                {i.detail}
                              </p>
                            )}
                            {i.status === "client_done" && (
                              <div className="mt-1 rounded border border-status-warning/40 bg-status-warning/10 px-2 py-1.5 text-xs">
                                <p className="font-medium">Client says done, check it</p>
                                {i.doneBy && <p className="text-muted-foreground">Ticked in Slack by {i.doneBy}</p>}
                                {canTick && (
                                  <div className="mt-1.5 flex gap-2">
                                    <Button size="sm" variant="outline" className="h-7" disabled={tick.isPending} onClick={() => tick.mutate({ item: i.key, status: "done" })}>
                                      Confirm
                                    </Button>
                                    <Button size="sm" variant="ghost" className="h-7" disabled={tick.isPending} onClick={() => tick.mutate({ item: i.key, status: "todo" })}>
                                      Not yet (tell the client)
                                    </Button>
                                  </div>
                                )}
                              </div>
                            )}
                            {i.status === "todo" && (
                              <p className="text-xs text-muted-foreground">
                                {i.fix}
                                {i.owner ? ` Needs ${i.owner}.` : ""}
                              </p>
                            )}
                            {i.doneBy && i.status !== "client_done" && (
                              <p className="text-xs text-muted-foreground">
                                {i.status === "not_needed" ? "Marked not needed" : "Done"} by {i.doneBy}
                              </p>
                            )}
                          </div>
                          {i.kind === "manual" && i.canSkip && canTick && i.status !== "done" && (
                            <button
                              type="button"
                              className="shrink-0 text-xs text-muted-foreground underline"
                              disabled={tick.isPending}
                              onClick={() => tick.mutate({ item: i.key, status: i.status === "not_needed" ? "todo" : "not_needed" })}
                            >
                              {i.status === "not_needed" ? "Undo" : "Not needed"}
                            </button>
                          )}
                        </div>
                      </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}

            {canEdit && (
              <Button variant="outline" size="sm" onClick={() => recheck.mutate()} disabled={recheck.isPending}>
                {recheck.isPending ? "Checking connections…" : "Recheck connections now"}
              </Button>
            )}
            {(tick.isError || recheck.isError) && (
              <p className="mt-2 text-xs text-destructive">{((tick.error ?? recheck.error) as Error).message}</p>
            )}
          </aside>
        </div>
      )}
    </>
  );
}
