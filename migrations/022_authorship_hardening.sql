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
-- A check-only call lets the gateway avoid taking a schema lock on ordinary writes.
CREATE OR REPLACE FUNCTION public.sc_repair_stamp(stamp_oid oid, repair boolean)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  stamp record;
  args text[];
  guard_name text;
  suffix integer := 1;
  directory regclass;
BEGIN
  SELECT n.nspname AS schema_name, c.relname AS table_name, g.*
    INTO stamp
    FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE g.oid = stamp_oid AND g.tgfoid = 'public.sc_tpl_stamp_actor()'::regprocedure
      AND n.nspname ~ '^c_[a-f0-9]{12}$'
      AND left(c.relname, 11) <> '__sc_trash_';
  IF NOT FOUND THEN RETURN false; END IF;

  args := string_to_array(encode(stamp.tgargs, 'escape'), chr(92) || '000');
  IF stamp.tgnargs <> 5 OR cardinality(args) <> 6 OR args[6] <> ''
     OR EXISTS (SELECT FROM unnest(args[1:5]) a WHERE a !~ '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$')
     OR stamp.tgtype NOT IN (7, 23) OR stamp.tgqual IS NOT NULL
     OR stamp.tgconstraint <> 0 OR stamp.tgisinternal OR stamp.tgparentid <> 0
     OR stamp.tgoldtable IS NOT NULL OR stamp.tgnewtable IS NOT NULL
     OR stamp.tgenabled <> 'O' OR cardinality(stamp.tgattr) <> 0 THEN
    IF repair THEN
      RAISE WARNING 'Skipping unsupported stamp %.%.%', stamp.schema_name, stamp.table_name, stamp.tgname;
    END IF;
    RETURN false;
  END IF;

  -- UPDATE checks only the row. A missing directory must never weaken them.
  IF stamp.tgtype = 7 THEN
    IF NOT repair THEN RETURN true; END IF;
    EXECUTE format('CREATE OR REPLACE TRIGGER %I BEFORE INSERT OR UPDATE ON %I.%I
      FOR EACH ROW EXECUTE FUNCTION public.sc_tpl_stamp_actor(%L,%L,%L,%L,%L)',
      stamp.tgname, stamp.schema_name, stamp.table_name, args[1], args[2], args[3], args[4], args[5]);
  END IF;
  IF left(args[3], 11) = '__sc_trash_' THEN RETURN false; END IF;
  directory := to_regclass(format('%I.%I', stamp.schema_name, args[3]));
  IF directory IS NULL OR NOT EXISTS (SELECT FROM pg_class WHERE oid = directory AND relkind = 'r')
     OR EXISTS (
       SELECT FROM (VALUES (directory::oid, args[4]), (directory::oid, args[5])) required(rel, col)
       WHERE NOT EXISTS (SELECT FROM pg_attribute
         WHERE attrelid = required.rel AND attname = required.col AND attnum > 0 AND NOT attisdropped)
     ) THEN
    IF repair THEN
      RAISE WARNING 'Skipping guard for %.%.% with missing directory or columns', stamp.schema_name, stamp.table_name, stamp.tgname;
    END IF;
    RETURN false;
  END IF;
  IF EXISTS (SELECT FROM pg_trigger WHERE tgrelid = directory
      AND tgfoid = 'public.sc_tpl_guard_binding()'::regprocedure
      AND tgtype = 31 AND tgenabled = 'O' AND tgqual IS NULL AND cardinality(tgattr) = 0
      AND string_to_array(encode(tgargs, 'escape'), chr(92) || '000') = ARRAY[args[4], args[5], '']) THEN
    RETURN false;
  END IF;
  IF NOT repair THEN RETURN true; END IF;
  LOOP
    guard_name := 'binding_guard_' || suffix;
    EXIT WHEN NOT EXISTS (SELECT FROM pg_trigger
      WHERE tgrelid = directory AND tgname = guard_name);
    suffix := suffix + 1;
  END LOOP;
  EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON %I.%I
    FOR EACH ROW EXECUTE FUNCTION public.sc_tpl_guard_binding(%L,%L)',
    guard_name, stamp.schema_name, args[3], args[4], args[5]);
  RETURN true;
