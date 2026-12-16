-- Creative performance tab (2026-12-15, Jayden). Extra Meta video and click
-- numbers per ad per day, for hook rate, hold rate, retention and watch time.
-- All nullable: rows synced before this, statics and non-Meta platforms stay NULL.
ALTER TABLE ad_costs
  -- ThruPlays: plays to 15 seconds, or to the end if shorter.
  ADD COLUMN IF NOT EXISTS video_thruplays INTEGER,
  ADD COLUMN IF NOT EXISTS video_p95_watched INTEGER,
  -- Meta's average seconds watched per play that day (weight by video_plays to combine days).
  ADD COLUMN IF NOT EXISTS video_avg_watch_sec NUMERIC(10, 2),
  -- Clicks that leave Meta for the site.
  ADD COLUMN IF NOT EXISTS outbound_clicks INTEGER,
  -- The video's length in seconds (Meta video node), for average % watched.
  ADD COLUMN IF NOT EXISTS creative_video_length_sec NUMERIC(10, 2);
