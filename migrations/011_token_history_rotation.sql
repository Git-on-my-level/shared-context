ALTER TABLE commits ADD COLUMN IF NOT EXISTS author_token_id uuid;
CREATE INDEX IF NOT EXISTS commits_author_token_history
  ON commits (circle_id, author_token_id, created_at DESC)
  WHERE author_token_id IS NOT NULL;

ALTER TABLE bootstrap_tokens ADD COLUMN IF NOT EXISTS setup_code text;
REVOKE ALL ON bootstrap_tokens FROM PUBLIC, shared_context_sql_exec;
