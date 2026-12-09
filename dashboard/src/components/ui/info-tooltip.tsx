"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Info } from "lucide-react";
import { Tooltip } from "@base-ui/react/tooltip";
import { cn } from "@/lib/utils";

// The small "i" glyph next to a label that reveals a definition on hover/focus
// (Meta Ads Manager's own convention for this). Built on Base UI's Tooltip
// (already a dependency via select.tsx) rather than the old pure-CSS version —
// that one positioned itself with `absolute top-full left-0` *inside* whatever
// container it was in, which meant it silently clipped or got cut off any time
// the trigger sat inside a `Card` (cards are `overflow-hidden`, see card.tsx)
// or near a viewport edge. Base UI's Portal renders the popup into
// `document.body` and its Positioner auto-flips/shifts to stay on-screen, so
// this can be dropped next to any label anywhere without checking what
// contains it.
//
// If `href` is given, the icon itself becomes a link, and the popup's
// "Full setup guide" line is a second, real link to the same place — a user
// naturally tries clicking the visible link-styled text first, not just the
// tiny icon. Base UI's tooltip popup is hoverable by default (moving the
// mouse off the icon and onto the popup doesn't close it), so that click
// target actually stays reachable.
export function InfoTooltip({
  text,
  href,
  linkLabel = "Full setup guide",
  className,
}: {
  text: string;
  href?: string;
  linkLabel?: string;
  className?: string;
}) {
  // Hover tooltips never open on a phone (no hover), so a tap toggles it
  // instead; a tap anywhere else closes it. With `href`, the first tap shows
  // the text and a second tap follows the link.
  const [open, setOpen] = useState(false);
  const lastPointer = useRef<string>("mouse");
  const triggerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (triggerRef.current && triggerRef.current.contains(e.target as Node)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  return (
    <Tooltip.Root open={open} onOpenChange={(next) => setOpen(next)}>
      <Tooltip.Trigger
        ref={(el: HTMLElement | null) => {
          triggerRef.current = el;
        }}
        aria-label={text}
        delay={150}
        onPointerDown={(e) => {
          lastPointer.current = e.pointerType;
        }}
        onClick={(e) => {
          if (lastPointer.current !== "touch") return;
          // Taps inside a clickable row/header shouldn't also sort or navigate.
          e.stopPropagation();
          if (href && open) return;
          e.preventDefault();
          setOpen((o) => !o);
        }}
        render={
          href ? (
            <Link
              href={href}
              className={cn(
                "inline-flex shrink-0 text-muted-foreground/50 outline-none transition-colors hover:text-primary focus-visible:text-primary",
                className
              )}
            />
          ) : (
            <button
              type="button"
              className={cn(
                "inline-flex shrink-0 text-muted-foreground/50 outline-none transition-colors hover:text-muted-foreground focus-visible:text-muted-foreground",
                className
              )}
            />
          )
        }
      >
        <Info className="h-3 w-3" />
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Positioner side="top" sideOffset={6} collisionPadding={8} className="z-50">
          <Tooltip.Popup className="max-w-[min(18rem,calc(100vw-1.5rem))] rounded-md border border-border/50 bg-popover px-2.5 py-1.5 text-[11px] font-normal normal-case leading-snug text-popover-foreground shadow-lg">
            <p>{text}</p>
            {href && (
              <Link href={href} className="mt-1 inline-block font-medium text-primary outline-none hover:underline focus-visible:underline">
                {linkLabel} →
              </Link>
            )}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
