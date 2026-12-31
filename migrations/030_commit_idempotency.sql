CREATE TABLE IF NOT EXISTS public.commit_idempotency (
  circle_id uuid NOT NULL REFERENCES public.circles(id) ON DELETE CASCADE,
  actor_key text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (circle_id, actor_key, idempotency_key)
);
CREATE INDEX IF NOT EXISTS commit_idempotency_created_at ON public.commit_idempotency (created_at);
REVOKE ALL ON public.commit_idempotency FROM PUBLIC, shared_context_sql_exec;
GRANT SELECT, INSERT, DELETE ON public.commit_idempotency TO shared_context_app;
