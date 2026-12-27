-- Data only. Names auto-created workspaces after their creator so shared ones can be told apart.
-- Touches only workspaces still called "Personal" under their generated slug. Slugs never change.
SET LOCAL search_path = public;

WITH cleaned AS (
  SELECT
    u.id,
    btrim(
      left(
        btrim(
          split_part(
            btrim(
              regexp_replace(
                regexp_replace(
                  regexp_replace(normalize(u.display_name, NFKC), E'[[:cntrl:][:space:]\u2066-\u2069]+', ' ', 'g'),
                  '[<>"`]', '', 'g'
                ),
                '\s+', ' ', 'g'
              )
            ),
            '@',
            1
          )
        ),
        60
      )
    ) AS base_name
  FROM users u
)
UPDATE workspaces w
SET name = c.base_name || '’s workspace'
FROM cleaned c
WHERE c.id = w.created_by
  AND w.name = 'Personal'
  AND w.slug ~ '^personal-[0-9a-f-]{36}$'
  AND c.base_name <> ''
  AND EXISTS (
    SELECT 1 FROM workspace_members m
    WHERE m.workspace_id = w.id AND m.user_id = c.id AND m.role = 'owner'
  );
