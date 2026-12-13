-- Demo brands (2026-12-12): sample data in their own workspace, for Meta's app
-- reviewers. Kept out of the agents' client list, health checks, alerts,
-- emails and scheduled reports.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
