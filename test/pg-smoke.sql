-- Run against a fresh database as its owner with CREATEROLE and event trigger privileges:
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
\ir ../migrations/003_templates_radar_bootstrap.sql
\ir ../migrations/007_webhooks.sql
\ir ../migrations/011_token_history_rotation.sql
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
\ir ../migrations/020_template_triggers.sql
\ir ../migrations/021_subscriptions_billing.sql
\ir ../migrations/022_authorship_hardening.sql
\ir ../migrations/023_billing_tiers_and_history_storage.sql
-- Match 023's grouped whole-row representation. A plain aggregate may
-- measure a different tuple representation on PostgreSQL 18.
CREATE TEMP VIEW history_mismatch AS
  SELECT c.id FROM circles c
  LEFT JOIN (SELECT circle_id, sum(pg_column_size(t)) AS bytes FROM commits t GROUP BY circle_id) a ON a.circle_id=c.id
  LEFT JOIN (SELECT circle_id, sum(pg_column_size(t)) AS bytes FROM commit_changes t GROUP BY circle_id) b ON b.circle_id=c.id
  WHERE c.history_bytes <> coalesce(a.bytes,0) + coalesce(b.bytes,0);
DO $$
BEGIN
  IF EXISTS (SELECT FROM history_mismatch) THEN
    RAISE EXCEPTION 'Incorrect history backfill';
  END IF;
END $$;
UPDATE commits SET message = message || ' (edited)';
DELETE FROM commit_changes WHERE id = (SELECT min(id) FROM commit_changes);
DO $$
BEGIN
  IF EXISTS (SELECT FROM history_mismatch) THEN
    RAISE EXCEPTION 'Incorrect incremental history accounting';
  END IF;
END $$;

\ir ../migrations/024_runtime_role_separation.sql
\ir ../migrations/025_protect_trigger_and_irreversible.sql
\ir ../migrations/026_webhook_row_match_and_compaction.sql
\ir ../migrations/027_compaction_circle_index.sql
CREATE TEMP VIEW legacy_history AS SELECT * FROM c_111111111111._commits;
\ir ../migrations/028_history_skeleton_and_views.sql
\ir ../migrations/032_protect_revert_requires_admin.sql
\ir ../migrations/033_workspace_slug_aliases.sql
INSERT INTO files(circle_id,s3_key,filename,mime_type,size_bytes,status,uploaded_by)
  SELECT id,'smoke/v1','a.txt','text/plain',1,'ready','agent:smoke' FROM circles WHERE slug='one';
\ir ../migrations/034_file_versions.sql
\ir ../migrations/035_magic_links.sql
\ir ../migrations/036_circle_slug_aliases.sql
DO $$
BEGIN
  IF (SELECT count(*) FROM legacy_history)<>1 OR
     (SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute
      WHERE attrelid='c_111111111111._commits'::regclass AND attnum>0) <>
     ARRAY['id','parent_commit_id','author_email','author_agent_label','message','tables_touched',
           'row_changes_count','truncated','reverts_commit_id','created_at','author_token_id',
           'head','compacted_at','redacted_at','redacted_by'] THEN
    RAISE EXCEPTION 'Incompatible _commits upgrade';
  END IF;
END $$;
SELECT set_config('app.read_ids',id::text,true) FROM circles WHERE slug='one';
SET LOCAL ROLE shared_context_sql_exec;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM r_c_111111111111._changes WHERE head=1 AND table_name='entries')
     OR EXISTS (SELECT FROM r_c_222222222222._commits)
     OR has_table_privilege(current_user,'r_c_111111111111._changes','UPDATE') THEN
    RAISE EXCEPTION 'History isolation failed';
  END IF;
END $$;
RESET ROLE;
CREATE ROLE worker_runtime LOGIN NOCREATEROLE NOCREATEDB NOBYPASSRLS;
GRANT shared_context_app TO worker_runtime WITH INHERIT TRUE, SET TRUE;
SET LOCAL ROLE worker_runtime;
INSERT INTO workspace_slug_aliases(alias,workspace_id) SELECT 'former-slug',workspace_id FROM circles WHERE slug='one';
UPDATE workspace_slug_aliases SET created_at=now() WHERE alias='former-slug';
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM workspace_slug_aliases WHERE alias='former-slug')
     OR has_table_privilege('shared_context_sql_exec','public.workspace_slug_aliases','SELECT') THEN
    RAISE EXCEPTION 'Incorrect workspace alias privileges';
  END IF;
END $$;
DELETE FROM workspace_slug_aliases WHERE alias='former-slug';
INSERT INTO file_versions(file_id,circle_id,version,s3_key,filename,mime_type,size_bytes,uploaded_by)
  SELECT id,circle_id,2,'smoke/v2',filename,mime_type,2,uploaded_by FROM files WHERE s3_key='smoke/v1';
UPDATE file_versions SET status='ready' WHERE s3_key='smoke/v2';
DO $$
BEGIN
  IF (SELECT array_agg(version||status ORDER BY version) FROM file_versions) <> ARRAY['1ready','2ready']
     OR has_table_privilege('shared_context_sql_exec','public.file_versions','SELECT') THEN
    RAISE EXCEPTION 'Incorrect file version backfill or privileges';
  END IF;
END $$;
DELETE FROM file_versions WHERE s3_key='smoke/v2';
DELETE FROM files WHERE s3_key='smoke/v1';
SELECT sc_instrument(id) FROM circles;
INSERT INTO circles(slug,name,schema_name,role_name,workspace_id)
  SELECT 'three','Three','c_333333333333','role_c_333333333333',workspace_id FROM circles WHERE slug='one';
