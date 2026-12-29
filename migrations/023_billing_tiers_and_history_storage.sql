-- lock-checked: one-time history scan under write locks keeps the backfill and trigger cutover atomic.
ALTER TABLE public.workspaces ALTER COLUMN storage_limit_bytes SET DEFAULT 104857600;
UPDATE public.workspaces SET storage_limit_bytes = 104857600
WHERE plan = 'free' AND plan_source = 'default' AND monthly_ops_limit = 100000 AND storage_limit_bytes = 536870912;

LOCK TABLE public.commits, public.commit_changes IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE public.circles ADD COLUMN IF NOT EXISTS history_bytes bigint NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION public.sc_recount_history_bytes() RETURNS void
LANGUAGE sql SET search_path = pg_catalog AS $$
  UPDATE public.circles c SET history_bytes = coalesce(h.bytes, 0)
  FROM public.circles all_circles
  LEFT JOIN (
    SELECT circle_id, sum(bytes) AS bytes FROM (
      SELECT circle_id, sum(pg_column_size(t)) AS bytes FROM public.commits t GROUP BY circle_id
      UNION ALL
      SELECT circle_id, sum(pg_column_size(t)) AS bytes FROM public.commit_changes t GROUP BY circle_id
    ) totals GROUP BY circle_id
  ) h ON h.circle_id = all_circles.id
  WHERE c.id = all_circles.id;
$$;
REVOKE EXECUTE ON FUNCTION public.sc_recount_history_bytes() FROM PUBLIC, shared_context_sql_exec;

CREATE OR REPLACE FUNCTION public.sc_history_bytes() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  changes text;
  row_delta record;
  pending bigint := nullif(current_setting('app.history_delta', true), '')::bigint;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    PERFORM public.sc_recount_history_bytes();
    RETURN NULL;
  END IF;

  -- Cast transition rows to their table type so sorting preserves the same size as a table scan.
  IF TG_OP <> 'INSERT' THEN
    changes := 'SELECT circle_id, -sum(pg_column_size(t::public.%I)) AS bytes FROM old_rows t GROUP BY circle_id';
  END IF;
  IF TG_OP <> 'DELETE' THEN
    changes := concat_ws(' UNION ALL ', changes,
      'SELECT circle_id, sum(pg_column_size(t::public.%I)) AS bytes FROM new_rows t GROUP BY circle_id');
  END IF;

  changes := format(changes, TG_TABLE_NAME, TG_TABLE_NAME);
  FOR row_delta IN EXECUTE
    'SELECT circle_id, sum(bytes) AS bytes FROM (' || changes || ') d GROUP BY circle_id HAVING sum(bytes) <> 0 ORDER BY circle_id'
  LOOP
    -- Audit writes one row per statement. The engine folds these deltas into the locked head update.
    IF pending IS NOT NULL THEN
      pending := pending + row_delta.bytes;
      PERFORM set_config('app.history_delta', pending::text, true);
    ELSE
      UPDATE public.circles SET history_bytes = greatest(0, history_bytes + row_delta.bytes)
      WHERE id = row_delta.circle_id;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION public.sc_history_bytes() FROM PUBLIC, shared_context_sql_exec;

DO $$
DECLARE
  relation text;
  operation text;
  transition text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['commits', 'commit_changes'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS sc_history_bytes ON public.%I', relation);
    FOREACH operation IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] LOOP
      transition := CASE operation
        WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows'
        WHEN 'UPDATE' THEN 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows'
        WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows'
        ELSE ''
      END;
      EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', 'sc_history_bytes_' || lower(operation), relation);
      EXECUTE format('CREATE TRIGGER %I AFTER %s ON public.%I %s FOR EACH STATEMENT EXECUTE FUNCTION public.sc_history_bytes()',
        'sc_history_bytes_' || lower(operation), operation, relation, transition);
    END LOOP;
  END LOOP;
END $$;

SELECT public.sc_recount_history_bytes();
