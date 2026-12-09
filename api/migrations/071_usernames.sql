-- 2026-12-08: optional username, so a login can be email OR username.
-- Stored lowercase; unique.
ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_uniq ON users (username) WHERE username IS NOT NULL;
