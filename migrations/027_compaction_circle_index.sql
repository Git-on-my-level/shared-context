-- lock-checked: replace the global partial index in one bounded transaction, building the new index first.
CREATE INDEX IF NOT EXISTS idx_commits_circle_uncompacted_created
  ON public.commits (circle_id, created_at, id) WHERE compacted_at IS NULL;
DROP INDEX IF EXISTS public.idx_commits_uncompacted_created;
