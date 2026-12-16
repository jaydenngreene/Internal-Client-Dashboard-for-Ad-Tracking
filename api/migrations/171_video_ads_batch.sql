-- Video ads from Slack, several at once (2026-12-16, Jayden): one form can make
-- up to 6 video ads (one row each, sharing batch_id) and a new campaign for
-- them (placement new_campaign, funnel_stage TOF/MOF/BOF).
ALTER TABLE slack_video_ads DROP CONSTRAINT IF EXISTS slack_video_ads_placement_check;
ALTER TABLE slack_video_ads ADD CONSTRAINT slack_video_ads_placement_check CHECK (placement IN ('existing_adset', 'new_adset', 'new_campaign'));
ALTER TABLE slack_video_ads
  ADD COLUMN IF NOT EXISTS batch_id UUID,
  ADD COLUMN IF NOT EXISTS funnel_stage TEXT CHECK (funnel_stage IS NULL OR funnel_stage IN ('TOF', 'MOF', 'BOF'));
CREATE INDEX IF NOT EXISTS slack_video_ads_batch_idx ON slack_video_ads (batch_id);
