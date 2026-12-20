-- Apply after 001 as the Worker login, in one transaction (psql -1).
SET LOCAL search_path = public;

CREATE TABLE IF NOT EXISTS workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text UNIQUE NOT NULL,
  name text NOT NULL,
  plan text NOT NULL DEFAULT 'free',
  storage_limit_bytes bigint NOT NULL DEFAULT 536870912,
  monthly_ops_limit bigint NOT NULL DEFAULT 100000,
  created_by uuid REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id uuid REFERENCES workspaces ON DELETE CASCADE,
  email text NOT NULL CHECK (email=lower(email)),
  user_id uuid REFERENCES users ON DELETE SET NULL,
  role text NOT NULL CHECK (role IN ('owner','admin','member')),
  invited_by uuid REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,email)
);
CREATE INDEX IF NOT EXISTS workspace_members_user ON workspace_members(user_id);
CREATE INDEX IF NOT EXISTS pending_workspace_email ON workspace_members(email) WHERE user_id IS NULL;
CREATE INDEX IF NOT EXISTS pending_circle_email ON circle_members(email) WHERE user_id IS NULL;

ALTER TABLE circles ADD COLUMN IF NOT EXISTS workspace_id uuid;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_constraint WHERE conrelid='public.circles'::regclass
      AND conname='circles_workspace_id_fkey'
  ) THEN
    ALTER TABLE circles ADD CONSTRAINT circles_workspace_id_fkey
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
  END IF;
END $$;

-- Only promote creators during backfill. Reapplying must never restore a removed member.
-- Keep circles without a creator separate and prefer an existing linked owner.
INSERT INTO workspaces(slug,name,created_by)
SELECT DISTINCT 'personal-' || created_by::text, 'Personal', created_by
FROM circles WHERE workspace_id IS NULL AND created_by IS NOT NULL
ON CONFLICT (slug) DO NOTHING;

INSERT INTO workspaces(slug,name,created_by)
SELECT 'legacy-' || c.id::text, c.name,
  (SELECT user_id FROM circle_members WHERE circle_id=c.id AND role='owner'
     AND user_id IS NOT NULL ORDER BY created_at,email LIMIT 1)
FROM circles c WHERE workspace_id IS NULL AND created_by IS NULL
ON CONFLICT (slug) DO NOTHING;

INSERT INTO workspace_members(workspace_id,email,user_id,role,invited_by)
SELECT w.id,u.email,u.id,'owner',u.id FROM workspaces w JOIN users u ON u.id=w.created_by
WHERE EXISTS (
  SELECT 1 FROM circles c WHERE c.workspace_id IS NULL AND
    w.slug=coalesce('personal-' || c.created_by::text,'legacy-' || c.id::text)
)
ON CONFLICT (workspace_id,email) DO NOTHING;

UPDATE circles SET workspace_id=(
  SELECT w.id FROM workspaces w
  WHERE w.slug=coalesce('personal-' || circles.created_by::text,'legacy-' || circles.id::text)
) WHERE workspace_id IS NULL;
ALTER TABLE circles ALTER COLUMN workspace_id SET NOT NULL;
CREATE INDEX IF NOT EXISTS workspace_circles ON circles(workspace_id);

CREATE TABLE IF NOT EXISTS invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text UNIQUE NOT NULL,
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  email text CHECK (email=lower(email)),
  workspace_role text NOT NULL DEFAULT 'member' CHECK (workspace_role IN ('owner','admin','member')),
  circle_ids jsonb NOT NULL DEFAULT '[]',
  circle_role text NOT NULL DEFAULT 'editor' CHECK (circle_role IN ('owner','editor','reader')),
  max_uses int CHECK (max_uses>0),
  uses_count int NOT NULL DEFAULT 0,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by uuid NOT NULL REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workspace_invites ON invites(workspace_id,created_at DESC);

CREATE TABLE IF NOT EXISTS usage_daily (
  day date NOT NULL,
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  circle_id text NOT NULL DEFAULT '',
  user_id text NOT NULL DEFAULT '',
  token_id text NOT NULL DEFAULT '',
  agent_label text NOT NULL DEFAULT '',
  api_calls bigint NOT NULL DEFAULT 0,
  mcp_calls bigint NOT NULL DEFAULT 0,
  commits bigint NOT NULL DEFAULT 0,
  bytes_uploaded bigint NOT NULL DEFAULT 0,
  PRIMARY KEY(day,workspace_id,circle_id,user_id,token_id)
);
CREATE INDEX IF NOT EXISTS workspace_usage ON usage_daily(workspace_id,day);
-- 001 already stores the declared length, verified by HEAD before status becomes ready.
CREATE INDEX IF NOT EXISTS ready_files_by_circle ON files(circle_id) WHERE status='ready';

REVOKE ALL ON workspaces,workspace_members,invites,usage_daily FROM PUBLIC, shared_context_sql_exec;
