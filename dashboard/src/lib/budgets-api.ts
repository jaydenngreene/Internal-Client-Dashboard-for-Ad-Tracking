import { getToken, redirectToLogin } from "./auth";
import type { BudgetOwnerLike, BudgetRules } from "./budgets";

// Budgets card (2026-12-21). Kept in its own file like ad-uploads-api.ts, so a
// refused change (409) keeps its reason, the cooldown label and the amounts.

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

export type RefusalReason = "cooldown" | "too_big" | "stale" | "cbo" | "not_cbo" | "lifetime" | "no_budget" | "busy";

export class BudgetChangeError extends Error {
  constructor(
    message: string,
    public status: number,
    public reason?: RefusalReason,
    public reasons?: ("cooldown" | "too_big")[],
    public label?: string | null,
  ) {
    super(message);
  }
  /** A rule refusal that "Change anyway" can override. */
  get overridable(): boolean {
    return this.status === 409 && (this.reason === "cooldown" || this.reason === "too_big");
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const headers = new Headers(init?.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init?.body) headers.set("Content-Type", "application/json");
  const res = await fetch(`${API_URL}${path}`, { ...init, headers });
  if (res.status === 401) redirectToLogin();
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string; reason?: RefusalReason; reasons?: ("cooldown" | "too_big")[]; label?: string | null } | null;
    throw new BudgetChangeError(body?.error ?? `Request failed (${res.status})`, res.status, body?.reason, body?.reasons, body?.label);
  }
  return res.json() as Promise<T>;
}

export interface BudgetOwner extends BudgetOwnerLike {
  objectId: string;
  level: "campaign" | "adset";
  watchingSince: string | null;
}

export interface BudgetCampaign {
  id: string;
  name: string;
  cbo: boolean;
  owner: BudgetOwner | null;
  adsetCount: number;
  adsets: BudgetOwner[];
}

export interface BudgetList {
  connected: boolean;
  currency: string;
  baseCurrency: string;
  rules: BudgetRules;
  campaigns: BudgetCampaign[];
}

export interface BudgetChangeResult {
  objectId: string;
  level: "campaign" | "adset";
  name: string;
  currency: string;
  before: number;
  after: number;
  changedBy: string;
  at: string;
  atLabel: string;
  notes: string[];
}

export function getBudgets(clientId: string): Promise<BudgetList> {
  return request(`/clients/${clientId}/budgets`);
}

export function changeBudget(
  clientId: string,
  body: { objectId: string; level: "campaign" | "adset"; expected: number; override?: boolean } & ({ mode: "pct"; pct: number } | { mode: "amount"; daily: number }),
): Promise<BudgetChangeResult> {
  return request(`/clients/${clientId}/budgets/change`, { method: "POST", body: JSON.stringify(body) });
}
