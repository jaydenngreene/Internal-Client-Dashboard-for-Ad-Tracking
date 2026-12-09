import type { MetadataRoute } from "next";

// Installable app (Add to Home Screen / Install app). Served at
// /manifest.webmanifest with no login needed, so phones can read it before
// sign-in; the app itself is still behind the login.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Kado",
    short_name: "Kado",
    description: "Full-funnel ad attribution and ROAS reporting",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#0a0e17",
    theme_color: "#0a0e17",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
