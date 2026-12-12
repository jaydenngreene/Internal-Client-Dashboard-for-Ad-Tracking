"use client";

// Shared building blocks for the settings pages (client settings, team), so
// every section looks the same: a card with a title + one-line description,
// label-on-the-left rows, and actions in a footer bar. Code snippets show a
// short preview with Copy, like Meta's pixel setup, instead of the whole script.

import * as React from "react";
import { useState } from "react";
import { Check, ChevronDown, Copy, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

export function SettingsCard({
  title,
  description,
  icon: Icon,
  action,
  footer,
  tone,
  children,
  className,
  flush,
  id,
}: {
  /** Anchor for deep links (?focus=<id>). */
  id?: string;
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: LucideIcon;
  action?: React.ReactNode;
  footer?: React.ReactNode;
  tone?: "danger";
  children?: React.ReactNode;
  className?: string;
  /** Body without padding (for divided lists that run edge to edge). */
  flush?: boolean;
}) {
  return (
    <section
      id={id}
      className={cn(
        "scroll-mt-20 overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm transition-shadow",
        tone === "danger" ? "border-status-critical/40" : "border-border",
        className
      )}
    >
      <header className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
        <div className="flex min-w-0 items-start gap-3">
          {Icon && (
            <span
              className={cn(
                "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg",
                tone === "danger" ? "bg-status-critical/10 text-status-critical" : "bg-primary/10 text-primary"
              )}
            >
              <Icon className="size-4" />
            </span>
          )}
          <div className="min-w-0">
            <h2 className={cn("text-sm font-semibold", tone === "danger" && "text-status-critical")}>{title}</h2>
            {description && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>}
          </div>
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </header>
      {children !== undefined && children !== null && (
        <div className={cn(flush ? "" : "px-5 py-4")}>{children}</div>
      )}
      {footer && (
        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
          {footer}
        </footer>
      )}
    </section>
  );
}

/** Label + help on the left, the control on the right. Stack inside a <SettingsRows>. */
export function SettingRow({
  label,
  description,
  children,
  htmlFor,
}: {
  label: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  htmlFor?: string;
}) {
  return (
    <div className="grid gap-2 py-4 first:pt-0 last:pb-0 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] md:gap-6">
      <div className="min-w-0">
        <label htmlFor={htmlFor} className="text-sm font-medium">
          {label}
        </label>
        {description && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>}
      </div>
      <div className="flex min-w-0 flex-col gap-1.5 md:items-start">{children}</div>
    </div>
  );
}

export function SettingsRows({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-col divide-y divide-border">{children}</div>;
}

/** Saved / error note for a footer or row. */
export function SaveNote({ ok, error }: { ok?: boolean; error?: unknown }) {
  if (error) return <p className="mr-auto text-xs text-status-critical">{(error as Error).message || "Something went wrong."}</p>;
  if (ok)
    return (
      <p className="mr-auto flex items-center gap-1 text-xs text-status-good">
        <Check className="size-3.5" /> Saved
      </p>
    );
  return null;
}

export function CopyButton({ text, label = "Copy", size = "sm" }: { text: string; label?: string; size?: "xs" | "sm" }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size={size}
      variant="outline"
      onClick={() => {
        navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check className="text-status-good" /> : <Copy />}
      {copied ? "Copied" : label}
    </Button>
  );
}

/**
 * A code snippet shown the way Meta shows its pixel: a few lines, faded out,
 * with a Copy button. "Show all" expands it for anyone who wants to read it.
 */
export function CodeSnippet({
  code,
  title,
  previewLines = 3,
}: {
  code: string;
  title?: string;
  previewLines?: number;
}) {
  const [open, setOpen] = useState(false);
  const lines = code.split("\n");
  const long = lines.length > previewLines;
  const shown = open || !long ? code : lines.slice(0, previewLines).join("\n");
  return (
    <div className="w-full overflow-hidden rounded-lg border border-border bg-muted/30">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5">
        <span className="truncate font-mono text-[11px] text-muted-foreground">
          {title ?? "Code"} · {lines.length} line{lines.length === 1 ? "" : "s"}
        </span>
        <CopyButton text={code} label="Copy code" size="xs" />
      </div>
      <div className="relative">
        <pre
          className={cn(
            "overflow-x-auto px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground/80",
            open && "max-h-96 overflow-y-auto"
          )}
        >
          <code>{shown}</code>
        </pre>
        {long && !open && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-card to-transparent" />
        )}
      </div>
      {long && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center justify-center gap-1 border-t border-border py-1.5 text-[11px] text-muted-foreground hover:text-foreground"
        >
          <ChevronDown className={cn("size-3 transition-transform", open && "rotate-180")} />
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

/** One-line value (URL, ID, secret) with a Copy button. */
export function CopyField({ value, mono = true }: { value: string; mono?: boolean }) {
  return (
    <div className="flex w-full min-w-0 max-w-full items-center gap-2">
      <div
        className={cn(
          "min-w-0 flex-1 truncate rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs",
          mono && "font-mono"
        )}
        title={value}
      >
        {value}
      </div>
      <CopyButton text={value} size="xs" />
    </div>
  );
}

/** Numbered step used in install walkthroughs. */
export function Step({ n, title, children }: { n: number; title: React.ReactNode; children?: React.ReactNode }) {
  return (
    <li className="group relative flex gap-3 pb-5 last:pb-0">
      <span className="absolute left-3 top-7 bottom-0 w-px bg-border group-last:hidden" aria-hidden />
      <span className="z-10 flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-card text-[11px] font-semibold">
        {n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">
        <p className="text-sm font-medium">{title}</p>
        {children}
      </div>
    </li>
  );
}

/** Vertical nav on desktop, scrolling pills on mobile. */
export function SettingsNav<K extends string>({
  items,
  active,
  onChange,
}: {
  items: { key: K; label: string; icon: LucideIcon; danger?: boolean }[];
  active: K;
  onChange: (k: K) => void;
}) {
  return (
    <nav className="-mx-1 flex gap-1 overflow-x-auto px-1 md:sticky md:top-4 md:mx-0 md:flex-col md:overflow-visible md:px-0">
      {items.map((it) => {
        const Icon = it.icon;
        const on = it.key === active;
        return (
          <button
            key={it.key}
            type="button"
            onClick={() => onChange(it.key)}
            className={cn(
              "flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-sm transition-colors",
              on
                ? it.danger
                  ? "bg-status-critical/10 font-medium text-status-critical"
                  : "bg-muted font-medium text-foreground"
                : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
            )}
          >
            <Icon className="size-4" />
            {it.label}
          </button>
        );
      })}
    </nav>
  );
}
