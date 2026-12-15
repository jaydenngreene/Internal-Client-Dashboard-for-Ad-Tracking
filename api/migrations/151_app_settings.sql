-- Agency-wide settings (2026-12-14, Agent 2). Team allowlist:
--   gcg_email_domains: only these email domains may get a Kado login, and
--     only these may receive alert emails.
--   team_alert_phones: the only numbers alert SMS may go to. Empty = not yet
--     configured: SMS is allowed and logged until someone fills it in.
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO app_settings (key, value) VALUES
  ('gcg_email_domains', '["partnerwithgcg.com"]'::jsonb),
  ('team_alert_phones', '[]'::jsonb)
ON CONFLICT (key) DO NOTHING;
