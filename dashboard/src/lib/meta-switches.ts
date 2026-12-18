// Pure helpers for the "Turn on or off" card (2026-12-17). Tested from the API
// suite (api/src/lib/__tests__/metaSwitchesUi.test.ts), so no "@/" imports here.

export interface MetaObjectLike { id: string; name: string; status: "ACTIVE" | "PAUSED"; effective: string }
export interface AdsetLike extends MetaObjectLike { ads: MetaObjectLike[] }
export interface CampaignLike extends MetaObjectLike { adsets: AdsetLike[] }

/** Meta's own reason it isn't delivering, when it is switched on but a parent is off. */
export function deliveryNote(o: MetaObjectLike): string | null {
  if (o.status !== "ACTIVE") return null;
  if (o.effective === "CAMPAIGN_PAUSED") return "Not running: its campaign is off";
  if (o.effective === "ADSET_PAUSED") return "Not running: its ad set is off";
  if (o.effective === "DISAPPROVED") return "Disapproved by Meta";
  if (o.effective === "WITH_ISSUES") return "Has issues in Meta";
  if (o.effective === "PENDING_REVIEW" || o.effective === "IN_PROCESS") return "In review";
  return null;
}

function matches(name: string, q: string) {
  return name.toLowerCase().includes(q);
}

/** Keep what matches the search, with its parents, so the tree still reads. */
export function filterTree<C extends CampaignLike>(campaigns: C[], query: string, showOff: boolean): C[] {
  const q = query.trim().toLowerCase();
  const keep = (o: MetaObjectLike) => showOff || o.status === "ACTIVE";
  return campaigns
    .filter(keep)
    .map((c) => {
      const adsets = c.adsets
        .filter(keep)
        .map((s) => ({ ...s, ads: s.ads.filter(keep).filter((a) => !q || matches(c.name, q) || matches(s.name, q) || matches(a.name, q)) }))
        .filter((s) => !q || matches(c.name, q) || matches(s.name, q) || s.ads.length > 0);
      return { ...c, adsets };
    })
    .filter((c) => !q || matches(c.name, q) || c.adsets.length > 0);
}

