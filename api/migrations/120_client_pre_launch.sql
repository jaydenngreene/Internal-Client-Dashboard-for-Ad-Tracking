-- Pre-launch clients (2026-12-14). A brand that isn't selling yet (OKO until
-- launch) has no traffic to watch, so tracking alerts for it are noise.
-- pre_launch is set by a person in Settings. Tracking alerts stay muted only
-- while the client also has no ad spend in the last 7 days
-- (lib/prelaunch.ts), so they come back on their own at launch, even if
-- nobody turns the switch off.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS pre_launch BOOLEAN NOT NULL DEFAULT false;
