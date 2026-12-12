-- "Dismiss" on the new-versions to-do under a winning ad (2026-12-12): the
-- to-do stays away for the same 21 days as a finished request.
ALTER TABLE ad_variation_requests DROP CONSTRAINT IF EXISTS ad_variation_requests_status_check;
ALTER TABLE ad_variation_requests ADD CONSTRAINT ad_variation_requests_status_check CHECK (status IN ('queued', 'made', 'failed', 'dismissed'));
