import type { NextConfig } from "next";
import path from "path";

// One id per deploy (the git commit on Vercel), baked into both the client
// bundle and /api/version, so a running app can tell a newer deploy is live.
const buildId = process.env.VERCEL_GIT_COMMIT_SHA || `local-${Date.now()}`;

const nextConfig: NextConfig = {
  env: { NEXT_PUBLIC_BUILD_ID: buildId },
  turbopack: {
    root: path.join(__dirname, ".."),
  },
  async headers() {
    return [
      {
        // The service worker must never be cached itself, or app updates
        // would get stuck behind an old copy.
        source: "/sw.js",
        headers: [
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
};

export default nextConfig;
