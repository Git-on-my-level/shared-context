-- Run against a fresh database as its owner with CREATEROLE:
-- psql -X "$DATABASE_URL_UNPOOLED" -f test/pg-smoke.sql
\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
  IF current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999 THEN
    RAISE EXCEPTION 'This smoke test requires PostgreSQL 18';
  END IF;
END $$;
\ir ../migrations/001_init.sql

INSERT INTO circles(id,slug,name,schema_name,role_name) VALUES
 ('00000000-0000-4000-8000-000000000001','one','One','c_111111111111','role_c_111111111111'),
 ('00000000-0000-4000-8000-000000000002','two','Two','c_222222222222','role_c_222222222222');
INSERT INTO users(email,display_name) VALUES('owner@example.test','Owner');
UPDATE circles SET created_by=(SELECT id FROM users) WHERE slug='one';
\ir ../migrations/002_workspaces_invites_usage.sql
\ir ../migrations/002_workspaces_invites_usage.sql
\ir ../migrations/010_membership_root.sql
\ir ../migrations/012_workspace_slugs_archive.sql
\ir ../migrations/013_session_epoch.sql
\ir ../migrations/014_proposals_trash.sql
DO $$
BEGIN
  IF (SELECT count(*) FROM workspaces)<>2 OR
    NOT EXISTS (SELECT FROM circles c JOIN workspace_members m ON c.workspace_id=m.workspace_id
      WHERE c.slug='one' AND c.created_by=m.user_id AND m.role='owner') THEN
    RAISE EXCEPTION 'Workspace backfill failed';
  END IF;
END $$;
SELECT sc_provision_circle(id,schema_name,role_name) FROM circles;
DO $$
BEGIN
  IF EXISTS (SELECT FROM circles WHERE shared_executor) THEN
    RAISE EXCEPTION 'Expected per-circle roles. Run as a login with CREATEROLE';
  END IF;
END $$;
INSERT INTO commits(id,circle_id,author_email,message,sql_text)
SELECT gen_random_uuid(),id,'smoke@example.test',slug,'smoke' FROM circles;
SELECT set_config('app.circle_id',circle_id::text,true),set_config('app.commit_id',id::text,true),
       set_config('app.commit_change_count','0',true)
FROM commits WHERE message='one';

SET LOCAL ROLE role_c_222222222222;
CREATE TABLE c_222222222222.private_data(id int PRIMARY KEY);
RESET ROLE;
SELECT sc_instrument(id) FROM circles WHERE slug='two';
SET LOCAL ROLE role_c_111111111111;
SET LOCAL search_path=c_111111111111;
CREATE TABLE entries (k int,part int,note text,kept text,PRIMARY KEY(k,part));
RESET ROLE;
SET LOCAL search_path=public;
SELECT sc_instrument(id) FROM circles WHERE slug='one';
SELECT sc_instrument(id) FROM circles WHERE slug='one';
DO $$
BEGIN
  BEGIN
    CREATE TABLE c_111111111111.invalid(x text);
    PERFORM public.sc_instrument(id) FROM public.circles WHERE slug='one';
    RAISE EXCEPTION 'Accepted a table without a key';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'Declare a PRIMARY KEY%' THEN RAISE; END IF;
  END;
END $$;
SET LOCAL ROLE role_c_111111111111;
SET LOCAL search_path=c_111111111111;
INSERT INTO entries VALUES (7,1,'old','stable');
UPDATE entries SET note=NULL;
UPDATE entries SET note=note;
DELETE FROM entries;
DO $$
BEGIN
  IF (SELECT count(*) FROM _commits)<>1 OR
     NOT EXISTS (SELECT FROM _commits WHERE message='one' AND row_changes_count=3) THEN
    RAISE EXCEPTION 'Incorrect commit visibility or change count';
  END IF;
  BEGIN
    PERFORM 1 FROM public.commits;
    RAISE EXCEPTION 'Control data exposed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE _commits SET message='bad';
    RAISE EXCEPTION 'History was writable';
  EXCEPTION WHEN insufficient_privilege OR object_not_in_prerequisite_state OR feature_not_supported THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM c_222222222222.private_data;
    RAISE EXCEPTION 'Cross-circle read succeeded';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO c_222222222222.private_data VALUES (1);
    RAISE EXCEPTION 'Cross-circle write succeeded';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
