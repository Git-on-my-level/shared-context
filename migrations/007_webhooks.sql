-- Apply after 006 as the Worker login, in one transaction (psql -1). Additive and safe to re-run.
SET LOCAL search_path = public;

-- A per-circle commit sequence: the integer "head" agents page by in the changes feed and
-- receive in webhook deliveries. The Worker assigns it under the circle's FOR UPDATE lock;
-- the trigger below also numbers commits written by an older Worker during a rollout.
ALTER TABLE commits ADD COLUMN IF NOT EXISTS seq bigint;

-- Backfill only unnumbered commits, continuing after the highest number already in the circle,
-- so re-running never renumbers history. Block concurrent commits while numbering.
LOCK TABLE commits IN SHARE ROW EXCLUSIVE MODE;
UPDATE commits c SET seq = m.base + b.n
FROM (SELECT id, circle_id, row_number() OVER (PARTITION BY circle_id ORDER BY created_at, id) AS n
      FROM commits WHERE seq IS NULL) b,
     LATERAL (SELECT coalesce(max(seq), 0) AS base FROM commits WHERE circle_id = b.circle_id) m
WHERE c.id = b.id;

CREATE OR REPLACE FUNCTION public.sc_commit_seq() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.seq IS NULL THEN
    NEW.seq := coalesce((SELECT max(seq) FROM public.commits WHERE circle_id = NEW.circle_id), 0) + 1;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS sc_commit_seq ON public.commits;
CREATE TRIGGER sc_commit_seq
  BEFORE INSERT ON public.commits
  FOR EACH ROW EXECUTE FUNCTION public.sc_commit_seq();

REVOKE EXECUTE ON FUNCTION public.sc_commit_seq() FROM PUBLIC, shared_context_sql_exec;

ALTER TABLE commits ALTER COLUMN seq SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS commits_circle_seq ON commits(circle_id, seq);

-- Outbound commit webhooks. The signing secret is stored AES-GCM encrypted with a key derived
-- from SESSION_SECRET (the Worker must sign with it, so it cannot be a one-way hash) and is shown
-- to the creator exactly once. Rows go away with their circle, creating user or creating token.
CREATE TABLE IF NOT EXISTS circle_webhooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  circle_id uuid NOT NULL REFERENCES circles ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  url text NOT NULL CHECK (url LIKE 'https://%' AND length(url) <= 2048),
  signing_secret text NOT NULL,
  tables_filter text[] NOT NULL DEFAULT '{}',
  ignore_self boolean NOT NULL DEFAULT true,
  created_by_token_id uuid REFERENCES agent_tokens ON DELETE CASCADE,
  created_by_user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  last_delivered_at timestamptz,
  last_status int,
  last_error text,
  failure_count int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS circle_webhooks_circle ON circle_webhooks(circle_id);

REVOKE ALL ON circle_webhooks FROM PUBLIC, shared_context_sql_exec;
