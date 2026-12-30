-- Install only through the Worker. The trigger runs with the writer's privileges.
CREATE OR REPLACE FUNCTION public.sc_tpl_protect() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  prior jsonb := to_jsonb(OLD);
  changed text[];
BEGIN
  IF TG_TABLE_SCHEMA !~ '^c_[a-f0-9]{12}$' OR TG_WHEN <> 'BEFORE'
     OR TG_LEVEL <> 'ROW' OR TG_OP NOT IN ('UPDATE','DELETE') OR TG_NARGS > 20
     OR EXISTS (SELECT FROM unnest(TG_ARGV) col
       WHERE col !~ '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$' OR NOT (prior ? col)) THEN
    RAISE EXCEPTION 'Invalid protection trigger';
  END IF;

  -- Exempt only the direct inverse statement, or the gateway's no-op latest-child
  -- refresh on revert (which leaves every column unchanged), never a nested trigger write.
  IF pg_trigger_depth() = 1 AND (
    (current_setting('app.replaying', true) = 'yes'
      AND current_setting('app.replay_table', true) = TG_TABLE_NAME)
    OR (TG_OP = 'UPDATE'
      AND current_setting('app.refreshing_latest', true) = 'yes'
      AND to_jsonb(NEW) IS NOT DISTINCT FROM prior)
  ) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_NARGS > 0 AND TG_OP = 'UPDATE' THEN
    SELECT array_agg(col) INTO changed FROM unnest(TG_ARGV) col
      WHERE to_jsonb(NEW)->col IS DISTINCT FROM prior->col;
    IF changed IS NULL THEN RETURN NEW; END IF;
  END IF;
  IF current_setting('app.allow_protected', true) = 'yes'
     AND current_setting('app.circle_admin', true) = 'yes' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is %. Circle admins can pass allow_protected: true to override deliberately.',
    TG_TABLE_NAME, CASE WHEN TG_NARGS = 0 THEN 'append-only'
      ELSE 'protected against ' || TG_OP || ' of columns ' || array_to_string(coalesce(changed, TG_ARGV), ', ') END
    USING ERRCODE = '23514';
END $$;

-- Keep the original audit and capture protocol. Track destructive operations
-- independently of the retained sample, including ON CONFLICT DO UPDATE.
CREATE OR REPLACE FUNCTION public.sc_audit_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  cid uuid := current_setting('app.circle_id',true)::uuid;
  revision uuid := current_setting('app.commit_id',true)::uuid;
  n int := coalesce(nullif(current_setting('app.commit_change_count',true),''),'0')::int;
  prior jsonb := CASE WHEN TG_OP<>'INSERT' THEN to_jsonb(OLD) END;
  following jsonb := CASE WHEN TG_OP<>'DELETE' THEN to_jsonb(NEW) END;
  image jsonb := coalesce(following,prior);
  row_key jsonb;
BEGIN
  IF TG_OP='UPDATE' THEN
    SELECT jsonb_object_agg(k,prior->k),jsonb_object_agg(k,following->k)
    INTO prior,following FROM jsonb_object_keys(prior) k
    WHERE prior->k IS DISTINCT FROM following->k;
    IF prior IS NULL THEN RETURN NULL; END IF;
  END IF;
  IF TG_OP IN ('UPDATE','DELETE') THEN
    PERFORM set_config('app.commit_destructive','yes',true);
  END IF;
  n := n+1;
  PERFORM set_config('app.commit_change_count',n::text,true);
  UPDATE public.commits SET row_changes_count=n, truncated=n>500,
    tables_touched=CASE WHEN TG_TABLE_NAME::text=ANY(tables_touched) THEN tables_touched
                       ELSE array_append(tables_touched,TG_TABLE_NAME::text) END
    WHERE id=revision AND circle_id=cid AND EXISTS (
      SELECT FROM public.circles WHERE id=cid AND schema_name=TG_TABLE_SCHEMA);
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing or invalid circle commit'; END IF;
  IF n<=500 THEN
    SELECT jsonb_object_agg(k,image->k) INTO row_key
    FROM unnest(string_to_array(TG_ARGV[0],',')) k;
    INSERT INTO public.commit_changes(commit_id,circle_id,table_name,op,pk,before_diff,after_diff)
    VALUES(revision,cid,TG_TABLE_NAME,TG_OP,row_key,prior,following);
  END IF;
  RETURN NULL;
END $$;

REVOKE EXECUTE ON FUNCTION public.sc_tpl_protect(), public.sc_audit_trigger()
  FROM PUBLIC, shared_context_sql_exec;
GRANT EXECUTE ON FUNCTION public.sc_tpl_protect(), public.sc_audit_trigger()
  TO shared_context_app;
