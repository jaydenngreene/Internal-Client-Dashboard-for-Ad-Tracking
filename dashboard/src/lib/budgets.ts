// Pure helpers for the Budgets card (2026-12-21). Tested from the API suite
// (api/src/lib/__tests__/budgetsUi.test.ts), so no "@/" imports here.

export type BudgetVia = "slack" | "dashboard" | "ads_manager";

export interface BudgetOwnerLike {
  name: string;
  daily: number | null;
  lifetime: boolean;
  lastChange: { at: string; atLabel: string; by: string; via: BudgetVia; daysAgo: number; hoursAgo: number } | null;
  watchingSinceLabel: string | null;
  cooldown: { inCooldown: boolean; nextAt: string | null; label: string | null };
}

export interface BudgetRules {
  cooldownHours: number;
  maxChangePct: number;
}

/** The four buttons, then Custom last. */
export const STEPS = [10, 20, -10, -20] as const;

/** Under this many hours since the last change, the row is red. */
export const RED_HOURS = 48;

export function money(n: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
}

/** The new daily budget for a step, rounded to the cent (the API does the same math). */
export function stepped(daily: number, pct: number): number {
  return Math.round(Math.round(daily * 100) * (1 + pct / 100)) / 100;
}

const VIA_TEXT: Record<BudgetVia, string> = {
  dashboard: "in Kado",
  slack: "in Kado (Slack)",
  ads_manager: "in Ads Manager",
};

function ago(hours: number, days: number): string {
  if (hours < 1) return "less than an hour ago";
  if (hours < 48) {
    const h = Math.floor(hours);
    return `${h} hour${h === 1 ? "" : "s"} ago (${days.toFixed(1)} days)`;
  }
  return `${days.toFixed(1)} days ago`;
}

/** "Last changed 1.5 days ago (36 hours) by Sam, in Ads Manager" or the no-change line. */
export function lastChangedText(o: BudgetOwnerLike): string {
  const c = o.lastChange;
  if (!c) {
    return o.watchingSinceLabel
      ? `No change on record. Kado has watched it since ${o.watchingSinceLabel}.`
      : "No change on record.";
  }
  const who = c.via === "ads_manager" ? "" : ` by ${c.by}`;
  return `Last changed ${ago(c.hoursAgo, c.daysAgo)}${who}, ${VIA_TEXT[c.via]} (${c.atLabel})`;
}

/** red under 48 hours, amber until the cooldown ends (72 hours), else calm. */
export function tone(o: BudgetOwnerLike): "critical" | "warning" | "ok" {
  const c = o.lastChange;
  if (!c) return "ok";
  if (c.hoursAgo < RED_HOURS) return "critical";
  if (o.cooldown.inCooldown) return "warning";
  return "ok";
}

/** "Raise Prospecting from $50.00 to $55.00/day?" */
export function confirmText(name: string, before: number, after: number, currency: string): string {
  return `${after > before ? "Raise" : "Lower"} ${name} from ${money(before, currency)} to ${money(after, currency)}/day?`;
}

/** The rule warnings to show in the confirm, before anything is sent (the API checks again). */
export function ruleWarnings(o: BudgetOwnerLike, after: number, rules: BudgetRules): string[] {
  const out: string[] = [];
  if (o.cooldown.inCooldown) {
    out.push(`This budget changed less than ${rules.cooldownHours} hours ago. ${o.cooldown.label ?? ""}`.trim());
  }
  if (o.daily !== null && o.daily > 0) {
    const step = Math.abs(after / o.daily - 1);
    if (step > rules.maxChangePct + 0.005) {
      out.push(`That is a ${Math.round(step * 100)}% change. Budgets move at most ${Math.round(rules.maxChangePct * 100)}% at a time.`);
    }
  }
  return out;
}

/** A typed custom amount as a number, or the reason it can't be used. */
export function parseCustom(text: string, daily: number): { ok: true; value: number } | { ok: false; message: string } {
  const v = Number(text.replace(/[$,\s]/g, ""));
  if (!text.trim() || !Number.isFinite(v)) return { ok: false, message: "Type the new daily budget." };
  const rounded = Math.round(v * 100) / 100;
  if (rounded <= 0) return { ok: false, message: "It has to be more than 0. To stop spending, turn it off instead." };
  if (rounded < 1) return { ok: false, message: "Meta's lowest daily budget is 1.00 a day." };
  if (Math.abs(rounded - daily) < 0.005) return { ok: false, message: "That is the budget it has now." };
  return { ok: true, value: rounded };
}
