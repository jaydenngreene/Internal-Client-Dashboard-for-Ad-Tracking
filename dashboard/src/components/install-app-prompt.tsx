"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { Download, EllipsisVertical, Monitor, MonitorDown, Share, SquarePlus, X } from "lucide-react";
import { Button } from "@/components/ui/button";

// "Download App": registers the service worker and offers to install Kado as
// an app, on phones (home screen) and computers (own window + Dock/taskbar).
//   Chrome/Edge (Android, Windows, Mac): the browser's own one-tap install
//     dialog via beforeinstallprompt.
//   iPhone/iPad: no such dialog, so Share -> Add to Home Screen steps.
//   Mac Safari: File -> Add to Dock steps.
//   Firefox desktop: can't install web apps; says which browsers can.
// The banner hides once installed (running standalone), on client-facing
// /share pages, and for good once dismissed. The sidebar's "Install app"
// button (InstallAppButton) reopens the steps any time, dismissed or not.

const DISMISS_KEY = "kado_install_prompt_dismissed";
const OPEN_EVENT = "kado:open-install";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

type Platform = "ios" | "android" | "other-mobile" | "mac-safari" | "desktop-chromium" | "desktop-other";

function detectPlatform(): Platform {
  const ua = navigator.userAgent;
  // iPadOS reports itself as a Mac; touch support gives it away.
  const isIos = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (isIos) return "ios";
  if (/Android/.test(ua)) return "android";
  if (/Mobi/.test(ua)) return "other-mobile";
  if (/Chrome|Chromium|Edg\//.test(ua) && !/OPR\//.test(ua)) return "desktop-chromium";
  if (/Macintosh/.test(ua) && /Safari/.test(ua) && !/Firefox/.test(ua)) return "mac-safari";
  return "desktop-other";
}

const isMobilePlatform = (p: Platform) => p === "ios" || p === "android" || p === "other-mobile";

function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    window.matchMedia("(display-mode: window-controls-overlay)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

interface DeviceInfo {
  platform: Platform;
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
const useDeviceInfo = () => useSyncExternalStore(noSubscribe, getDeviceInfo, () => null);

// Chrome/Edge fire beforeinstallprompt once, possibly before React mounts, so
// it's captured at module load and shared by the banner and sidebar button.
let deferredPrompt: BeforeInstallPromptEvent | null = null;
const promptListeners = new Set<() => void>();
const notifyPrompt = () => promptListeners.forEach((l) => l());
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault(); // no mini-infobar; we offer our own button
    deferredPrompt = e as BeforeInstallPromptEvent;
    notifyPrompt();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    notifyPrompt();
  });
}
const subscribePrompt = (cb: () => void) => {
  promptListeners.add(cb);
  return () => {
    promptListeners.delete(cb);
  };
};
const usePrompt = () => useSyncExternalStore(subscribePrompt, () => deferredPrompt, () => null);

// Sidebar entry: always available on a device that can install, until installed.
export function InstallAppButton({ className }: { className?: string }) {
  const device = useDeviceInfo();
  if (!device || device.standalone) return null;
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new CustomEvent(OPEN_EVENT))}
      className={className}
      title="Install Kado as an app"
    >
      <MonitorDown className="size-4" />
      <span>Install app</span>
    </button>
  );
}

async function runNativePrompt(): Promise<"accepted" | "dismissed" | null> {
  const evt = deferredPrompt;
  if (!evt) return null;
  await evt.prompt();
  const { outcome } = await evt.userChoice;
  deferredPrompt = null;
  notifyPrompt();
  return outcome;
}

