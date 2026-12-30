-- Run as the migration owner. The Worker login inherits shared_context_app,
-- never the migration owner. Database-level access is CONNECT/CREATE in PG.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='shared_context_app') THEN
    CREATE ROLE shared_context_app NOLOGIN;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='shared_context_app'
             AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication)) THEN
    RAISE EXCEPTION 'shared_context_app must be an unprivileged NOLOGIN role';
  END IF;
  EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO shared_context_app', current_database());
  -- The event trigger owner must also be able to repair app-owned objects.
  GRANT shared_context_app TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  GRANT shared_context_sql_exec TO shared_context_app WITH INHERIT TRUE, SET TRUE;
END $$;

GRANT USAGE ON SCHEMA public TO shared_context_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO shared_context_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO shared_context_app;
GRANT EXECUTE ON FUNCTION public.sc_provision_circle(uuid,text,text),
  public.sc_read_view(text,text,uuid), public.sc_instrument(uuid),
  public.sc_audit_trigger(), public.sc_recount_history_bytes(),
  public.sc_tpl_stamp_actor(), public.sc_tpl_handoff(), public.sc_tpl_sync_latest(),
  public.sc_tpl_guard_binding(), public.sc_repair_stamp(oid,boolean)
  TO shared_context_app;

-- Only the role operations need elevated privileges. Return false solely
-- for a restricted definer. Unexpected grant failures must abort provisioning.
CREATE OR REPLACE FUNCTION public.sc_create_circle_role(p_circle_id uuid, p_role_name text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF p_role_name !~ '^role_c_[0-9a-f]{12}$' OR NOT EXISTS (
      SELECT FROM public.circles WHERE id=p_circle_id AND role_name=p_role_name) THEN
    RAISE EXCEPTION 'Invalid circle role';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=p_role_name) THEN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=current_user AND (rolcreaterole OR rolsuper)) THEN
      RETURN false;
    END IF;
    EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT',p_role_name);
  ELSIF EXISTS (SELECT FROM pg_roles WHERE rolname=p_role_name AND
      (rolcanlogin OR rolinherit OR rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication))
      OR EXISTS (SELECT FROM pg_auth_members WHERE member=p_role_name::regrole) THEN
    RAISE EXCEPTION 'Expected a dedicated unprivileged circle role';
  END IF;
  EXECUTE format('GRANT %I TO shared_context_app WITH INHERIT TRUE, SET TRUE',p_role_name);
  EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE',p_role_name);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.sc_create_circle_role(uuid,text) FROM PUBLIC, shared_context_sql_exec;
GRANT EXECUTE ON FUNCTION public.sc_create_circle_role(uuid,text) TO shared_context_app;

-- Executor-owned relations stay with their executor. Transfer the old login's
-- schemas and platform views (including writable trash mirrors) so the new
-- login can replace/drop them and grant/revoke schema access.
DO $$
DECLARE
  circle record;
  s text;
  rel record;
BEGIN
  FOR circle IN SELECT id,schema_name,role_name,shared_executor FROM public.circles LOOP
    IF NOT circle.shared_executor OR EXISTS (SELECT FROM pg_roles WHERE rolname=circle.role_name) THEN
      IF NOT public.sc_create_circle_role(circle.id,circle.role_name) THEN
        RAISE EXCEPTION 'Missing dedicated circle role %',circle.role_name;
      END IF;
    END IF;
    FOREACH s IN ARRAY ARRAY[circle.schema_name,'r_'||circle.schema_name,'w_'||circle.schema_name] LOOP
      IF to_regnamespace(s) IS NULL THEN CONTINUE; END IF;
      EXECUTE format('ALTER SCHEMA %I OWNER TO shared_context_app',s);
      EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO shared_context_app',s);
      FOR rel IN SELECT relname,relkind FROM pg_class
        WHERE relnamespace=to_regnamespace(s) AND relkind IN ('r','v','p')
          AND pg_get_userbyid(relowner) NOT IN (circle.role_name,'shared_context_sql_exec','shared_context_app')
      LOOP
        EXECUTE format('ALTER %s %I.%I OWNER TO shared_context_app',
          CASE WHEN rel.relkind='v' THEN 'VIEW' ELSE 'TABLE' END,s,rel.relname);
      END LOOP;
    END LOOP;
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
  EXECUTE format(
    'CREATE VIEW %I._commits WITH (security_barrier=true) AS
     SELECT id,parent_commit_id,author_email,author_agent_label,message,tables_touched,
            row_changes_count,truncated,reverts_commit_id,created_at
     FROM public.commits WHERE circle_id=%L OFFSET 0',p_schema_name,p_circle_id);
  EXECUTE format('GRANT SELECT ON %I._commits TO %I',p_schema_name,
                 CASE WHEN shared THEN 'shared_context_sql_exec' ELSE p_role_name END);
  EXECUTE format('CREATE SCHEMA %I','r_'||p_schema_name);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO shared_context_sql_exec','r_'||p_schema_name);
  PERFORM public.sc_read_view(p_schema_name,'_commits',p_circle_id);
END $$;
