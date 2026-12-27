-- Data only. Names auto-created workspaces after their creator so shared ones can be told apart.
-- Touches only workspaces still called "Personal" under their generated slug. Slugs never change.
SET LOCAL search_path = public;

UPDATE workspaces w
SET name = left(btrim(split_part(u.display_name, '@', 1)), 60) || '’s workspace'
FROM users u
WHERE u.id = w.created_by
  AND w.name = 'Personal'
  AND w.slug ~ '^personal-[0-9a-f-]{36}$'
  AND btrim(split_part(u.display_name, '@', 1)) <> ''
  AND EXISTS (
    SELECT 1 FROM workspace_members m
    WHERE m.workspace_id = w.id AND m.user_id = u.id AND m.role = 'owner'
  );
