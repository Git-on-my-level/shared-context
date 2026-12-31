-- lock-checked: nullable columns require a short metadata lock. The partial
-- index scans the token table once and starts empty. No secrets are backfilled.
ALTER TABLE public.agent_tokens
  ADD COLUMN IF NOT EXISTS oauth_client_id uuid REFERENCES public.oauth_clients(id),
  ADD COLUMN IF NOT EXISTS refresh_token_hash text,
  ADD COLUMN IF NOT EXISTS refresh_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS write_circle_ids uuid[];
CREATE UNIQUE INDEX IF NOT EXISTS agent_tokens_refresh_hash
  ON public.agent_tokens(refresh_token_hash) WHERE refresh_token_hash IS NOT NULL;
ALTER TABLE public.bootstrap_tokens ADD COLUMN IF NOT EXISTS write_circle_ids uuid[];

-- Keep actor, circle and target references after offboarding or circle deletion.
CREATE TABLE IF NOT EXISTS public.workspace_audit_log (
  id bigserial PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  circle_id uuid,
  action text NOT NULL,
  actor_user_id uuid,
  actor_email text,
  actor_token_id uuid,
  target text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workspace_audit_log_recent
  ON public.workspace_audit_log(workspace_id, created_at DESC, id DESC);

REVOKE ALL ON public.workspace_audit_log FROM PUBLIC, shared_context_sql_exec, shared_context_app;
REVOKE ALL ON SEQUENCE public.workspace_audit_log_id_seq FROM PUBLIC, shared_context_sql_exec, shared_context_app;
GRANT SELECT, INSERT ON public.workspace_audit_log TO shared_context_app;
GRANT USAGE ON SEQUENCE public.workspace_audit_log_id_seq TO shared_context_app;
