"use client";

import { useState } from "react";
import { Popover } from "@base-ui/react/popover";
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
    // Popover renders the list on top of the page (portal), so a Card's
    // overflow-hidden can't clip it, and caps it to the screen space left so
    // long lists scroll (by touch too) instead of running off a phone screen.
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        disabled={disabled}
        aria-haspopup="listbox"
        className={cn(
          "flex h-8 min-w-48 max-w-72 items-center justify-between gap-2 rounded-md border border-input bg-background px-2 text-left text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
          !allClients && selectedNames.length === 0 && "text-muted-foreground"
        )}
      >
        <span className="truncate">{summary}</span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={4} collisionPadding={8} className="z-50">
        <Popover.Popup
          role="listbox"
          aria-multiselectable="true"
          className="max-h-[min(18rem,var(--available-height))] w-72 max-w-[calc(100vw-1rem)] touch-pan-y overflow-y-auto overscroll-contain rounded-md border border-border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none"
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
        </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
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
