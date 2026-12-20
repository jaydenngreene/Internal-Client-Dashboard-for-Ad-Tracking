"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import { getMetaObjects, MetaLevel, MetaObject } from "@/lib/api";
import { LEVEL_LABEL, MetaSwitch } from "@/components/meta-switch";
import { deliveryNote, filterTree } from "@/lib/meta-switches";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";

// Turn campaigns, ad sets and ads on or off in Meta (2026-12-17). Read live
// from Meta when opened. Each switch asks once ("Turn off?" / "Turn on?")
// before anything changes; media buyers and up only (the API checks).


function Row({ clientId, level, obj, depth, open, onToggleOpen, childCount }: {
  clientId: string;
  level: MetaLevel;
  obj: MetaObject;
  depth: number;
  open?: boolean;
  onToggleOpen?: () => void;
  childCount?: number;
}) {
  const note = deliveryNote(obj);
  return (
    <div className="flex flex-col gap-1 border-b border-border py-2 last:border-b-0" style={{ paddingLeft: depth * 20 }}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          {onToggleOpen ? (
            <button
              type="button"
              onClick={onToggleOpen}
              className="text-muted-foreground hover:text-foreground"
              aria-label={open ? `Hide what's in this ${LEVEL_LABEL[level]}` : `Show what's in this ${LEVEL_LABEL[level]}`}
            >
              {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
            </button>
          ) : (
            <span className="inline-block w-4" />
          )}
          <span className="truncate text-sm" title={obj.name}>{obj.name}</span>
          {childCount !== undefined && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {`${childCount} ${level === "campaign" ? "ad set" : "ad"}${childCount === 1 ? "" : "s"}`}
            </span>
          )}
        </div>
        <MetaSwitch clientId={clientId} level={level} obj={obj} showNote={false} className="shrink-0" />
      </div>
      {note && <p className="pl-6 text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

export function MetaSwitchesCard({ clientId }: { clientId: string }) {
  const [shown, setShown] = useState(false);
  const [query, setQuery] = useState("");
  const [showOff, setShowOff] = useState(false);
  const [openIds, setOpenIds] = useState<Set<string>>(new Set());
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["meta-objects", clientId],
    queryFn: () => getMetaObjects(clientId),
    enabled: shown,
  });
  const tree = useMemo(() => filterTree(data?.campaigns ?? [], query, showOff), [data, query, showOff]);
  const toggle = (id: string) =>
    setOpenIds((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const searching = query.trim().length > 0;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <div>
          <CardTitle>Turn on or off</CardTitle>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Campaigns, ad sets and ads, live from Meta. Each change asks first, then posts a line in the team channel.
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
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Input placeholder="Search campaigns, ad sets and ads" value={query} onChange={(e) => setQuery(e.target.value)} className="sm:max-w-sm" />
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input type="checkbox" checked={showOff} onChange={(e) => setShowOff(e.target.checked)} />
              Show ones that are off
            </label>
          </div>
          {isLoading && <Skeleton className="h-40 w-full" />}
          {isError && <p className="text-sm text-status-critical">{(error as Error).message}</p>}
          {data && !data.connected && <p className="text-sm text-muted-foreground">Meta isn&apos;t connected for this client.</p>}
          {data?.connected && tree.length === 0 && (
            <p className="text-sm text-muted-foreground">{searching ? "Nothing matches that search." : showOff ? "No campaigns in this ad account." : "Nothing is on. Tick \"Show ones that are off\" to turn something on."}</p>
          )}
          <div className="flex flex-col">
            {tree.map((c) => {
              const cOpen = searching || openIds.has(c.id);
              return (
                <div key={c.id}>
                  <Row clientId={clientId} level="campaign" obj={c} depth={0} open={cOpen} onToggleOpen={() => toggle(c.id)} childCount={c.adsets.length} />
                  {cOpen &&
                    c.adsets.map((s) => {
                      const sOpen = searching || openIds.has(s.id);
                      return (
                        <div key={s.id}>
                          <Row clientId={clientId} level="adset" obj={s} depth={1} open={sOpen} onToggleOpen={() => toggle(s.id)} childCount={s.ads.length} />
                          {sOpen && s.ads.map((a) => <Row key={a.id} clientId={clientId} level="ad" obj={a} depth={2} />)}
                        </div>
                      );
                    })}
                </div>
              );
            })}
          </div>
        </CardContent>
      )}
    </Card>
  );
}
