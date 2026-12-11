-- Creative testing (2026-12-11): design elements tested as variables, results,
-- graduation and pausing.

-- Every line of text on the ad besides the headline (tagline, domain, CTA
-- button text, "Black owned", catalog claim), approved with the copy and
-- checked against the finished image word for word.
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS on_image_extra TEXT[] NOT NULL DEFAULT '{}';
-- Which design elements the ad carries (creativeTesting/elements.ts), so
-- Kado can compare ads with and without each one.
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS elements TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS result_at TIMESTAMPTZ;
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS result_by TEXT;
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS graduated_at TIMESTAMPTZ;
-- The winner's ad in the SCALE campaign (same post, so likes and comments carry over).
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS scale_ad_id TEXT;

-- Starting daily budget of the SCALE campaign (CBO) when Kado creates it.
-- NULL: the first graduating winner's test ad set budget.
ALTER TABLE creative_settings ADD COLUMN IF NOT EXISTS scale_daily_budget NUMERIC(10, 2);
-- Kado pauses killed and unread test ads in Meta itself (only inside the
-- TEST_ campaign it built). Off: it only reports them.
ALTER TABLE creative_settings ADD COLUMN IF NOT EXISTS auto_pause_kills BOOLEAN NOT NULL DEFAULT TRUE;
-- The green "winner" post's Slack message, so the Graduate button can be found later.
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS winner_posted_at TIMESTAMPTZ;
