-- Former workspace slugs keep resolving after a rename. The Worker keeps every
-- alias distinct from all live workspaces.slug values.
CREATE TABLE IF NOT EXISTS public.workspace_slug_aliases (
  alias text PRIMARY KEY CHECK (length(alias) <= 63 AND alias ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workspace_slug_aliases_workspace_id ON public.workspace_slug_aliases (workspace_id);
REVOKE ALL ON public.workspace_slug_aliases FROM PUBLIC, shared_context_sql_exec;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_slug_aliases TO shared_context_app;
