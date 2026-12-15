"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Coins } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SaveNote, SettingRow, SettingsCard, SettingsRows } from "@/components/settings-ui";
import { getClientCosts, getInternalProfit, updateClientCosts, type AgencyFeeType } from "@/lib/costs-api";

// Real costs per product (fix/costs). Team-only: the break-even guide next to
// the target, fulfillment per item, the agency fee, and the internal profit
// card. The agency fee is never used in any rule and never shown to a client.

const SOURCE_LABEL = {
  real_orders: "from real orders (last 30 settled days)",
  margins: "from the margin % settings",
  unknown: "not enough data yet",
} as const;

/** "Break-even: X. Break-even including agency fee: Y." under the target. */
export function BreakEvenGuide({ clientId }: { clientId: string }) {
  const { data } = useQuery({ queryKey: ["client-costs", clientId], queryFn: () => getClientCosts(clientId) });
  if (!data) return null;
  const g = data.guide;
  return (
    <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">{g.text}</span>
      <span>
        Break-even {SOURCE_LABEL[g.breakEvenSource]}
        {g.unitsCostedPct != null ? `; ${g.unitsCostedPct}% of units sold have a Shopify cost` : ""}.
      </span>
      <span>{g.note}</span>
    </div>
  );
}

const AGENCY_LABEL: Record<AgencyFeeType, string> = {
  none: "None",
  rev_share: "Rev share",
  retainer: "Retainer",
  both: "Rev share + retainer",
};

const numOrNull = (s: string) => (s.trim() === "" ? null : parseFloat(s));
const str = (n: number | null | undefined) => (n == null ? "" : String(n));

function Num({ value, onChange, prefix, suffix, step = "0.01" }: { value: string; onChange: (v: string) => void; prefix?: string; suffix?: string; step?: string }) {
  return (
    <div className="flex h-8 w-44 items-center overflow-hidden rounded-lg border border-input bg-transparent focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
      {prefix && <span className="pl-2.5 text-xs text-muted-foreground">{prefix}</span>}
      <input
        type="number"
        min={0}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-full min-w-0 flex-1 bg-transparent px-2 text-sm outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
      />
      {suffix && <span className="pr-2.5 text-xs text-muted-foreground">{suffix}</span>}
    </div>
  );
}

