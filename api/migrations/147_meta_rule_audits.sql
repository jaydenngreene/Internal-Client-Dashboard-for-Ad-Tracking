-- SOP features (2026-12-14, Agent 4). Weekly read-only audit of each client's
-- Meta automated rules (GET adrules_library). Flags rules that touch TEST_
-- campaigns, rules that turn things back on, and thresholds that don't match
-- the rulebook. One row per client per ET week (week_of = that Monday).
CREATE TABLE IF NOT EXISTS meta_rule_audits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  week_of DATE NOT NULL,
  rule_count INTEGER NOT NULL DEFAULT 0,
  findings JSONB NOT NULL DEFAULT '[]'::jsonb,
  rules JSONB NOT NULL DEFAULT '[]'::jsonb,
  error TEXT,
  posted BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, week_of)
);
