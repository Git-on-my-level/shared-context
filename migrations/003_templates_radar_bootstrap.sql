-- Apply after 002 as the Worker login, in one transaction (psql -1). Safe to re-run.
SET LOCAL search_path = public;

-- Existing circles keep agent DDL. The API turns it off for newly seeded template circles.
ALTER TABLE circles ADD COLUMN IF NOT EXISTS allow_agent_ddl boolean NOT NULL DEFAULT true;

-- Short-lived, single-use setup codes (scb_...) exchanged once for a scoped sc_ bearer token.
-- Only the SHA-256 hash is stored. The minted grant mirrors agent_tokens.
CREATE TABLE IF NOT EXISTS bootstrap_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text UNIQUE NOT NULL,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  workspace_id uuid REFERENCES workspaces ON DELETE CASCADE,
  label text NOT NULL,
  allowed_circle_ids uuid[] NOT NULL,
  scopes text[] NOT NULL CHECK (scopes <@ ARRAY['read','write'] AND 'read'=ANY(scopes)),
  token_expires_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  used_at timestamptz,
  agent_token_id uuid REFERENCES agent_tokens ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bootstrap_tokens_user ON bootstrap_tokens(user_id,created_at DESC);

-- Radar: per-table write recency without scanning whole circle histories.
CREATE INDEX IF NOT EXISTS commit_changes_by_table ON commit_changes(circle_id,table_name,created_at);

REVOKE ALL ON bootstrap_tokens FROM PUBLIC, shared_context_sql_exec;
