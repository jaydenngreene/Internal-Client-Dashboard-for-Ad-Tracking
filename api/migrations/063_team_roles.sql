-- 2026-12-08: team + roles.
--
-- Names, so the activity log and team lists show people, not emails.
ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name TEXT;

-- Roles, lowest to highest: viewer < creative_strategist < media_buyer < admin.
-- The client's owner (clients.owner_user_id) sits above all of them.
--   viewer              sees everything, changes nothing
--   creative_strategist sees everything, can manage creative tags / fatigue
--   media_buyer         + confirm pauses & budget changes (these act on the
--                         real ad accounts), targets, goals, costs, tests
--   admin               + every setting, and inviting / managing people

-- Agency-wide team: membership in the agency owned by owner_user_id. With
-- all_clients = true the member sees every client that owner has, including
-- ones added later. Admins are always all_clients.
CREATE TABLE IF NOT EXISTS team_members (
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('admin', 'media_buyer', 'creative_strategist', 'viewer')),
  all_clients BOOLEAN NOT NULL DEFAULT true,
  added_by UUID REFERENCES users(id) ON DELETE SET NULL,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_user_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_team_members_user ON team_members(user_id);

-- Per-client access now carries a role. Existing collaborators had full access
-- minus sharing; media_buyer is the closest role that can't invite anyone.
ALTER TABLE client_collaborators ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'media_buyer';
ALTER TABLE client_collaborators DROP CONSTRAINT IF EXISTS client_collaborators_role_check;
ALTER TABLE client_collaborators ADD CONSTRAINT client_collaborators_role_check
  CHECK (role IN ('admin', 'media_buyer', 'creative_strategist', 'viewer'));

-- Email invites. The person sets their own password from the link. Scope is
-- either the whole agency (all_clients) or the listed client_ids.
CREATE TABLE IF NOT EXISTS team_invites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'media_buyer', 'creative_strategist', 'viewer')),
  all_clients BOOLEAN NOT NULL DEFAULT true,
  client_ids UUID[] NOT NULL DEFAULT '{}',
  token_hash TEXT NOT NULL UNIQUE,
  invited_by UUID REFERENCES users(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_team_invites_owner ON team_invites(owner_user_id);
