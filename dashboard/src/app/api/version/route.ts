// Which build of the dashboard this deployment is. The app compares it with
// the build it's running (AppUpdater) and reloads itself when a newer deploy
// is live, so the installed home-screen app never gets stuck on an old copy.
export function GET() {
  return Response.json(
    { build: process.env.NEXT_PUBLIC_BUILD_ID ?? null },
    { headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}
