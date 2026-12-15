-- Tracking signals clear themselves (2026-12-14). 'resolved' = Kado saw the
-- problem go away (visits back, traffic back to normal, the platform's clicks
-- arriving again). 'dismissed' stays for a person closing it by hand.
ALTER TABLE tracking_health_signals DROP CONSTRAINT IF EXISTS tracking_health_signals_status_check;
ALTER TABLE tracking_health_signals
  ADD CONSTRAINT tracking_health_signals_status_check CHECK (status IN ('active', 'dismissed', 'resolved'));