export function InstallAppPrompt() {
  const pathname = usePathname();
  const device = useDeviceInfo();
  const deferred = usePrompt();
  const [hidden, setHidden] = useState(false);
  const [showSteps, setShowSteps] = useState(false);
  const platform = device?.platform ?? null;
  const iosNotSafari = device?.iosNotSafari ?? false;
  const mobile = platform ? isMobilePlatform(platform) : false;

  // Desktop Chrome/Edge only fire the install event when Kado isn't installed
  // yet, so the banner waits for it there (no nagging people who already
  // have the app). Mac Safari can't tell, so it shows until dismissed.
  // Firefox can't install, so no banner (the sidebar button explains).
  const offerable =
    !!platform && (mobile || platform === "mac-safari" || (platform === "desktop-chromium" && !!deferred));
  const visible =
    !!device && offerable && !device.standalone && !device.dismissed && !hidden && !pathname.startsWith("/share/") && !pathname.startsWith("/ica/");

  async function install() {
    const outcome = await runNativePrompt();
    if (outcome === "accepted") setHidden(true);
    // iOS, Mac Safari, Firefox, or a browser that didn't offer its own dialog.
    if (outcome === null) setShowSteps(true);
  }

  useEffect(() => {
    if ("serviceWorker" in navigator && process.env.NODE_ENV === "production") {
      navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch(() => {});
    }
    const open = async () => {
      const outcome = await runNativePrompt();
      if (outcome === "accepted") setHidden(true);
      if (outcome === null) setShowSteps(true);
    };
    const onInstalled = () => setHidden(true);
    window.addEventListener(OPEN_EVENT, open);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener(OPEN_EVENT, open);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  function dismiss() {
    try {
      localStorage.setItem(DISMISS_KEY, "1");
    } catch {}
    setHidden(true);
    setShowSteps(false);
  }

  return (
    <>
      {visible &&
        (mobile ? (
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
            <DismissButton onClick={dismiss} />
          </div>
        ) : (
          <div
            className="fixed right-4 bottom-4 z-[60] flex w-[22rem] items-start gap-3 rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-xl print:hidden"
            role="dialog"
            aria-label="Install the Kado app"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/icons/icon-192.png" alt="" className="size-10 shrink-0 rounded-[10px]" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold leading-tight">Install Kado on this computer</p>
              <p className="mt-0.5 text-xs leading-snug text-muted-foreground">
                Its own window and {platform === "mac-safari" ? "Dock" : "Dock / taskbar"} icon, no browser tabs.
              </p>
              <Button size="sm" onClick={install} className="mt-3">
                <MonitorDown className="size-4" />
                Download App
              </Button>
            </div>
            <DismissButton onClick={dismiss} />
          </div>
        ))}

      {showSteps && platform && (
        <div
          className="fixed inset-0 z-[70] flex items-end justify-center bg-black/60 p-3 sm:items-center print:hidden"
          onClick={() => setShowSteps(false)}
        >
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
              <DismissButton onClick={() => setShowSteps(false)} label="Close" />
            </div>

            {platform === "ios" && iosNotSafari && (
              <p className="mb-4 rounded-lg border border-status-warning/40 bg-status-warning/10 px-3 py-2 text-xs leading-snug">
                You&apos;re not in Safari. If you don&apos;t see &ldquo;Add to Home Screen&rdquo; below, copy this page&apos;s link and open it in <b>Safari</b>.
              </p>
            )}

            <InstallSteps platform={platform} iosNotSafari={iosNotSafari} />

            <div className="mt-5 flex items-center justify-between">
              {!device?.dismissed && !hidden ? (
                <button type="button" onClick={dismiss} className="text-xs text-muted-foreground underline underline-offset-2">
                  Don&apos;t show this again
                </button>
              ) : (
                <span />
              )}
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

function InstallSteps({ platform, iosNotSafari }: { platform: Platform; iosNotSafari: boolean }) {
  if (platform === "ios") {
    return (
      <ol className="flex flex-col gap-3 text-sm">
        <Step n={1} icon={<Share className="size-4" />}>
          Tap the <b>Share</b> button {iosNotSafari ? "in the toolbar" : "at the bottom of Safari (top on iPad)"}.
        </Step>
        <Step n={2} icon={<SquarePlus className="size-4" />}>
          Scroll down and tap <b>Add to Home Screen</b>.
        </Step>
        <Step n={3} icon={<span className="text-[11px] font-semibold">Add</span>}>
          Keep <b>Open as Web App</b> on, then tap <b>Add</b>.
        </Step>
      </ol>
    );
  }
  if (platform === "mac-safari") {
    return (
      <ol className="flex flex-col gap-3 text-sm">
        <Step n={1} icon={<span className="text-[11px] font-semibold">File</span>}>
          In the menu bar, click <b>File</b> (or the <b>Share</b> button in the toolbar).
        </Step>
        <Step n={2} icon={<SquarePlus className="size-4" />}>
          Click <b>Add to Dock…</b>
        </Step>
        <Step n={3} icon={<span className="text-[11px] font-semibold">Add</span>}>
          Click <b>Add</b>. Kado opens from your Dock in its own window. (Needs macOS Sonoma or newer.)
        </Step>
      </ol>
    );
  }
  if (platform === "desktop-chromium") {
    return (
      <ol className="flex flex-col gap-3 text-sm">
        <Step n={1} icon={<MonitorDown className="size-4" />}>
          Click the <b>install</b> icon at the right end of the address bar.
        </Step>
        <Step n={2} icon={<EllipsisVertical className="size-4" />}>
          No icon? Open the browser menu (⋮ or …) and choose <b>Install Kado</b> (Chrome: under <b>Cast, save and share</b>; Edge: under <b>Apps</b>).
        </Step>
        <Step n={3} icon={<Monitor className="size-4" />}>
          Click <b>Install</b>. Kado opens in its own window and can be pinned to your Dock or taskbar.
        </Step>
      </ol>
    );
  }
  if (platform === "desktop-other") {
    return (
      <p className="text-sm leading-snug">
        This browser can&apos;t install web apps. Open Kado in <b>Chrome</b> or <b>Edge</b> (Windows or Mac), or <b>Safari</b> on a Mac, then click{" "}
        <b>Install app</b> in the sidebar.
      </p>
    );
  }
  return (
    <ol className="flex flex-col gap-3 text-sm">
      <Step n={1} icon={<EllipsisVertical className="size-4" />}>
        Tap your browser&apos;s <b>menu</b> (⋮ at the top right).
      </Step>
      <Step n={2} icon={<Download className="size-4" />}>
        Tap <b>Install app</b> or <b>Add to Home screen</b>.
      </Step>
      <Step n={3} icon={<span className="text-[11px] font-semibold">OK</span>}>
        Confirm. Kado shows up on your home screen.
      </Step>
    </ol>
  );
}

function DismissButton({ onClick, label = "Dismiss" }: { onClick: () => void; label?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className="-mr-1 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
    >
      <X className="size-4" />
    </button>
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
