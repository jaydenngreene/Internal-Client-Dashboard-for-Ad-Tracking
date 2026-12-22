-- Ads uploaded from the dashboard (2026-12-21, Jayden): the Upload ads tab on
-- a client's page does what /kado-ad does, without Slack. Those rows have no
-- Slack person or channel, so both become optional, and `source` says where
-- the ad came from. Slack rows keep 'slack' (the default).
ALTER TABLE slack_video_ads ALTER COLUMN slack_user_id DROP NOT NULL;
ALTER TABLE slack_video_ads ALTER COLUMN slack_channel_id DROP NOT NULL;
ALTER TABLE slack_video_ads
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'slack' CHECK (source IN ('slack', 'dashboard'));