SELECT sc_provision_circle(id,schema_name,role_name) FROM circles WHERE slug='three';
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_event_trigger WHERE evtname='sc_stamp_created' AND evtenabled='O')
     OR NOT EXISTS (SELECT FROM circles WHERE slug='three' AND NOT shared_executor)
     OR EXISTS (SELECT FROM circles WHERE NOT pg_has_role(current_user,role_name,'SET')
                                      OR NOT pg_has_role(current_user,role_name,'USAGE'))
     OR has_function_privilege('shared_context_sql_exec','public.sc_drop_circle_role(uuid)','EXECUTE')
     OR has_function_privilege('shared_context_sql_exec','public.sc_create_circle_role(uuid,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Runtime role separation failed';
  END IF;
  BEGIN
    PERFORM public.sc_create_circle_role(id,'role_c_111111111111') FROM circles WHERE slug='three';
    RAISE EXCEPTION 'Accepted mismatched circle role';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Invalid circle role' THEN RAISE; END IF;
  END;
END $$;
SET LOCAL ROLE role_c_333333333333;
CREATE TABLE c_333333333333.directory(id text PRIMARY KEY, tokens text[]);
CREATE TABLE c_333333333333.posts(id text PRIMARY KEY, actor text, claim text);
SET LOCAL ROLE worker_runtime;
CREATE TRIGGER stamp BEFORE INSERT ON c_333333333333.posts FOR EACH ROW
  EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','claim','directory','id','tokens');
SELECT sc_instrument(id) FROM circles WHERE slug='three';
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='c_333333333333.posts'::regclass AND tgname='stamp' AND tgtype=23)
     OR NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='c_333333333333.directory'::regclass
                    AND tgfoid='public.sc_tpl_guard_binding()'::regprocedure) THEN
    RAISE EXCEPTION 'Runtime stamp upgrade or guard missing';
  END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT FROM unnest(ARRAY['public.sc_tpl_protect()', 'public.sc_audit_trigger()']) fn
    WHERE has_function_privilege('shared_context_sql_exec',fn,'EXECUTE')
       OR NOT has_function_privilege(current_user,fn,'EXECUTE')) THEN
    RAISE EXCEPTION 'Incorrect trigger grants';
  END IF;
END $$;
CREATE TRIGGER protect_kept BEFORE UPDATE OR DELETE ON c_111111111111.entries
  FOR EACH ROW EXECUTE FUNCTION public.sc_tpl_protect('kept');
SET LOCAL ROLE role_c_111111111111;
ALTER TABLE c_111111111111.entries ADD CONSTRAINT positive CHECK (k>0) NOT VALID;
ALTER TABLE c_111111111111.entries VALIDATE CONSTRAINT positive;
ALTER TABLE c_111111111111.entries DROP CONSTRAINT positive;
SELECT set_config('app.commit_destructive','no',true),set_config('app.circle_admin','yes',true);
DO $$
BEGIN
  BEGIN
    DELETE FROM c_111111111111.entries WHERE k=1;
    RAISE EXCEPTION 'Unintentional delete allowed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO c_111111111111.entries VALUES (1,1,'updated','stable')
    ON CONFLICT (k,part) DO UPDATE SET note=excluded.note,kept=excluded.kept;
  IF current_setting('app.commit_destructive') <> 'yes' THEN
    RAISE EXCEPTION 'Upsert update after capture limit missed';
  END IF;
END $$;
SAVEPOINT replay_test;
SELECT set_config('app.replaying','yes',true), set_config('app.replay_table','entries',true),
       set_config('app.circle_admin','no',true);
DO $$
BEGIN
  UPDATE c_111111111111.entries SET note='allowed' WHERE k=1;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing replay fixture'; END IF;
  BEGIN
    UPDATE c_111111111111.entries SET kept='blocked' WHERE k=1;
    RAISE EXCEPTION 'Protected replay allowed without admin scope';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE '%admin token scope%' THEN RAISE; END IF;
  END;
  PERFORM set_config('app.circle_admin','yes',true);
  UPDATE c_111111111111.entries SET kept='allowed' WHERE k=1;
END $$;
ROLLBACK TO replay_test;
RESET ROLE;
UPDATE commit_changes SET before_diff=NULL,after_diff=NULL WHERE circle_id='00000000-0000-4000-8000-000000000001';
DO $$
BEGIN
  IF EXISTS (SELECT FROM history_mismatch) OR
     NOT EXISTS (SELECT FROM c_111111111111._changes WHERE pk IS NOT NULL AND before_diff IS NULL AND after_diff IS NULL)
     OR has_table_privilege('role_c_333333333333','c_333333333333._changes','DELETE') THEN
    RAISE EXCEPTION 'Compacted history accounting or new circle grants incorrect';
  END IF;
END $$;
SET LOCAL ROLE worker_runtime;
UPDATE circles SET archived_at=now() WHERE slug='three';
DROP SCHEMA r_c_333333333333,c_333333333333 CASCADE;
SELECT sc_drop_circle_role(id) FROM circles WHERE slug='three';
DELETE FROM circles WHERE slug='three';
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='role_c_333333333333') THEN
    RAISE EXCEPTION 'Archived role survived deletion';
  END IF;
END $$;
ROLLBACK;
\echo 'PostgreSQL 18 smoke checks passed and rolled back.'
