SET LOCAL search_path = public;

CREATE TABLE IF NOT EXISTS circle_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('create_circle','edit_description')),
  circle_id uuid REFERENCES circles ON DELETE CASCADE,
  name text CHECK (length(name) BETWEEN 1 AND 80),
  slug text CHECK (length(slug) <= 63 AND slug ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'),
  description text NOT NULL CHECK (length(description) <= 4000),
  seed_sql text CHECK (length(seed_sql) BETWEEN 1 AND 250000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined')),
  proposed_by_user_id uuid NOT NULL REFERENCES users,
  proposed_by_token_id uuid REFERENCES agent_tokens ON DELETE SET NULL,
  proposed_by_label text,
  decided_by_user_id uuid REFERENCES users,
  decided_at timestamptz,
  created_circle_id uuid REFERENCES circles ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind='create_circle' AND circle_id IS NULL AND name IS NOT NULL AND slug IS NOT NULL)
      OR (kind='edit_description' AND circle_id IS NOT NULL AND name IS NULL AND slug IS NULL AND seed_sql IS NULL))
);
CREATE INDEX IF NOT EXISTS circle_proposals_workspace_status ON circle_proposals(workspace_id,status,created_at,id);

ALTER TABLE commits ADD COLUMN IF NOT EXISTS schema_changes jsonb;

CREATE TABLE IF NOT EXISTS circle_trash (
  id uuid PRIMARY KEY,
  circle_id uuid NOT NULL REFERENCES circles ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('table','column')),
  original_table text NOT NULL,
  current_table text NOT NULL,
  original_column text,
  trash_name text NOT NULL,
  commit_id uuid NOT NULL REFERENCES commits ON DELETE CASCADE,
  dropped_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  was_not_null boolean NOT NULL DEFAULT false,
  restored_at timestamptz,
  purged_at timestamptz,
  CHECK ((kind='table') = (original_column IS NULL))
);
CREATE INDEX IF NOT EXISTS circle_trash_active ON circle_trash(circle_id,expires_at,id)
  WHERE restored_at IS NULL AND purged_at IS NULL;
REVOKE ALL ON circle_proposals,circle_trash FROM PUBLIC, shared_context_sql_exec;

-- The gateway drops a mirror before a refactor that changes its shape.
-- ADD COLUMN can still append columns using CREATE OR REPLACE VIEW.
CREATE OR REPLACE FUNCTION public.sc_read_view(s text, t text, cid uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  cols text;
BEGIN
  SELECT string_agg(format('%I',a.attname),',' ORDER BY a.attnum) INTO cols
  FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname=s AND c.relname=t AND a.attnum>0 AND NOT a.attisdropped
    AND left(lower(a.attname),11)<>'__sc_trash_';
  EXECUTE format(
    'CREATE OR REPLACE VIEW %I.%I WITH (security_barrier=true) AS
     SELECT %s FROM %I.%I WHERE %L = ANY(string_to_array(current_setting(''app.read_ids'',true),'','')) OFFSET 0',
    'r_'||s,t,cols,s,t,cid);
  EXECUTE format('GRANT SELECT ON %I.%I TO shared_context_sql_exec','r_'||s,t);
END $$;

CREATE OR REPLACE FUNCTION public.sc_instrument(cid uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  s text;
  rel record;
  keys text;
  audit_args text;
BEGIN
  SELECT schema_name INTO STRICT s FROM public.circles WHERE id=cid;
  FOR rel IN SELECT c.oid,c.relname,c.relkind FROM pg_class c
    JOIN pg_namespace ns ON ns.oid=c.relnamespace
    WHERE ns.nspname=s AND c.relkind IN ('r','v') AND c.relname<>'_commits'
      AND left(lower(c.relname),11)<>'__sc_trash_'
  LOOP
    IF rel.relkind='r' THEN
      SELECT string_agg(a.attname,',' ORDER BY k.ord) INTO keys
      FROM pg_constraint p CROSS JOIN LATERAL unnest(p.conkey) WITH ORDINALITY k(num,ord)
      JOIN pg_attribute a ON a.attrelid=p.conrelid AND a.attnum=k.num
      WHERE p.conrelid=rel.oid AND p.contype='p';
      IF keys IS NULL THEN
        RAISE EXCEPTION 'Declare a PRIMARY KEY on table %',rel.relname;
      END IF;
      SELECT encode(tgargs,'escape') INTO audit_args FROM pg_trigger
        WHERE tgrelid=rel.oid AND tgname='sc_audit';
      IF audit_args IS DISTINCT FROM keys||chr(92)||'000' THEN
        EXECUTE format('CREATE OR REPLACE TRIGGER sc_audit AFTER INSERT OR UPDATE OR DELETE ON %I.%I
                        FOR EACH ROW EXECUTE FUNCTION public.sc_audit_trigger(%L)',s,rel.relname,keys);
      END IF;
    END IF;
    PERFORM public.sc_read_view(s,rel.relname,cid);
  END LOOP;
END $$;
