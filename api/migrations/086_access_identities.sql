-- Access identities per Kado user (2026-12-11).
-- When a client joins their #client- channel, Kado's welcome lists who on the
-- team to add on each platform. These are what the client invites:
--   access_email      the email clients invite on Shopify, Klaviyo, Google and
--                     TikTok. Empty = use the login email (users.email).
--   meta_business_id  the person's Meta Business portfolio ID (digits), for
--                     Meta partner requests. business.facebook.com > Settings > Business info.
ALTER TABLE users ADD COLUMN IF NOT EXISTS access_email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS meta_business_id TEXT;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_meta_business_id_check;
ALTER TABLE users ADD CONSTRAINT users_meta_business_id_check
  CHECK (meta_business_id IS NULL OR meta_business_id ~ '^[0-9]{5,20}$');
