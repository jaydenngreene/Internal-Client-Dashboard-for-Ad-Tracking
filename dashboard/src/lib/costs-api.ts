import { getToken, redirectToLogin } from "./auth";

// Real costs per product (fix/costs). Team-only routes: cost settings, the
// break-even guide and internal profit. Kept in its own file so lib/api.ts
// stays untouched by this branch.

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const headers = new Headers(init?.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init?.body) headers.set("Content-Type", "application/json");
  const res = await fetch(`${API_URL}${path}`, { ...init, headers });
  if (res.status === 401) redirectToLogin();
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Request failed (${res.status}): ${path}`);
  }
  return res.json() as Promise<T>;
}

export type AgencyFeeType = "none" | "rev_share" | "retainer" | "both";
export type BreakEvenSource = "real_orders" | "margins" | "unknown";

export interface CostSettingsView {
  // The user's own company (fix/costs-2): no agency fee, left out of agency and GCG revenue reports.
  internalBrand: boolean;
  fulfillmentCostFlat: number | null;
  fulfillmentCostPerItem: number | null;
  fulfillmentMode: "none" | "per_order" | "per_item" | "both";
  agencyFee: { type: AgencyFeeType; revSharePct: number | null; revShareBase: "gross" | "net"; retainerMonthly: number | null };
}

export interface ClientCosts {
  settings: CostSettingsView;
  breakEvenDetail: { orders: number; unitsCostedPct: number | null; ordersWithActualFeePct: number | null; reason: string | null } | null;
  guide: {
    breakEven: number | null;
    breakEvenSource: BreakEvenSource;
    breakEvenIncludingAgencyFee: number | null;
    agencyFee: string;
    orders: number;
    unitsCostedPct: number | null;
    unitsEstimatedPct: number | null;
    unitsManualPct: number | null;
    internalBrand: boolean;
    text: string;
    note: string;
  };
  shopifyScopes: { checked: boolean; missing: string[]; text: string | null };
}

export interface CostPatch {
  fulfillment_cost_per_item?: number | null;
  agency_fee_type?: AgencyFeeType;
  agency_rev_share_pct?: number | null;
  agency_rev_share_base?: "gross" | "net";
  agency_retainer_monthly?: number | null;
  internal_brand?: boolean;
}

export interface InternalProfit {
  from: string;
  to: string;
  orders: number;
  sales: number;
  cogs: number;
  fees: number;
  fulfillment: number;
  adSpend: number;
  agencyFee: number;
  agencyRevShare: number;
  agencyRetainer: number;
  profitBeforeAgencyFee: number;
  profit: number;
  coverage: {
    ordersWithLines: number;
    unitsCostedPct: number | null;
    unitsEstimatedPct: number | null;
    unitsManualPct: number | null;
    ordersWithActualFeePct: number | null;
  };
  internalBrand: boolean;
}

// Manual cost by product title (fix/costs-2): titles sold with no Shopify
// product id (deleted or remade products).
export interface TitleCostRow {
  title: string;
  units: number;
  sales: number;
  firstSold: string | null;
  lastSold: string | null;
  unitCost: number | null;
  updatedAt: string | null;
  variants: { variantTitle: string | null; units: number; sales: number; unitCost: number | null }[];
}

export function getTitleCosts(clientId: string): Promise<{ titles: TitleCostRow[] }> {
  return request(`/clients/${clientId}/title-costs`);
}

export function saveTitleCost(
  clientId: string,
  body: { title: string; variantTitle: string | null; unitCost: number | null },
): Promise<{ linesUpdated: number; titles: TitleCostRow[] }> {
  return request(`/clients/${clientId}/title-costs`, { method: "PUT", body: JSON.stringify(body) });
}

export function getClientCosts(clientId: string): Promise<ClientCosts> {
  return request<ClientCosts>(`/clients/${clientId}/costs`);
}

export function updateClientCosts(clientId: string, patch: CostPatch): Promise<{ settings: CostSettingsView }> {
  return request(`/clients/${clientId}/costs`, { method: "PATCH", body: JSON.stringify(patch) });
}

export function getInternalProfit(clientId: string, from?: string, to?: string): Promise<InternalProfit> {
  const q = from && to ? `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` : "";
  return request<InternalProfit>(`/clients/${clientId}/real-profit${q}`);
}
