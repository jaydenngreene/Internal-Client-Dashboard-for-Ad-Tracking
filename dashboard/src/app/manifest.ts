import type { MetadataRoute } from "next";

// Installable app (Add to Home Screen / Install app). Served at
// /manifest.webmanifest with no login needed, so phones can read it before
// sign-in; the app itself is still behind the login.
// Link capturing: on Android (installed from Chrome) and Chrome/Edge on
// desktop, a Kado link (e.g. "Open in Kado" in Slack) opens in the installed
// app instead of a browser tab, reusing the open app window. iOS doesn't
// allow this for home-screen web apps (only App Store apps get it).
type LinkCapturing = {
  handle_links?: "auto" | "preferred" | "not-preferred";
  launch_handler?: { client_mode: string | string[] };
};

export default function manifest(): MetadataRoute.Manifest & LinkCapturing {
  return {
    name: "Kado",
    short_name: "Kado",
    description: "Full-funnel ad attribution and ROAS reporting",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    handle_links: "preferred",
    launch_handler: { client_mode: ["navigate-existing", "auto"] },
    background_color: "#0a0e17",
    theme_color: "#0a0e17",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
