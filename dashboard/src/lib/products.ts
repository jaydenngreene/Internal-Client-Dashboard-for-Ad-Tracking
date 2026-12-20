// Pure helpers for the Products page and Overview's Top products card
// (2026-12-20). Tested from the API suite (api/src/lib/__tests__/productsUi.test.ts),
// so no "@/" imports here.

export type CostBasis = "real" | "partly_cogs_pct" | "cogs_pct" | "unknown";
export type ProductSortKey = "sales" | "units" | "orders" | "profit";

interface Sortable {
  title: string;
  sales: number;
  units: number;
  orders: number;
  profitAfterCost: number | null;
}

/** What the cost column is based on, or null when every unit has a real cost. */
export function costNote(basis: CostBasis): string | null {
  if (basis === "partly_cogs_pct") return "Some units use the COGS %";
  if (basis === "cogs_pct") return "Uses the COGS %";
  if (basis === "unknown") return "No cost: add it in Shopify, or set a COGS % in Settings";
  return null;
}

const PLATFORM: Record<string, string> = { facebook: "Meta", meta: "Meta", instagram: "Meta", google: "Google", tiktok: "TikTok", bing: "Bing" };

/** Where an order came from, in words. */
export function sourceLabel(
  source: { platform: string; campaignName: string | null; adName: string | null; matchLevel: string } | null,
): string {
  if (!source) return "Not traced to an ad";
  const key = source.platform.trim().toLowerCase().replace(/_ads$/, "");
  const platform = PLATFORM[key] ?? source.platform;
  if (source.matchLevel === "unmatched_paid" || (!source.campaignName && !source.adName)) return `${platform} ad, not sure which`;
  return [platform, source.campaignName, source.adName].filter(Boolean).join(" / ");
}

/** Biggest first; a blank profit always goes last. Ties by name. */
export function sortProducts<T extends Sortable>(rows: T[], key: ProductSortKey): T[] {
  const val = (r: T) => (key === "profit" ? r.profitAfterCost : r[key]);
  return [...rows].sort((a, b) => {
    const va = val(a);
    const vb = val(b);
    if (va === null && vb === null) return a.title.localeCompare(b.title);
    if (va === null) return 1;
    if (vb === null) return -1;
    return vb - va || a.title.localeCompare(b.title);
  });
}
