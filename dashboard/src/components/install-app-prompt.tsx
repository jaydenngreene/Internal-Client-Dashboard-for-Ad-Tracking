"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { Download, EllipsisVertical, Share, SquarePlus, X } from "lucide-react";
import { Button } from "@/components/ui/button";

// "Download App" for phones: registers the service worker, then offers to
// install Kado to the home screen. Android/Chrome gets the browser's own
// one-tap install dialog; iOS has no such dialog, so it gets step-by-step
// Share → Add to Home Screen instructions. Hidden once installed (running
// standalone), on desktop, on client-facing /share pages, and for good once
// dismissed.

const DISMISS_KEY = "kado_install_prompt_dismissed";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

type Platform = "ios" | "android" | "other-mobile";

function detectPlatform(): Platform | null {
  const ua = navigator.userAgent;
  // iPadOS reports itself as a Mac; touch support gives it away.
  const isIos = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (isIos) return "ios";
  if (/Android/.test(ua)) return "android";
  if (/Mobi/.test(ua)) return "other-mobile";
  return null;
}

function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

interface DeviceInfo {
  platform: Platform | null;
  iosNotSafari: boolean;
  standalone: boolean;
  dismissed: boolean;
}

// Read once on the client (none of it changes while the page is open);
// null on the server, so nothing renders until the browser knows the device.
let deviceInfo: DeviceInfo | null = null;
function getDeviceInfo(): DeviceInfo {
  if (!deviceInfo) {
    const platform = detectPlatform();
    let dismissed = false;
    try {
      dismissed = localStorage.getItem(DISMISS_KEY) === "1";
    } catch {}
    deviceInfo = {
      platform,
      iosNotSafari: platform === "ios" && /CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(navigator.userAgent),
      standalone: isStandalone(),
      dismissed,
    };
  }
  return deviceInfo;
}
const noSubscribe = () => () => {};

export function InstallAppPrompt() {
  const pathname = usePathname();
  const device = useSyncExternalStore(noSubscribe, getDeviceInfo, () => null);
  const [hidden, setHidden] = useState(false);
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  const [showSteps, setShowSteps] = useState(false);
  const platform = device?.platform ?? null;
  const iosNotSafari = device?.iosNotSafari ?? false;
  const visible = !!device && !!platform && !device.standalone && !device.dismissed && !hidden;

  useEffect(() => {
    if ("serviceWorker" in navigator && process.env.NODE_ENV === "production") {
      navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch(() => {});
    }

    const onPrompt = (e: Event) => {
      e.preventDefault(); // keep Chrome's mini-infobar from showing; we offer our own button
      setDeferred(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => setHidden(true);
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  if (!visible || !platform || pathname.startsWith("/share/")) return null;

  function dismiss() {
    try {
      localStorage.setItem(DISMISS_KEY, "1");
    } catch {}
    setHidden(true);
    setShowSteps(false);
  }

  async function install() {
    if (deferred) {
      await deferred.prompt();
      const { outcome } = await deferred.userChoice;
      setDeferred(null);
      if (outcome === "accepted") setHidden(true);
      return;
    }
    // iOS, or a browser that didn't offer its own install dialog.
    setShowSteps(true);
  }

  return (
    <>
      <div
        className="fixed inset-x-3 z-[60] flex items-center gap-3 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-xl print:hidden"
        style={{ bottom: "calc(env(safe-area-inset-bottom) + 0.75rem)" }}
        role="dialog"
        aria-label="Install the Kado app"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/icons/icon-192.png" alt="" className="size-10 shrink-0 rounded-[10px]" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold leading-tight">Kado app</p>
          <p className="text-xs leading-snug text-muted-foreground">One tap from your home screen</p>
        </div>
        <Button size="sm" onClick={install} className="shrink-0">
          <Download className="size-4" />
          Download App
        </Button>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss"
          className="-mr-1 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </div>

      {showSteps && (
        <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/60 p-3 sm:items-center print:hidden" onClick={() => setShowSteps(false)}>
          <div
            className="w-full max-w-sm rounded-2xl border border-border bg-popover p-5 text-popover-foreground shadow-2xl"
            style={{ marginBottom: "env(safe-area-inset-bottom)" }}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-label="How to install Kado"
          >
            <div className="mb-4 flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/icons/icon-192.png" alt="" className="size-11 rounded-xl" />
                <div>
                  <p className="font-semibold">Install Kado</p>
                  <p className="text-xs text-muted-foreground">Takes about 5 seconds</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowSteps(false)}
                aria-label="Close"
                className="flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>

            {platform === "ios" && iosNotSafari && (
              <p className="mb-4 rounded-lg border border-status-warning/40 bg-status-warning/10 px-3 py-2 text-xs leading-snug">
                You&apos;re not in Safari. If you don&apos;t see &ldquo;Add to Home Screen&rdquo; below, copy this page&apos;s link and open it in <b>Safari</b>.
              </p>
            )}

            <ol className="flex flex-col gap-3 text-sm">
              {platform === "ios" ? (
                <>
                  <Step n={1} icon={<Share className="size-4" />}>
                    Tap the <b>Share</b> button {iosNotSafari ? "in the toolbar" : "at the bottom of Safari (top on iPad)"}.
                  </Step>
                  <Step n={2} icon={<SquarePlus className="size-4" />}>
                    Scroll down and tap <b>Add to Home Screen</b>.
                  </Step>
                  <Step n={3} icon={<span className="text-[11px] font-semibold">Add</span>}>
                    Tap <b>Add</b> in the top corner. Kado shows up on your home screen.
                  </Step>
                </>
              ) : (
                <>
                  <Step n={1} icon={<EllipsisVertical className="size-4" />}>
                    Tap your browser&apos;s <b>menu</b> (⋮ at the top right).
                  </Step>
                  <Step n={2} icon={<Download className="size-4" />}>
                    Tap <b>Install app</b> or <b>Add to Home screen</b>.
                  </Step>
                  <Step n={3} icon={<span className="text-[11px] font-semibold">OK</span>}>
                    Confirm. Kado shows up on your home screen.
                  </Step>
                </>
              )}
            </ol>

            <div className="mt-5 flex items-center justify-between">
              <button type="button" onClick={dismiss} className="text-xs text-muted-foreground underline underline-offset-2">
                Don&apos;t show this again
              </button>
              <Button size="sm" variant="outline" onClick={() => setShowSteps(false)}>
                Got it
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function Step({ n, icon, children }: { n: number; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <li className="flex items-center gap-3">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground">
        {n}
      </span>
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-primary">
        {icon}
      </span>
      <span className="leading-snug">{children}</span>
    </li>
  );
}
