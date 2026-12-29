SET LOCAL search_path = public;

-- The gateway validates names, relation kinds and column membership on installation
-- and blocks dependent renames/drops. Resolve names again against the firing schema
-- using quoted identifiers. No definer rights or direct calls by circle roles.
CREATE FUNCTION public.sc_tpl_stamp_actor() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actor text := current_setting('ctx.actor');
  token text := nullif(current_setting('app.token_id'), '');
  denied boolean;
BEGIN
  IF TG_TABLE_SCHEMA !~ '^c_[a-f0-9]{12}$' OR TG_WHEN <> 'BEFORE' OR TG_OP <> 'INSERT'
     OR TG_NARGS <> 5 OR EXISTS (SELECT FROM unnest(TG_ARGV) a WHERE a !~ '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$')
     OR NOT (to_jsonb(NEW) ?& ARRAY[TG_ARGV[0], TG_ARGV[1]]) OR actor = '' THEN
    RAISE EXCEPTION 'Invalid actor trigger';
  END IF;
  EXECUTE format(
    'SELECT EXISTS (SELECT FROM %I.%I WHERE %I = ($1).%I AND cardinality(%I) > 0
      AND ($2 = ANY(%I)) IS NOT TRUE)',
    TG_TABLE_SCHEMA, TG_ARGV[2], TG_ARGV[3], TG_ARGV[1], TG_ARGV[4], TG_ARGV[4])
    INTO denied USING NEW, token;
  IF denied THEN
    RAISE EXCEPTION 'Claimed name requires a bound token' USING ERRCODE = '23514';
  END IF;
  NEW := jsonb_populate_record(NEW, jsonb_build_object(TG_ARGV[0], actor));
  RETURN NEW;
END $$;

CREATE FUNCTION public.sc_tpl_handoff() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_TABLE_SCHEMA !~ '^c_[a-f0-9]{12}$' OR TG_WHEN <> 'AFTER' OR TG_OP <> 'INSERT'
     OR TG_NARGS <> 7 OR EXISTS (SELECT FROM unnest(TG_ARGV) a WHERE a !~ '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$') THEN
    RAISE EXCEPTION 'Invalid handoff trigger';
  END IF;
  -- The original parent change is already in the audit log. Restoring a deleted
  -- child must not apply an old handoff a second time.
  IF current_setting('app.replaying', true) = 'yes' THEN RETURN NULL; END IF;
  EXECUTE format(
    'UPDATE %I.%I SET %I = ($1).%I WHERE %I = ($1).%I AND ($1).%I = $2 AND ($1).%I IS NOT NULL',
    TG_TABLE_SCHEMA, TG_ARGV[0], TG_ARGV[6], TG_ARGV[5], TG_ARGV[1], TG_ARGV[2],
    TG_ARGV[3], TG_ARGV[5]) USING NEW, TG_ARGV[4];
  RETURN NULL;
END $$;

CREATE FUNCTION public.sc_tpl_sync_latest() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  child record;
  parent text;
BEGIN
  IF TG_TABLE_SCHEMA !~ '^c_[a-f0-9]{12}$' OR TG_WHEN <> 'AFTER'
     OR TG_NARGS <> 8 OR EXISTS (SELECT FROM unnest(TG_ARGV) a WHERE a !~ '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$') THEN
    RAISE EXCEPTION 'Invalid latest child trigger';
  END IF;
  -- Replay the audited parent changes first. The gateway refreshes affected
  -- keys once all inverse statements have passed their conflict checks.
  parent := format('%I.%I', TG_TABLE_SCHEMA, TG_ARGV[0]);
  -- A moved row affects both parents. Lock before taking the latest snapshot so
  -- concurrent writers see the preceding commit. An empty set preserves the parent.
  FOR i IN 1..2 LOOP
    IF i = 1 THEN
      IF TG_OP = 'INSERT' THEN CONTINUE; END IF;
      child := OLD;
    ELSE
      IF TG_OP = 'DELETE' THEN CONTINUE; END IF;
      child := NEW;
    END IF;
    IF current_setting('app.replaying', true) = 'yes' THEN
      -- An UPDATE delta may omit an unchanged foreign key. Capture it from
      -- the actual row, including both sides of a move.
      PERFORM set_config('app.refresh_keys', (current_setting('app.refresh_keys')::jsonb ||
        jsonb_build_array(jsonb_build_object('table', TG_TABLE_NAME, 'column', TG_ARGV[2],
          'key', to_jsonb(child)->TG_ARGV[2])))::text, true);
      CONTINUE;
    END IF;
    EXECUTE format('SELECT 1 FROM %s WHERE %I = ($1).%I FOR UPDATE',
                   parent, TG_ARGV[1], TG_ARGV[2]) USING child;
    EXECUTE format(
      'UPDATE %s p SET %I = latest.at_value, %I = latest.by_value
       FROM (SELECT %I AS at_value, %I AS by_value FROM %I.%I
             WHERE %I = ($1).%I ORDER BY %I DESC NULLS LAST, %I DESC LIMIT 1) latest
       WHERE p.%I = ($1).%I AND (p.%I,p.%I) IS DISTINCT FROM (latest.at_value,latest.by_value)',
      parent, TG_ARGV[3], TG_ARGV[5], TG_ARGV[4], TG_ARGV[6], TG_TABLE_SCHEMA, TG_TABLE_NAME,
      TG_ARGV[2], TG_ARGV[2], TG_ARGV[4], TG_ARGV[7], TG_ARGV[1], TG_ARGV[2], TG_ARGV[3], TG_ARGV[5])
      USING child;
  END LOOP;
  RETURN NULL;
END $$;

REVOKE EXECUTE ON FUNCTION public.sc_tpl_stamp_actor(), public.sc_tpl_handoff(), public.sc_tpl_sync_latest()
  FROM PUBLIC, shared_context_sql_exec;