END $$;

-- Table DDL runs as the circle role, which cannot install platform triggers.
-- Use the migration owner's privileges only for catalog-identified stamps in
-- the affected circle. A replacement already has both events, and a companion
-- uses a different function, so nested CREATE TRIGGER calls terminate.
CREATE OR REPLACE FUNCTION public.sc_stamp_created() RETURNS event_trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  stamp_oid oid;
BEGIN
  IF TG_TAG <> 'CREATE TRIGGER' THEN
    -- A new table, added column or rename (including trash restore) can
    -- complete a directory or bring a stamped table back into use.
    FOR stamp_oid IN
      SELECT DISTINCT g.oid FROM pg_event_trigger_ddl_commands() cmd
      JOIN pg_class changed ON changed.oid = cmd.objid
      JOIN pg_namespace n ON n.oid = changed.relnamespace
      JOIN pg_class stamped ON stamped.relnamespace = n.oid
      JOIN pg_trigger g ON g.tgrelid = stamped.oid
      WHERE cmd.classid = 'pg_class'::regclass AND changed.relkind = 'r'
        AND n.nspname ~ '^c_[a-f0-9]{12}$'
        AND g.tgfoid = 'public.sc_tpl_stamp_actor()'::regprocedure
        AND (stamped.oid = changed.oid OR changed.relname =
          (string_to_array(encode(g.tgargs, 'escape'), chr(92) || '000'))[3])
      ORDER BY g.oid
    LOOP
      PERFORM public.sc_repair_stamp(stamp_oid, true);
    END LOOP;
    RETURN;
  END IF;
  FOR stamp_oid IN
    SELECT cmd.objid FROM pg_event_trigger_ddl_commands() cmd
    JOIN pg_trigger g ON g.oid = cmd.objid
    WHERE cmd.classid = 'pg_trigger'::regclass
      AND g.tgfoid = 'public.sc_tpl_stamp_actor()'::regprocedure
  LOOP
    PERFORM public.sc_repair_stamp(stamp_oid, true);
  END LOOP;
END $$;

REVOKE EXECUTE ON FUNCTION public.sc_repair_stamp(oid, boolean), public.sc_stamp_created()
  FROM PUBLIC, shared_context_sql_exec;
DROP EVENT TRIGGER IF EXISTS sc_stamp_created;
CREATE EVENT TRIGGER sc_stamp_created ON ddl_command_end
  WHEN TAG IN ('CREATE TRIGGER', 'CREATE TABLE', 'ALTER TABLE') EXECUTE FUNCTION public.sc_stamp_created();

-- Match lockSchema before inspecting each circle. Standalone schemas used
-- without the hub catalog have no gateway writers to serialize with.
DO $$
DECLARE
  circle_schema text;
  circle_id uuid;
  stamp_oid oid;
BEGIN
  FOR circle_schema IN
    SELECT nspname FROM pg_namespace WHERE nspname ~ '^c_[a-f0-9]{12}$' ORDER BY nspname
  LOOP
    IF to_regclass('public.circles') IS NOT NULL THEN
      SELECT id INTO circle_id FROM public.circles c WHERE c.schema_name = circle_schema;
      IF circle_id IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtext('sc_schema:' || circle_id));
      END IF;
    END IF;
    FOR stamp_oid IN
      SELECT g.oid FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = circle_schema AND g.tgfoid = 'public.sc_tpl_stamp_actor()'::regprocedure
      ORDER BY c.relname, g.tgname
    LOOP
      PERFORM public.sc_repair_stamp(stamp_oid, true);
    END LOOP;
  END LOOP;
END $$;
