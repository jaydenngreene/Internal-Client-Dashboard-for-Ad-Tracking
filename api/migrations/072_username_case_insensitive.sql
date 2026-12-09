-- 2026-12-08: "jayden" and "Jayden" are the same username. The API already
-- lowercases on save and at login; these make the database enforce it too.
UPDATE users SET username = lower(username) WHERE username IS NOT NULL AND username <> lower(username);
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_username_lowercase;
ALTER TABLE users ADD CONSTRAINT users_username_lowercase CHECK (username = lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_uniq ON users (lower(username)) WHERE username IS NOT NULL;
