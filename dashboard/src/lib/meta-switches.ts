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


// ---- Matching Kado's report rows to the live Meta objects (2026-12-17) ----
// Kado's Campaigns pages group by name (and ad set id when synced). These find
// the one live Meta object a row stands for. More than one match means we
// can't tell which one is meant, so no switch is shown for it.

const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

/** Kado stores Meta spend as "facebook_ads"; pages pass "facebook". */
export function isMetaPlatform(platform: string | null | undefined): boolean {
  const p = norm(platform).replace(/_ads$/, "");
  return p === "facebook" || p === "meta" || p === "instagram";
}

export function findCampaign<C extends CampaignLike>(tree: C[], name: string): C | null {
  const hits = tree.filter((c) => norm(c.name) === norm(name));
  return hits.length === 1 ? hits[0] : null;
}

/** By Meta id first (anywhere in the account), else by name inside the campaign. */
export function findAdset<C extends CampaignLike>(tree: C[], campaignName: string, id: string | null, name: string): C["adsets"][number] | null {
  if (id) {
    for (const c of tree) {
      const s = c.adsets.find((x) => x.id === id);
      if (s) return s;
    }
  }
  const c = findCampaign(tree, campaignName);
  if (!c) return null;
  const hits = c.adsets.filter((s) => norm(s.name) === norm(name));
  return hits.length === 1 ? hits[0] : null;
}

/** Every ad with this name in the campaign, with the ad set it runs in.
 *  Pass an ad set to look only inside that one. */
export function findAds<C extends CampaignLike>(
  tree: C[],
  campaignName: string,
  adName: string,
  adset?: AdsetLike | null,
): { ad: MetaObjectLike; adset: AdsetLike }[] {
  const sets: AdsetLike[] = adset ? [adset] : (findCampaign(tree, campaignName)?.adsets ?? []);
  return sets.flatMap((s) => s.ads.filter((a) => norm(a.name) === norm(adName)).map((ad) => ({ ad, adset: s })));
}
