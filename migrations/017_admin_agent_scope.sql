-- Additive and re-runnable. Allows the opt-in 'admin' scope on agent_tokens and bootstrap_tokens.
-- An admin token always includes both 'read' and 'write'.
SET LOCAL search_path = public;

DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT conrelid::regclass AS tbl, conname
    FROM pg_constraint
    WHERE contype = 'c'
      AND conrelid IN ('public.agent_tokens'::regclass, 'public.bootstrap_tokens'::regclass)
      AND pg_get_constraintdef(oid) LIKE '%scopes%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', rec.tbl, rec.conname);
  END LOOP;
END $$;

ALTER TABLE agent_tokens
  ADD CONSTRAINT agent_tokens_scopes_check
  CHECK (
    scopes <@ ARRAY['read','write','admin']
    AND 'read' = ANY(scopes)
    AND (NOT ('admin' = ANY(scopes)) OR 'write' = ANY(scopes))
  );

ALTER TABLE bootstrap_tokens
  ADD CONSTRAINT bootstrap_tokens_scopes_check
  CHECK (
    scopes <@ ARRAY['read','write','admin']
    AND 'read' = ANY(scopes)
    AND (NOT ('admin' = ANY(scopes)) OR 'write' = ANY(scopes))
  );

REVOKE ALL ON agent_tokens, bootstrap_tokens FROM PUBLIC, shared_context_sql_exec;
