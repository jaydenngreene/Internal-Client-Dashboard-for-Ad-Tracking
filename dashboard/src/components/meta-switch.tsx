"use client";

import { useState, type MouseEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getMetaObjects, setMetaStatus, MetaLevel, MetaObject, MetaOnOff } from "@/lib/api";
import { deliveryNote } from "@/lib/meta-switches";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

// One on/off switch for a Meta campaign, ad set or ad (2026-12-17). Used by
// the "Turn on or off" card and inline on the Campaigns pages. Asks once
// before changing anything in Meta; the API checks the role (media buyer and up)
// and posts the change-log line.

export const LEVEL_LABEL: Record<MetaLevel, string> = { campaign: "campaign", adset: "ad set", ad: "ad" };

/** The live Meta tree for a client. Shared cache with the card, so one load
 *  serves every switch on the page. */
export function useMetaTree(clientId: string, enabled = true) {
  return useQuery({
    queryKey: ["meta-objects", clientId],
    queryFn: () => getMetaObjects(clientId),
    enabled,
    staleTime: 60_000,
  });
}

// Rows and cards around a switch are often clickable themselves; a click on
// the switch must not open them too.
const stop = (e: MouseEvent) => e.stopPropagation();

export function MetaSwitch({
  clientId,
  level,
  obj,
  showNote = true,
  className,
}: {
  clientId: string;
  level: MetaLevel;
  obj: MetaObject;
  showNote?: boolean;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const on = obj.status === "ACTIVE";
  const next: MetaOnOff = on ? "PAUSED" : "ACTIVE";
  const mutation = useMutation({
    mutationFn: () => setMetaStatus(clientId, obj.id, level, next),
    onSuccess: () => {
      setAsking(false);
      queryClient.invalidateQueries({ queryKey: ["meta-objects", clientId] });
    },
  });
  const note = showNote ? deliveryNote(obj) : null;

  return (
    <div className={cn("flex flex-col items-end gap-1", className)} onClick={stop} onKeyDown={(e) => e.stopPropagation()}>
      <div className="flex items-center gap-2">
        {asking ? (
          <>
            <span className="text-xs whitespace-nowrap">{on ? `Turn this ${LEVEL_LABEL[level]} off?` : `Turn this ${LEVEL_LABEL[level]} on?`}</span>
            <Button size="xs" variant={on ? "destructive" : "default"} disabled={mutation.isPending} onClick={() => mutation.mutate()}>
              {mutation.isPending ? "Saving..." : on ? "Yes, turn off" : "Yes, turn on"}
            </Button>
            <Button size="xs" variant="ghost" disabled={mutation.isPending} onClick={() => { setAsking(false); mutation.reset(); }}>
              Cancel
            </Button>
          </>
        ) : (
          <>
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap">
              <span className={cn("size-2 shrink-0 rounded-full", on ? "bg-status-good" : "bg-muted-foreground/40")} aria-hidden />
              {on ? "On" : "Off"}
            </span>
            <Button
              size="xs"
              variant="outline"
              onClick={() => setAsking(true)}
              aria-label={`${on ? "Turn off" : "Turn on"} ${LEVEL_LABEL[level]} ${obj.name}`}
            >
              {on ? "Turn off" : "Turn on"}
            </Button>
          </>
        )}
      </div>
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
      {mutation.isError && <p className="max-w-64 text-right text-xs text-status-critical">{(mutation.error as Error).message}</p>}
    </div>
  );
}
