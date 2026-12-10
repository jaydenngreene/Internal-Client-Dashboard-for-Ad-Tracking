-- The day GCG started working with a client (2026-12-10). The agency
-- overview's "revenue since GCG" total only counts orders on or after it, so a
-- client who was already selling before signing doesn't inflate GCG's number.
-- Null = not set; that client is left out of the total until it is.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS gcg_start_date DATE;
