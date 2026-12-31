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

  -- Exempt only an admin’s direct inverse statement, or the gateway's no-op latest-child
  -- refresh on revert (which leaves every column unchanged), never a nested trigger write.
  IF pg_trigger_depth() = 1 AND (
    (current_setting('app.replaying', true) = 'yes'
      AND current_setting('app.circle_admin', true) = 'yes'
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
  IF current_setting('app.replaying', true) = 'yes'
     AND current_setting('app.circle_admin', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'Protected reverts require a circle owner or workspace admin. Agents need admin token scope.'
      USING ERRCODE = '23514', CONSTRAINT = 'sc_protected_revert';
  END IF;
  RAISE EXCEPTION '% is %. Circle admins can pass allow_protected: true to override deliberately.',
    TG_TABLE_NAME, CASE WHEN TG_NARGS = 0 THEN 'append-only'
      ELSE 'protected against ' || TG_OP || ' of columns ' || array_to_string(coalesce(changed, TG_ARGV), ', ') END
    USING ERRCODE = '23514';
END $$;

REVOKE EXECUTE ON FUNCTION public.sc_tpl_protect() FROM PUBLIC, shared_context_sql_exec;
GRANT EXECUTE ON FUNCTION public.sc_tpl_protect() TO shared_context_app;
