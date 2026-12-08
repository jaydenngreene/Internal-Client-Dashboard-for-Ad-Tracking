"use client";

import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

// Which clients a teammate can see, in one dropdown styled like RoleSelect:
// "All clients" (includes future ones) or any set of specific clients.
export function ClientAccessDropdown({
  clients,
  allClients,
  clientIds,
  onChange,
  disabled,
}: {
  clients: { id: string; name: string }[];
  allClients: boolean;
  clientIds: string[];
  onChange: (next: { allClients: boolean; clientIds: string[] }) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const selectedNames = clients.filter((c) => clientIds.includes(c.id)).map((c) => c.name);
  const summary = allClients
    ? "All clients"
    : selectedNames.length === 0
      ? "Pick clients…"
      : selectedNames.length <= 2
        ? selectedNames.join(", ")
        : `${selectedNames.length} clients`;

  const toggle = (id: string) => {
    const next = clientIds.includes(id) ? clientIds.filter((x) => x !== id) : [...clientIds, id];
    onChange({ allClients: false, clientIds: next });
  };

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "flex h-8 min-w-48 max-w-72 items-center justify-between gap-2 rounded-md border border-input bg-background px-2 text-left text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
          !allClients && selectedNames.length === 0 && "text-muted-foreground"
        )}
      >
        <span className="truncate">{summary}</span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
      </button>
      {open && (
        <div
          role="listbox"
          aria-multiselectable="true"
          className="absolute left-0 z-50 mt-1 max-h-72 w-72 overflow-y-auto rounded-md border border-border bg-popover p-1 text-sm shadow-md"
        >
          <Option
            checked={allClients}
            label="All clients"
            hint="Includes clients added later"
            onClick={() => onChange({ allClients: !allClients, clientIds })}
          />
          <div className="my-1 border-t border-border" />
          {clients.map((c) => (
            <Option key={c.id} checked={!allClients && clientIds.includes(c.id)} label={c.name} onClick={() => toggle(c.id)} />
          ))}
          {clients.length === 0 && <p className="px-2 py-1.5 text-muted-foreground">No clients yet.</p>}
        </div>
      )}
    </div>
  );
}

function Option({ checked, label, hint, onClick }: { checked: boolean; label: string; hint?: string; onClick: () => void }) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={checked}
      onClick={onClick}
      className="flex w-full items-start gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
    >
      <span
        className={cn(
          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border border-input",
          checked && "border-primary bg-primary text-primary-foreground"
        )}
      >
        {checked && <Check className="size-3" />}
      </span>
      <span className="min-w-0">
        <span className="block truncate">{label}</span>
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </span>
    </button>
  );
}
