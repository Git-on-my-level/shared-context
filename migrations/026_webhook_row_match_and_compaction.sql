-- lock-checked: build the partial index in the same bounded migration as the nullable column.
-- 023 already accounts for UPDATE on commits and DELETE on commit_changes. The table grants
-- from 024 cover these columns without granting any new access to the SQL executor.
ALTER TABLE public.commits ADD COLUMN IF NOT EXISTS compacted_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_commits_uncompacted_created
  ON public.commits (created_at) WHERE compacted_at IS NULL;

ALTER TABLE public.circle_webhooks ADD COLUMN IF NOT EXISTS row_match jsonb;
