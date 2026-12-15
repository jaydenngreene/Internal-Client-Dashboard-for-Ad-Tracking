-- One rulebook, step 3 (2026-12-14, Jayden). Every morning at 4:45 AM ET the
-- rulebook_evaluate job judges every ad, ad set and campaign once and saves
-- the verdicts here. Every card, /daily and the brief read these rows, so they
-- can never disagree. Each verdict keeps the rule's name and the numbers that
-- decided it (on the decision source), with the other source's beside them.

-- One row per client per ET morning: did the evaluation finish, on which
-- numbers, against which target.
CREATE TABLE IF NOT EXISTS rule_evaluations (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  as_of DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
  decision_source TEXT CHECK (decision_source IN ('kado', 'meta')),
  tracking_ratio NUMERIC(8, 4),
  target JSONB,
  settings JSONB,
  verdict_count INTEGER NOT NULL DEFAULT 0,
  data_label TEXT,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (client_id, as_of)
);

CREATE TABLE IF NOT EXISTS rule_verdicts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  as_of DATE NOT NULL,
  platform TEXT NOT NULL DEFAULT 'facebook_ads',
  level TEXT NOT NULL CHECK (level IN ('ad', 'adset', 'campaign')),
  entity_id TEXT NOT NULL,
  entity_name TEXT,
  campaign_id TEXT,
  campaign_name TEXT,
  adset_id TEXT,
  rule_id TEXT NOT NULL,
  rule_name TEXT NOT NULL,
  action TEXT NOT NULL,
  decision_source TEXT NOT NULL CHECK (decision_source IN ('kado', 'meta')),
  numbers JSONB NOT NULL DEFAULT '[]'::jsonb,
  other_numbers JSONB NOT NULL DEFAULT '[]'::jsonb,
  step NUMERIC(6, 4),
  new_daily_budget NUMERIC(12, 2),
  recheck_on DATE,
  options TEXT[],
  blocked TEXT,
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, as_of, level, entity_id, rule_id)
);
CREATE INDEX IF NOT EXISTS rule_verdicts_client_day_idx ON rule_verdicts (client_id, as_of, action);
CREATE INDEX IF NOT EXISTS rule_verdicts_entity_idx ON rule_verdicts (client_id, entity_id, as_of DESC);

-- Which numbers decide for each client right now. The tracking warning posts
-- once per change of source (Kado tracked vs Meta), not every morning.
CREATE TABLE IF NOT EXISTS decision_source_state (
  client_id UUID PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('kado', 'meta')),
  tracking_ok BOOLEAN NOT NULL DEFAULT TRUE,
  ratio NUMERIC(8, 4),
  kado_purchases INTEGER,
  meta_purchases INTEGER,
  reason TEXT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  warned_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
