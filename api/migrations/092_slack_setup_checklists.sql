-- Onboarding checklists in Slack (2026-12-11).
--
-- 1. The client ticks setup items in #client-<brand>. A client tick is
--    "client says done" until a GCG person confirms it (done) or unticks it
--    (back to todo, and Kado tells the client in the thread).
ALTER TABLE client_setup_items DROP CONSTRAINT IF EXISTS client_setup_items_status_check;
ALTER TABLE client_setup_items ADD CONSTRAINT client_setup_items_status_check
  CHECK (status IN ('done', 'not_needed', 'client_done'));

-- Clients ship samples to creators themselves: the item is gone.
DELETE FROM client_setup_items WHERE item_key = 'product_samples';

-- 2. The live checklist message per client and side. Each weekday the old
--    message is updated to "Moved to today" and a fresh one is posted, so
--    there is only ever one live list. Day counts start at started_at.
CREATE TABLE IF NOT EXISTS slack_setup_checklists (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  side TEXT NOT NULL CHECK (side IN ('client', 'team')),
  channel_id TEXT NOT NULL,
  message_ts TEXT,
  -- The welcome post keeps its intro when it is moved; daily posts have none.
  intro TEXT,
  -- ET day the live message was posted (one post per weekday).
  posted_on DATE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- When "All set, thank you!" was posted (client side). Cleared if an item reopens.
  finished_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, side)
);

-- 3. Messages and files Kado posted in #gcg-employee-onboarding, so a re-post
--    deletes Kado's old copies first (never anyone else's posts).
CREATE TABLE IF NOT EXISTS onboarding_channel_posts (
  id BIGSERIAL PRIMARY KEY,
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('message', 'file')),
  ref TEXT NOT NULL,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (channel_id, kind, ref)
);
