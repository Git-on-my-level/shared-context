-- Existing codes and old Workers continue to use circle_id exclusively.
-- An old Worker rejects a workspace code because it cannot authorize a null circle.
ALTER TABLE public.oauth_codes
  ADD COLUMN workspace_id uuid REFERENCES public.workspaces,
  ALTER COLUMN circle_id DROP NOT NULL,
  ADD CONSTRAINT oauth_codes_one_target CHECK ((circle_id IS NULL) <> (workspace_id IS NULL));