/** Fulfillment per item, the agency fee, and which Shopify scopes the Kado app is missing. */
export function RealCostsSection({ clientId }: { clientId: string }) {
  const queryClient = useQueryClient();
  const { data } = useQuery({ queryKey: ["client-costs", clientId], queryFn: () => getClientCosts(clientId) });
  const s = data?.settings;
  const [perItem, setPerItem] = useState("");
  const [type, setType] = useState<AgencyFeeType>("none");
  const [pct, setPct] = useState("");
  const [base, setBase] = useState<"gross" | "net">("net");
  const [retainer, setRetainer] = useState("");
  useEffect(() => {
    if (!s) return;
    setPerItem(str(s.fulfillmentCostPerItem));
    setType(s.agencyFee.type);
    setPct(str(s.agencyFee.revSharePct));
    setBase(s.agencyFee.revShareBase);
    setRetainer(str(s.agencyFee.retainerMonthly));
  }, [s]);
  const save = useMutation({
    mutationFn: () =>
      updateClientCosts(clientId, {
        fulfillment_cost_per_item: numOrNull(perItem),
        agency_fee_type: type,
        agency_rev_share_pct: numOrNull(pct),
        agency_rev_share_base: base,
        agency_retainer_monthly: numOrNull(retainer),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["client-costs", clientId] });
      queryClient.invalidateQueries({ queryKey: ["recommendation-target", clientId] });
    },
  });
  if (!s) return null;
  const dirty =
    perItem !== str(s.fulfillmentCostPerItem) ||
    type !== s.agencyFee.type ||
    pct !== str(s.agencyFee.revSharePct) ||
    base !== s.agencyFee.revShareBase ||
    retainer !== str(s.agencyFee.retainerMonthly);
  const showRev = type === "rev_share" || type === "both";
  const showRet = type === "retainer" || type === "both";

  return (
    <SettingsCard
      icon={Coins}
      title="Real costs and agency fee"
      description="Kado reads each product's Shopify Cost per item and the actual Shopify Payments fee per order. Products without a cost use the COGS % above. Team only."
      footer={
        <>
          <SaveNote ok={!dirty && save.isSuccess} error={save.error} />
          <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? "Saving..." : "Save changes"}
          </Button>
        </>
      }
    >
      <SettingsRows>
        <SettingRow
          label="Fulfillment per item"
          description="Optional. Added to the per order fulfillment cost above: per order cost = per order + per item x items. Use either or both. Shipping the customer pays does not offset it."
        >
          <Num prefix="$" suffix="/ item" value={perItem} onChange={setPerItem} />
        </SettingRow>
        <SettingRow
          label="Agency fee"
          description="Internal profit only. The agency fee is not used in any rule, break-even or ad decision, and is never shown to the client. A retainer is prorated by ET days for part of a month."
        >
          <Select value={type} onValueChange={(v) => setType(v as AgencyFeeType)}>
            <SelectTrigger className="w-44">
              <SelectValue>{(v: AgencyFeeType) => AGENCY_LABEL[v]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(AGENCY_LABEL) as AgencyFeeType[]).map((k) => (
                <SelectItem key={k} value={k}>
                  {AGENCY_LABEL[k]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {showRev && (
            <div className="flex flex-wrap items-center gap-2">
              <Num suffix="%" step="0.1" value={pct} onChange={setPct} />
              <span className="text-xs text-muted-foreground">of</span>
              <Select value={base} onValueChange={(v) => setBase(v as "gross" | "net")}>
                <SelectTrigger className="w-32">
                  <SelectValue>{(v: "gross" | "net") => (v === "gross" ? "Gross sales" : "Net sales")}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="net">Net sales</SelectItem>
                  <SelectItem value="gross">Gross sales</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
          {showRet && <Num prefix="$" suffix="/ mo" value={retainer} onChange={setRetainer} />}
        </SettingRow>
        <SettingRow label="Shopify app access" description="Product costs need read_products and read_inventory. Orders older than about 60 days need read_all_orders.">
          <span className="text-xs text-muted-foreground">
            {!data.shopifyScopes.checked
              ? "Not checked yet (the 3:50 AM ET cost sync checks it)."
              : data.shopifyScopes.text ?? "The Kado app can read product costs and all orders."}
          </span>
        </SettingRow>
      </SettingsRows>
    </SettingsCard>
  );
}

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

/** Overview: profit with real COGS, fees, fulfillment and the agency fee. Team only. */
export function RealProfitCard({ clientId, from, to }: { clientId: string; from?: string; to?: string }) {
  const { data } = useQuery({ queryKey: ["real-profit", clientId, from, to], queryFn: () => getInternalProfit(clientId, from, to) });
  if (!data || data.orders === 0) return null;
  const rows: [string, number][] = [
    ["Sales", data.sales],
    ["COGS", -data.cogs],
    ["Payment fees", -data.fees],
    ["Fulfillment", -data.fulfillment],
    ["Ad spend and costs", -data.adSpend],
    ["Profit before agency fee", data.profitBeforeAgencyFee],
    ["Agency fee", -data.agencyFee],
  ];
  return (
    <div className="rounded-xl border bg-card p-4 text-sm">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium">Real profit (internal)</h3>
        <span className={data.profit >= 0 ? "text-chart-1 font-semibold" : "text-chart-2 font-semibold"}>{money(data.profit)}</span>
      </div>
      <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-4 gap-y-0.5 text-xs">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="text-right tabular-nums">{money(v)}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-xs text-muted-foreground">
        {data.orders} Shopify orders. {data.coverage.unitsCostedPct ?? 0}% of units have a Shopify cost (the rest use the COGS %),{" "}
        {data.coverage.ordersWithActualFeePct ?? 0}% of orders have the actual Shopify fee. Team only, never shown to the client.
      </p>
    </div>
  );
}