SET LOCAL search_path=public;
DO $$
BEGIN
  IF (SELECT count(*) FROM commit_changes WHERE pk='{"k":7,"part":1}')<>3
     OR NOT EXISTS (SELECT FROM commit_changes WHERE op='INSERT' AND before_diff IS NULL
                    AND after_diff='{"k":7,"part":1,"note":"old","kept":"stable"}')
     OR NOT EXISTS (SELECT FROM commit_changes WHERE op='UPDATE' AND before_diff='{"note":"old"}'
                    AND after_diff='{"note":null}')
     OR NOT EXISTS (SELECT FROM commit_changes WHERE op='DELETE' AND after_diff IS NULL
                    AND before_diff='{"k":7,"part":1,"note":null,"kept":"stable"}') THEN
    RAISE EXCEPTION 'Incorrect deltas';
  END IF;
END $$;
SET LOCAL ROLE role_c_111111111111;
INSERT INTO c_111111111111.entries SELECT i,1,'test','stable' FROM generate_series(1,501) i;
RESET ROLE;
DO $$
BEGIN
  IF (SELECT count(*) FROM commit_changes)<>500
    OR NOT EXISTS (SELECT FROM commits WHERE message='one' AND truncated AND row_changes_count=504) THEN
    RAISE EXCEPTION 'Bulk change count or cap incorrect';
  END IF;
END $$;

SELECT set_config('app.read_ids',id::text,true) FROM circles WHERE slug='one';
SET LOCAL ROLE shared_context_sql_exec;
DO $$
BEGIN
  IF (SELECT count(*) FROM r_c_111111111111.entries)<>501 OR EXISTS (SELECT FROM r_c_222222222222._commits) THEN
    RAISE EXCEPTION 'Read views did not respect selected circles';
  END IF;
  BEGIN
    PERFORM 1 FROM c_111111111111.entries;
    RAISE EXCEPTION 'Shared role could access a base table';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
SELECT set_config('app.read_ids',string_agg(id::text,','),true) FROM circles;
SET LOCAL ROLE shared_context_sql_exec;
DO $$
BEGIN
  IF (SELECT count(*) FROM r_c_111111111111._commits CROSS JOIN r_c_222222222222._commits)<>1 THEN
    RAISE EXCEPTION 'Expected an authorized cross-circle join';
  END IF;
END $$;
RESET ROLE;
SET LOCAL search_path=public;
\ir ../migrations/021_subscriptions_billing.sql
\ir ../migrations/023_billing_tiers_and_history_storage.sql
DO $$
BEGIN
  IF (SELECT sum(history_bytes) FROM circles) <>
     (SELECT sum(pg_column_size(t)) FROM commits t) + (SELECT sum(pg_column_size(t)) FROM commit_changes t) THEN
    RAISE EXCEPTION 'Incorrect history backfill';
  END IF;
END $$;
UPDATE commits SET message = message || ' (edited)';
DELETE FROM commit_changes WHERE id = (SELECT min(id) FROM commit_changes);
DO $$
BEGIN
  IF (SELECT sum(history_bytes) FROM circles) <>
     (SELECT sum(pg_column_size(t)) FROM commits t) + (SELECT sum(pg_column_size(t)) FROM commit_changes t) THEN
    RAISE EXCEPTION 'Incorrect incremental history accounting';
  END IF;
END $$;
ROLLBACK;
\echo 'PostgreSQL 18 smoke checks passed and rolled back.'
