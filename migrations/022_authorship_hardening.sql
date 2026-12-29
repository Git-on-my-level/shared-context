SET LOCAL search_path = public;

-- The gateway validates names, relation kinds and column membership on installation
-- and blocks dependent renames/drops. Resolve names again against the firing schema
-- using quoted identifiers. No definer rights or direct calls by circle roles.
CREATE OR REPLACE FUNCTION public.sc_tpl_stamp_actor() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actor text := current_setting('ctx.actor');
  token text := nullif(current_setting('app.token_id'), '');
  denied boolean;
BEGIN
  IF TG_TABLE_SCHEMA !~ '^c_[a-f0-9]{12}$' OR TG_WHEN <> 'BEFORE' OR TG_OP NOT IN ('INSERT','UPDATE')
     OR TG_NARGS <> 5 OR EXISTS (SELECT FROM unnest(TG_ARGV) a WHERE a !~ '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$')
     OR NOT (to_jsonb(NEW) ?& ARRAY[TG_ARGV[0], TG_ARGV[1]]) OR actor = '' THEN
    RAISE EXCEPTION 'Invalid actor trigger';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- Only the gateway's direct inverse UPDATE can restore an old audited value.
    IF current_setting('app.replaying', true) = 'yes'
       AND current_setting('app.replay_table', true) = TG_TABLE_NAME
       AND pg_trigger_depth() = 1 THEN
      RETURN NEW;
    END IF;
    IF to_jsonb(NEW)->TG_ARGV[0] IS DISTINCT FROM to_jsonb(OLD)->TG_ARGV[0]
       OR to_jsonb(NEW)->TG_ARGV[1] IS DISTINCT FROM to_jsonb(OLD)->TG_ARGV[1] THEN
      RAISE EXCEPTION 'Actor stamp and claimed author are immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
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

CREATE OR REPLACE FUNCTION public.sc_tpl_guard_binding() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  token text := nullif(current_setting('app.token_id'), '');
  bindings text[];
BEGIN
  IF TG_TABLE_SCHEMA !~ '^c_[a-f0-9]{12}$' OR TG_WHEN <> 'BEFORE' OR TG_NARGS <> 2
     OR EXISTS (SELECT FROM unnest(TG_ARGV) a WHERE a !~ '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$') THEN
    RAISE EXCEPTION 'Invalid binding trigger';
  END IF;
  IF current_setting('app.circle_admin', true) = 'yes' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Only admins can delete directory rows' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(OLD)->TG_ARGV[0] IS DISTINCT FROM to_jsonb(NEW)->TG_ARGV[0]
       OR to_jsonb(OLD)->TG_ARGV[1] IS DISTINCT FROM to_jsonb(NEW)->TG_ARGV[1] THEN
      RAISE EXCEPTION 'Only admins can change directory keys or token bindings' USING ERRCODE = '23514';
    END IF;
  ELSE
    EXECUTE format('SELECT ($1).%I', TG_ARGV[1]) INTO bindings USING NEW;
    IF cardinality(bindings) > 0 AND (token IS NULL OR EXISTS (
      SELECT FROM unnest(bindings) AS b WHERE b IS DISTINCT FROM token
    )) THEN
      RAISE EXCEPTION 'Only admins can bind other tokens. Writers may register their own token'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

REVOKE EXECUTE ON FUNCTION public.sc_tpl_guard_binding() FROM PUBLIC, shared_context_sql_exec;

-- lock-checked: replace installed triggers in place, without scanning or rewriting data.
-- The catalog stores five NUL-terminated ASCII identifiers per guarded stamp.
DO $$
DECLARE
  stamp record;
  args text[];
  guard_name text;
  suffix integer;
  directory regclass;
BEGIN
  FOR stamp IN
    SELECT n.nspname AS schema_name, c.relname AS table_name, g.tgrelid, g.tgname, g.tgargs, g.tgtype, g.tgnargs
    FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE g.tgfoid = 'public.sc_tpl_stamp_actor()'::regprocedure
      AND n.nspname ~ '^c_[a-f0-9]{12}$'
      AND left(c.relname, 11) <> '__sc_trash_'
    ORDER BY n.nspname, c.relname, g.tgname
  LOOP
    args := string_to_array(encode(stamp.tgargs, 'escape'), chr(92) || '000');
    IF stamp.tgnargs <> 5 OR cardinality(args) <> 6 OR args[6] <> ''
       OR EXISTS (SELECT FROM unnest(args[1:5]) a WHERE a !~ '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$')
       OR stamp.tgtype NOT IN (7, 23) THEN
      RAISE EXCEPTION 'Invalid stamp definition %.%.%', stamp.schema_name, stamp.table_name, stamp.tgname;
    END IF;
    IF left(args[3], 11) = '__sc_trash_' THEN
      CONTINUE;
    END IF;
    directory := to_regclass(format('%I.%I', stamp.schema_name, args[3]));
    IF directory IS NULL OR NOT EXISTS (SELECT FROM pg_class WHERE oid = directory AND relkind = 'r')
       OR EXISTS (
         SELECT FROM (VALUES (stamp.tgrelid, args[1]), (stamp.tgrelid, args[2]),
                             (directory::oid, args[4]), (directory::oid, args[5])) required(rel, col)
         WHERE NOT EXISTS (SELECT FROM pg_attribute
           WHERE attrelid = required.rel AND attname = required.col AND attnum > 0 AND NOT attisdropped)
       ) THEN
      RAISE WARNING 'Skipping stamp %.%.% with missing table or columns', stamp.schema_name, stamp.table_name, stamp.tgname;
      CONTINUE;
    END IF;
    -- ROW | BEFORE | INSERT | UPDATE
    IF stamp.tgtype <> 23 THEN
      EXECUTE format('CREATE OR REPLACE TRIGGER %I BEFORE INSERT OR UPDATE ON %I.%I
        FOR EACH ROW EXECUTE FUNCTION public.sc_tpl_stamp_actor(%L,%L,%L,%L,%L)',
        stamp.tgname, stamp.schema_name, stamp.table_name, args[1], args[2], args[3], args[4], args[5]);
    END IF;
    IF EXISTS (SELECT FROM pg_trigger WHERE tgrelid = directory
        AND tgfoid = 'public.sc_tpl_guard_binding()'::regprocedure
        AND string_to_array(encode(tgargs, 'escape'), chr(92) || '000') = ARRAY[args[4], args[5], '']) THEN
      CONTINUE;
    END IF;
    suffix := 1;
    LOOP
      guard_name := 'binding_guard_' || suffix;
      EXIT WHEN NOT EXISTS (SELECT FROM pg_trigger
        WHERE tgrelid = directory AND tgname = guard_name);
      suffix := suffix + 1;
    END LOOP;
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON %I.%I
      FOR EACH ROW EXECUTE FUNCTION public.sc_tpl_guard_binding(%L,%L)',
      guard_name, stamp.schema_name, args[3], args[4], args[5]);
  END LOOP;
END $$;
