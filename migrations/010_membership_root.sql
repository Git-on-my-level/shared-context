-- Apply after 009 as the Worker login, in one transaction (psql -1).
SET LOCAL search_path = public;

-- Preserve both existing circle access and pending direct adds on first sign-in.
INSERT INTO workspace_members(workspace_id,email,user_id,role,invited_by)
SELECT DISTINCT ON (c.workspace_id,m.email) c.workspace_id,m.email,m.user_id,'member',m.invited_by
FROM circle_members m JOIN circles c ON c.id=m.circle_id
ORDER BY c.workspace_id,m.email,(m.user_id IS NULL),m.created_at,c.id
ON CONFLICT(workspace_id,email) DO NOTHING;
