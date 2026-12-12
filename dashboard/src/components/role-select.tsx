"use client";

import { cn } from "@/lib/utils";
import { canManageRole, ROLE_OPTIONS, type EffectiveRole, type Role } from "@/lib/api";

// Plain native select: keyboard- and screen-reader-friendly with no extra state.
export function RoleSelect({
  value,
  onChange,
  disabled,
  className,
  id,
  actorRole,
}: {
  value: Role;
  onChange: (role: Role) => void;
  disabled?: boolean;
  className?: string;
  id?: string;
  /** Only offer roles this person may give (account leads: up to account lead). */
  actorRole?: EffectiveRole | null;
}) {
  const options = actorRole === undefined ? ROLE_OPTIONS : ROLE_OPTIONS.filter((o) => canManageRole(actorRole, o.value));
  return (
    <select
      id={id}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as Role)}
      className={cn(
        "h-8 rounded-md border border-input bg-background px-2 text-base text-foreground md:text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
        className
      )}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

export function RoleLegend() {
  return (
    <ul className="grid gap-1.5 text-xs text-muted-foreground sm:grid-cols-2">
      {ROLE_OPTIONS.map((o) => (
        <li key={o.value}>
          <span className="font-medium text-foreground">{o.label}:</span> {o.description}
        </li>
      ))}
    </ul>
  );
}
