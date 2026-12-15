-- Fix: setup_checklist_client failed with: column "item_keys" does not exist.
-- run.ts reads and writes slack_setup_checklists.item_keys (the item keys the
-- live client checklist message was posted with), but migration 092 never
-- created the column. Additive only: no data is changed or deleted. NULL
-- means "unknown", which the code already handles.
ALTER TABLE slack_setup_checklists ADD COLUMN IF NOT EXISTS item_keys TEXT[];
