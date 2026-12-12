"use client";

import { useQuery } from "@tanstack/react-query";
import { getClient } from "@/lib/api";

// Who can change things in Kado (2026-12-11): the owner, admins, account
// leads and media buyers. Viewers and creative strategists see everything but can't act.
// The API enforces this too (lib/access.ts); this just hides the buttons.
export const EDIT_ROLES = ["owner", "admin", "account_lead", "media_buyer"] as const;

export function useClientRole(clientId: string) {
  const { data } = useQuery({ queryKey: ["client", clientId], queryFn: () => getClient(clientId) });
  return data ? data.my_role ?? (data.is_owner ? "owner" : null) : undefined;
}

/** true / false once the role is known; undefined while loading. */
export function useCanEdit(clientId: string): boolean | undefined {
  const role = useClientRole(clientId);
  if (role === undefined) return undefined;
  return role !== null && (EDIT_ROLES as readonly string[]).includes(role);
}
