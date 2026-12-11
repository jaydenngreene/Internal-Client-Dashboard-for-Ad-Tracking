"use client";

import { useClientRole, useCanEdit } from "@/lib/use-can-edit";

const LABEL: Record<string, string> = { viewer: "Viewer", creative_strategist: "Creative strategist" };

/** Shown on every client page to people who can look but not change anything. */
export function ViewOnlyBanner({ clientId }: { clientId: string }) {
  const role = useClientRole(clientId);
  const canEdit = useCanEdit(clientId);
  if (canEdit !== false || !role) return null;
  return (
    <div className="mb-4 rounded-md border bg-muted px-4 py-2 text-sm text-muted-foreground">
      View only. Your role on this client is {LABEL[role] ?? role}, so you can see everything but can&apos;t change budgets,
      settings or recommendations. Media buyers, admins and the owner can.
    </div>
  );
}
