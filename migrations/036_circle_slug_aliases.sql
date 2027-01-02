-- Former circle slugs keep resolving after a rename. The Worker keeps every alias
-- distinct from all live circles.slug values in the same workspace.
CREATE TABLE IF NOT EXISTS public.circle_slug_aliases (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  alias text NOT NULL CHECK (length(alias) <= 63 AND alias ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'),
  circle_id uuid NOT NULL REFERENCES public.circles(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, alias)
);
CREATE INDEX IF NOT EXISTS circle_slug_aliases_circle ON public.circle_slug_aliases (circle_id);
REVOKE ALL ON public.circle_slug_aliases FROM PUBLIC, shared_context_sql_exec;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.circle_slug_aliases TO shared_context_app;
