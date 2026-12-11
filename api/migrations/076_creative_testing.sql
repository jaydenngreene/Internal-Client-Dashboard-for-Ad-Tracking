-- Creative testing system (2026-12-11): volume static testing on Meta.
-- The creative agent plans and writes concepts; the team approves each ad set
-- in Slack; Kado builds it in Meta and judges the results.

-- Results the spec judges statics on, from Meta's insights.
ALTER TABLE ad_costs ADD COLUMN IF NOT EXISTS link_clicks INTEGER;
ALTER TABLE ad_costs ADD COLUMN IF NOT EXISTS add_to_carts INTEGER;

-- Per client settings (one row per client). Empty budget / CPA fall back to
-- Kado's target and 25% of 30-day spend.
CREATE TABLE IF NOT EXISTS creative_settings (
  client_id UUID PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  -- standard: every ad gets ~2x target CPA. volume: launch ~2x what the
  -- budget can judge every week and let Meta pick; ignored ads are "unread".
  test_mode TEXT NOT NULL DEFAULT 'standard' CHECK (test_mode IN ('standard', 'volume')),
  brand_code TEXT, -- used in campaign names: TEST_COLD_<brand_code>
  cold_test_budget NUMERIC(10, 2), -- monthly
  cold_target_cpa NUMERIC(10, 2),
  rt_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  rt_test_budget NUMERIC(10, 2),
  rt_target_cpa NUMERIC(10, 2),
  target_roas NUMERIC(6, 2),
  launch_weekday SMALLINT NOT NULL DEFAULT 1 CHECK (launch_weekday BETWEEN 0 AND 6), -- 1 = Monday
  regulated BOOLEAN NOT NULL DEFAULT FALSE,
  comparison_approved BOOLEAN NOT NULL DEFAULT FALSE,
  exclude_purchasers BOOLEAN NOT NULL DEFAULT FALSE,
  countries TEXT[] NOT NULL DEFAULT '{US}',
  min_age SMALLINT NOT NULL DEFAULT 18,
  pixel_id TEXT,
  page_id TEXT,
  instagram_actor_id TEXT,
  image_model TEXT NOT NULL DEFAULT 'nano_banana_3',
  -- Meta campaign ids once Kado has created them.
  -- Link tags on every ad Kado builds. NULL = the standard set (metaBuilder.ts
  -- STANDARD_URL_TAGS): ids, which Kado matches exactly to ad_costs.
  url_tags TEXT,
  test_cold_campaign_id TEXT,
  scale_cold_campaign_id TEXT,
  test_rt_campaign_id TEXT,
  scale_rt_campaign_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Angle bank: one row per angle.
CREATE TABLE IF NOT EXISTS creative_angles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  angle_type TEXT NOT NULL CHECK (angle_type IN ('pain', 'desire', 'objection', 'use_case', 'identity', 'comparison', 'social_proof', 'gifting', 'seasonal')),
  core_message TEXT NOT NULL,
  ica_segment TEXT,
  status TEXT NOT NULL DEFAULT 'untested' CHECK (status IN ('untested', 'testing', 'proven', 'retired')),
  first_tested_week TEXT,
  retired_at DATE,
  revisit_of UUID REFERENCES creative_angles(id),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, name)
);

-- Ad sets the system proposes and builds (test batches and winner ad sets).
CREATE TABLE IF NOT EXISTS creative_adsets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'test' CHECK (kind IN ('test', 'winner')),
  name TEXT NOT NULL,
  audience TEXT NOT NULL,
  slot SMALLINT,
  angle_id UUID REFERENCES creative_angles(id),
  launch_date DATE NOT NULL,
  daily_budget NUMERIC(10, 2),
  status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (status IN ('pending_approval', 'approved', 'rejected', 'building', 'live', 'failed', 'manual_done', 'ended')),
  meta_campaign_id TEXT,
  meta_adset_id TEXT,
  slack_ts TEXT,
  decided_by TEXT, -- Slack user id
  decided_at TIMESTAMPTZ,
  reject_note TEXT,
  -- A rejected ad set is never scrapped: the agent redoes it for the same
  -- slot and launch date, so weekly volume stays what the plan says.
  redo_of UUID REFERENCES creative_adsets(id),
  redo_round SMALLINT NOT NULL DEFAULT 0,
  error TEXT,
  -- The media buyer's to-do when Kado couldn't post it to Meta: ticking it
  -- marks the ad set manual_done.
  manual_todo_id UUID,
  built_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, name)
);

-- Concept log: one row per ad. The row is written before the ad is made.
CREATE TABLE IF NOT EXISTS creative_concepts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  concept_id TEXT NOT NULL, -- the ad name
  adset_id UUID REFERENCES creative_adsets(id) ON DELETE SET NULL,
  launch_date DATE,
  audience TEXT NOT NULL,
  angle_id UUID REFERENCES creative_angles(id),
  ica_segment TEXT,
  awareness TEXT CHECK (awareness IN ('unaware', 'problem_aware', 'solution_aware', 'product_aware', 'most_aware')),
  concept TEXT NOT NULL,
  format TEXT NOT NULL,
  hook_type TEXT NOT NULL,
  on_image_headline TEXT NOT NULL,
  primary_text TEXT NOT NULL,
  ad_headline TEXT NOT NULL,
  ad_description TEXT NOT NULL,
  presentation TEXT NOT NULL,
  background_hex TEXT,
  scene TEXT,
  offer_framing TEXT NOT NULL DEFAULT 'none',
  products JSONB NOT NULL DEFAULT '[]', -- [{handle, title, url}]
  landing_url TEXT NOT NULL,
  closest_concept_id TEXT,
  closest_differs TEXT[],
  compliance TEXT NOT NULL CHECK (compliance IN ('pass', 'revised', 'needs_client_approval')),
  compliance_note TEXT,
  image_url TEXT, -- 4:5 final (metadata stripped)
  image_url_916 TEXT, -- 9:16 export
  meta_ad_id TEXT,
  meta_creative_id TEXT,
  meta_post_id TEXT,
  result TEXT CHECK (result IN ('winner', 'watch', 'killed', 'unread', 'rejected_by_meta')),
  -- Volume mode: an unread ad may be relaunched once, in a later ad set.
  relaunch_of TEXT,
  result_reason TEXT,
  watch_since DATE,
  graduated_to TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, concept_id)
);

CREATE INDEX IF NOT EXISTS idx_creative_concepts_client_angle ON creative_concepts(client_id, angle_id);
CREATE INDEX IF NOT EXISTS idx_creative_concepts_meta_ad ON creative_concepts(client_id, meta_ad_id);
CREATE INDEX IF NOT EXISTS idx_creative_adsets_client_status ON creative_adsets(client_id, status);
