-- One rulebook (2026-12-14, Jayden). Every threshold the rules use has a
-- default in api/src/lib/rulebook/defaults.ts. A client's own values live
-- here, only for the keys it overrides, so a changed default still reaches
-- every client that didn't set its own. Each change is logged.
CREATE TABLE IF NOT EXISTS client_rule_settings (
  client_id UUID PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
  overrides JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(overrides) = 'object'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS client_rule_settings_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  old_value JSONB,
  new_value JSONB,
  changed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  changed_by_label TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS client_rule_settings_log_client_idx ON client_rule_settings_log (client_id, created_at DESC);

-- DW Appeal refreshes creative around frequency 2.5 to 3.5 (its rules file),
-- stored as data: cold 2.5, warm 3.5.
INSERT INTO client_rule_settings (client_id, overrides)
SELECT id, '{"fatigueFrequencyCold": 2.5, "fatigueFrequencyWarm": 3.5}'::jsonb FROM clients WHERE name = 'DW Appeal'
ON CONFLICT (client_id) DO NOTHING;

INSERT INTO client_rule_settings_log (client_id, key, old_value, new_value, changed_by_label)
SELECT c.id, k.key, NULL, k.value, 'Seeded (DW Appeal rules file)'
FROM clients c
CROSS JOIN (VALUES ('fatigueFrequencyCold', '2.5'::jsonb), ('fatigueFrequencyWarm', '3.5'::jsonb)) AS k(key, value)
WHERE c.name = 'DW Appeal'
  AND NOT EXISTS (SELECT 1 FROM client_rule_settings_log l WHERE l.client_id = c.id AND l.key = k.key);
