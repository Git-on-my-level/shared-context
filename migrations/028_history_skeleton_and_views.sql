-- 023 already tracks UPDATE on both tables, including transitions to NULL.
ALTER TABLE public.commits ADD COLUMN IF NOT EXISTS redacted_at timestamptz,
  ADD COLUMN IF NOT EXISTS redacted_by text;
ALTER TABLE public.commit_changes ADD COLUMN IF NOT EXISTS redacted_at timestamptz;

-- Invoker rights. Keep the ten original _commits columns in order so existing
-- dependents survive CREATE OR REPLACE. Both layers allow index pushdown.
CREATE OR REPLACE FUNCTION public.sc_history_views(cid uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  s text;
  executor text;
  t text;
BEGIN
  SELECT schema_name, CASE WHEN shared_executor THEN 'shared_context_sql_exec' ELSE role_name END
    INTO STRICT s, executor FROM public.circles WHERE id=cid;
  EXECUTE format(
    'CREATE OR REPLACE VIEW %I._commits WITH (security_barrier=true) AS
     SELECT id,parent_commit_id,author_email,author_agent_label,message,tables_touched,
            row_changes_count,truncated,reverts_commit_id,created_at,author_token_id,
            seq AS head,compacted_at,redacted_at,redacted_by
     FROM public.commits WHERE circle_id=%L',s,cid);
  EXECUTE format(
    'CREATE OR REPLACE VIEW %I._changes WITH (security_barrier=true) AS
     SELECT d.commit_id,c.seq AS head,d.table_name,d.op,d.pk,
       d.before_diff - ARRAY(SELECT k FROM jsonb_object_keys(d.before_diff) k
         WHERE left(lower(k),11)=''__sc_trash_'') AS before_diff,
       d.after_diff - ARRAY(SELECT k FROM jsonb_object_keys(d.after_diff) k
         WHERE left(lower(k),11)=''__sc_trash_'') AS after_diff,
       c.author_email,c.author_agent_label,c.author_token_id,c.compacted_at,d.redacted_at,c.created_at
     FROM public.commit_changes d JOIN public.commits c ON c.id=d.commit_id AND c.circle_id=d.circle_id
     WHERE d.circle_id=%L AND left(lower(d.table_name),11)<>''__sc_trash_''',s,cid);
  FOREACH t IN ARRAY ARRAY['_commits','_changes'] LOOP
    EXECUTE format('GRANT SELECT ON %I.%I TO %I',s,t,executor);
    EXECUTE format(
      'CREATE OR REPLACE VIEW %I.%I WITH (security_barrier=true) AS
       SELECT * FROM %I.%I WHERE %L = ANY(string_to_array(current_setting(''app.read_ids'',true),'',''))',
      'r_'||s,t,s,t,cid);
    EXECUTE format('GRANT SELECT ON %I.%I TO shared_context_sql_exec','r_'||s,t);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.sc_history_views(uuid) FROM PUBLIC, shared_context_sql_exec;
GRANT EXECUTE ON FUNCTION public.sc_history_views(uuid) TO shared_context_app;

DO $$
DECLARE
  item record;
BEGIN
  FOR item IN SELECT id,schema_name FROM public.circles LOOP
    -- Never replace an existing user relation or grant access to its owner.
    IF to_regclass(format('%I._changes', item.schema_name)) IS NOT NULL THEN
      RAISE EXCEPTION 'Reserved history name _changes already in use in %',item.schema_name;
    END IF;
    PERFORM public.sc_history_views(item.id);
    EXECUTE format('ALTER VIEW %I._changes OWNER TO shared_context_app',item.schema_name);
    EXECUTE format('ALTER VIEW %I._changes OWNER TO shared_context_app','r_'||item.schema_name);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.sc_provision_circle(p_circle_id uuid, p_schema_name text, p_role_name text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  shared boolean := false;
BEGIN
  IF NOT EXISTS (SELECT FROM public.circles WHERE id=p_circle_id
                 AND schema_name=p_schema_name AND role_name=p_role_name) THEN
    RAISE EXCEPTION 'Invalid circle identifiers';
  END IF;
  shared := NOT public.sc_create_circle_role(p_circle_id,p_role_name);
  IF shared THEN
    UPDATE public.circles SET shared_executor=true WHERE id=p_circle_id;
  END IF;
  EXECUTE format('CREATE SCHEMA %I',p_schema_name);
  IF NOT shared THEN
    EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO %I',p_schema_name,p_role_name);
  END IF;
  EXECUTE format('CREATE SCHEMA %I','r_'||p_schema_name);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO shared_context_sql_exec','r_'||p_schema_name);
  PERFORM public.sc_history_views(p_circle_id);
END $$;

-- Never replace history mirrors with ordinary read views during user DDL.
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
    WHERE ns.nspname=s AND c.relkind IN ('r','v') AND c.relname NOT IN ('_commits','_changes')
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

-- Only DROP ROLE requires elevated rights. The runtime drops its own schemas
-- first. Never use DROP OWNED or reach objects outside this circle.
CREATE OR REPLACE FUNCTION public.sc_drop_circle_role(cid uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  r text;
  shared boolean;
BEGIN
  SELECT role_name,shared_executor INTO STRICT r,shared FROM public.circles
    WHERE id=cid AND archived_at IS NOT NULL AND role_name='role_'||schema_name
      AND schema_name ~ '^c_[0-9a-f]{12}$' AND to_regnamespace(schema_name) IS NULL
      AND to_regnamespace('r_'||schema_name) IS NULL AND to_regnamespace('w_'||schema_name) IS NULL
    FOR UPDATE;
  IF shared AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=r) THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=r AND NOT
      (rolcanlogin OR rolinherit OR rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication))
      OR EXISTS (SELECT FROM pg_auth_members WHERE member=r::regrole) THEN
    RAISE EXCEPTION 'Expected a dedicated unprivileged circle role';
  END IF;
  EXECUTE format('DROP ROLE %I',r);
END $$;
REVOKE ALL ON FUNCTION public.sc_drop_circle_role(uuid) FROM PUBLIC, shared_context_sql_exec;
GRANT EXECUTE ON FUNCTION public.sc_drop_circle_role(uuid) TO shared_context_app;

-- lock-checked: added nullable attributes can change the grouped whole-row
-- representation of pre-028 tuples. Rebase once under the ALTER TABLE locks.
SELECT public.sc_recount_history_bytes();
