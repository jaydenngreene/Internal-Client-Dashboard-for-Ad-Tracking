"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

// Keeps the installed app (and any long-open tab) on the latest deploy.
// iOS keeps a home-screen app paused in memory, so reopening it resumes the
// old version instead of loading the new one. On reopen, on page changes and
// every few minutes, this asks /api/version which build is live; if it's
// newer than the one running, it reloads. The login lives in localStorage,
// so a reload never signs anyone out.

const RUNNING = process.env.NEXT_PUBLIC_BUILD_ID;
const MIN_GAP_MS = 60_000;
let lastCheck = 0;

function isTyping(): boolean {
  const el = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return (tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable) && !!el.value;
}

async function checkForUpdate(force = false) {
  if (!RUNNING || process.env.NODE_ENV !== "production") return;
  const now = Date.now();
  if (!force && now - lastCheck < MIN_GAP_MS) return;
  lastCheck = now;
  try {
    const res = await fetch("/api/version", { cache: "no-store" });
    if (!res.ok) return;
    const { build } = (await res.json()) as { build: string | null };
    if (!build || build === RUNNING) return;
    // Don't throw away something half-typed; the next check will catch it.
    if (isTyping()) return;
    navigator.serviceWorker?.getRegistration().then((r) => r?.update()).catch(() => {});
    window.location.reload();
  } catch {
    // Offline or a blip: try again next time.
  }
}

export function AppUpdater() {
  const pathname = usePathname();

  useEffect(() => {
    void checkForUpdate();
  }, [pathname]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void checkForUpdate(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void checkForUpdate();
    }, 5 * 60_000);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
      window.clearInterval(timer);
    };
  }, []);

  return null;
}
