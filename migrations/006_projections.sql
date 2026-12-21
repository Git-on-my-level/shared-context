-- Apply after 005 as the Worker login, in one transaction (psql -1). Additive and safe to re-run.
SET LOCAL search_path = public;

-- Cross-circle read-only projections: zero-storage Postgres security_barrier views
-- owned by the runtime login so the target circle's role never gains privileges on
-- the source circle's schema, hidden columns, or filtered-out rows.
CREATE TABLE IF NOT EXISTS circle_projections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_circle_id uuid NOT NULL REFERENCES circles ON DELETE CASCADE,
  target_circle_id uuid NOT NULL REFERENCES circles ON DELETE CASCADE,
  view_name text NOT NULL CHECK (view_name ~ '^[a-z][a-z0-9_]{0,62}$' AND view_name <> '_commits'),
  select_sql text NOT NULL,
  created_by_email text NOT NULL,
  created_by_token_id uuid REFERENCES agent_tokens ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (target_circle_id, view_name),
  CHECK (source_circle_id <> target_circle_id)
);

CREATE INDEX IF NOT EXISTS circle_projections_source ON circle_projections(source_circle_id);
CREATE INDEX IF NOT EXISTS circle_projections_target ON circle_projections(target_circle_id);

REVOKE ALL ON circle_projections FROM PUBLIC, shared_context_sql_exec;

-- Clean up projection views before deleting a source or target circle so dependent
-- views in another circle's schema never leave orphans or block schema cleanup.
CREATE OR REPLACE FUNCTION public.sc_cleanup_circle_projections() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  proj record;
BEGIN
  FOR proj IN
    SELECT t.schema_name AS target_schema, p.view_name
    FROM public.circle_projections p
    JOIN public.circles t ON t.id = p.target_circle_id
    WHERE p.source_circle_id = OLD.id OR p.target_circle_id = OLD.id
  LOOP
    EXECUTE format('DROP VIEW IF EXISTS %I.%I CASCADE', 'r_' || proj.target_schema, proj.view_name);
    EXECUTE format('DROP VIEW IF EXISTS %I.%I CASCADE', proj.target_schema, proj.view_name);
  END LOOP;
  RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS sc_cleanup_projections ON public.circles;
CREATE TRIGGER sc_cleanup_projections
  BEFORE DELETE ON public.circles
  FOR EACH ROW EXECUTE FUNCTION public.sc_cleanup_circle_projections();

REVOKE EXECUTE ON FUNCTION public.sc_cleanup_circle_projections() FROM PUBLIC, shared_context_sql_exec;
