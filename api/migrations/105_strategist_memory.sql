-- Creative strategist memory (2026-12-14). Extends the angle bank and concept
-- log instead of adding new ones, and adds the weekly plan the strategist
-- approves. Nothing here changes creative-testing until plan_required is on.

-- Angle bank: where an angle came from and the proof behind it.
-- 'proposed' = suggested by research, not usable by a batch until a
-- strategist accepts it (then it becomes 'untested').
ALTER TABLE creative_angles ADD COLUMN IF NOT EXISTS source TEXT
  CHECK (source IN ('own_winner', 'customer_voice', 'competitor', 'trend', 'strategist'));
ALTER TABLE creative_angles ADD COLUMN IF NOT EXISTS evidence JSONB NOT NULL DEFAULT '[]';
ALTER TABLE creative_angles ADD COLUMN IF NOT EXISTS proposed_by TEXT;
ALTER TABLE creative_angles ADD COLUMN IF NOT EXISTS accepted_by TEXT; -- Slack user id
ALTER TABLE creative_angles ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'creative_angles'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%untested%'
  LOOP
    EXECUTE format('ALTER TABLE creative_angles DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE creative_angles ADD CONSTRAINT creative_angles_status_check
  CHECK (status IN ('proposed', 'untested', 'testing', 'proven', 'retired'));

-- Concept log: why it won or lost, drafted by the agent, confirmed by a person.
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS why_note TEXT;
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS why_drafted_at TIMESTAMPTZ;
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS why_confirmed_by TEXT; -- Slack user id
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS why_confirmed_at TIMESTAMPTZ;

-- Weekly plan: one row per concept the agent proposes. The strategist
-- approves, edits, rejects or swaps each one before anything is built.
CREATE TABLE IF NOT EXISTS creative_plan_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  week_of DATE NOT NULL, -- the launch Monday
  rank SMALLINT NOT NULL,
  angle_id UUID REFERENCES creative_angles(id),
  concept TEXT NOT NULL,
  format TEXT,
  hook TEXT,
  on_image_headline TEXT,
  primary_text_idea TEXT,
  products JSONB NOT NULL DEFAULT '[]',
  evidence JSONB NOT NULL DEFAULT '[]',
  why_it_could_win TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'approved', 'edited', 'rejected', 'swapped_out', 'built')),
  strategist_edit JSONB, -- {before: {...}, after: {...}}
  reject_reason TEXT,
  decided_by TEXT, -- Slack user id
  decided_at TIMESTAMPTZ,
  slack_ts TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, week_of, rank)
);
CREATE INDEX IF NOT EXISTS creative_plan_items_client_week ON creative_plan_items (client_id, week_of DESC);

ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS plan_item_id UUID REFERENCES creative_plan_items(id);

-- Off for every client until the switchover is approved.
ALTER TABLE creative_settings ADD COLUMN IF NOT EXISTS plan_required BOOLEAN NOT NULL DEFAULT FALSE;
