-- 2026-12-08: the activity log lost every trace of a deleted client. Its rows
-- cascaded away with the client, and the "client deleted" entry itself failed
-- its foreign key (the client was already gone), so a delete left no record.
-- Keep history when a client is deleted; the delete entry names the client in
-- `details` and carries no client_id.
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_client_id_fkey;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_client_id_fkey
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE SET NULL;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS client_name TEXT;
