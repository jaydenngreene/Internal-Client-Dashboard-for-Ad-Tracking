-- Account lead role (2026-12-11).
-- The media buyer's boss: everything a media buyer can do, plus managing who
-- is on the clients they're on (adding / removing collaborators).
-- Ranking, lowest to highest:
--   viewer < creative_strategist < media_buyer < account_lead < admin < owner

ALTER TABLE team_members DROP CONSTRAINT IF EXISTS team_members_role_check;
ALTER TABLE team_members ADD CONSTRAINT team_members_role_check
  CHECK (role IN ('admin', 'account_lead', 'media_buyer', 'creative_strategist', 'viewer'));

ALTER TABLE client_collaborators DROP CONSTRAINT IF EXISTS client_collaborators_role_check;
ALTER TABLE client_collaborators ADD CONSTRAINT client_collaborators_role_check
  CHECK (role IN ('admin', 'account_lead', 'media_buyer', 'creative_strategist', 'viewer'));

ALTER TABLE team_invites DROP CONSTRAINT IF EXISTS team_invites_role_check;
ALTER TABLE team_invites ADD CONSTRAINT team_invites_role_check
  CHECK (role IN ('admin', 'account_lead', 'media_buyer', 'creative_strategist', 'viewer'));
