-- Optional smoke test on an isolated migrated database, as the Worker role.
-- Deliberately omit application predicates to exercise Postgres enforcement.
BEGIN;
DO $$
DECLARE
  uid uuid := gen_random_uuid();
  outsider uuid := gen_random_uuid();
  cid uuid := gen_random_uuid();
  tid uuid := gen_random_uuid();
  iid uuid := gen_random_uuid();
BEGIN
  IF NOT row_security_active('items') THEN
    RAISE EXCEPTION 'Worker role bypasses RLS';
  END IF;
  INSERT INTO users(id,email,display_name)
    VALUES (uid,uid::text||'@example.invalid','RLS test'),
           (outsider,outsider::text||'@example.invalid','Other');
  PERFORM set_config('sc.user_id',uid::text,true), set_config('sc.agent_id','',true);
  INSERT INTO circles(id,slug,name,kind,created_by) VALUES (cid,cid::text,'Test','test',uid);
  INSERT INTO circle_members(circle_id,user_id,role) VALUES (cid,uid,'owner');
  INSERT INTO items(id,circle_id,title,tags,source_actor,protected)
    VALUES (iid,cid,'Invoice',ARRAY['wedding'],'test',true);
  IF NOT EXISTS (SELECT FROM items WHERE id=iid AND tsv @@ plainto_tsquery('simple','invoice wedding')) THEN
    RAISE EXCEPTION 'Owner read or generated search vector failed';
  END IF;
  INSERT INTO agent_tokens(id,user_id,label,token_prefix,token_hash,allowed_circle_ids,scopes)
    VALUES (tid,uid,'test','test',tid::text,ARRAY[cid],ARRAY['read','write']);
  PERFORM set_config('sc.agent_id',tid::text,true);
  IF NOT EXISTS (SELECT FROM items WHERE id=iid) THEN
    RAISE EXCEPTION 'Scoped read failed';
  END IF;
  UPDATE items SET title='blocked' WHERE id=iid;
  IF FOUND THEN RAISE EXCEPTION 'Agent updated protected item'; END IF;
  UPDATE agent_tokens SET revoked_at=now() WHERE id=tid;
  IF EXISTS (SELECT FROM items WHERE id=iid) THEN
    RAISE EXCEPTION 'Revoked token could still read';
  END IF;
  PERFORM set_config('sc.user_id',outsider::text,true),set_config('sc.agent_id','',true);
  IF EXISTS (SELECT FROM circles WHERE id=cid) OR EXISTS (SELECT FROM items WHERE id=iid) THEN
    RAISE EXCEPTION 'Non-member could read';
  END IF;
END $$;
ROLLBACK;
