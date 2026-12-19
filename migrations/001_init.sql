-- Fresh dedicated database. Apply as the Worker login with psql -1 -v ON_ERROR_STOP=1.
-- Without CREATEROLE, have the database administrator bootstrap the shared role
-- and grant membership to this login first (see README).
SET LOCAL search_path = public;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='shared_context_sql_exec') THEN
    CREATE ROLE shared_context_sql_exec NOLOGIN NOINHERIT;
    GRANT shared_context_sql_exec TO CURRENT_USER WITH INHERIT TRUE;
    GRANT shared_context_sql_exec TO CURRENT_USER WITH SET TRUE;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='shared_context_sql_exec'
             AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls)) THEN
    RAISE EXCEPTION 'shared_context_sql_exec must be a dedicated unprivileged NOLOGIN role';
  END IF;
  IF NOT pg_has_role(current_user,'shared_context_sql_exec','USAGE')
     OR NOT pg_has_role(current_user,'shared_context_sql_exec','SET') THEN
    RAISE EXCEPTION 'Grant shared_context_sql_exec to the Worker login WITH INHERIT TRUE, SET TRUE';
  END IF;
END $$;
REVOKE ALL ON SCHEMA public FROM PUBLIC, shared_context_sql_exec;

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL CHECK (email=lower(email)),
  display_name text NOT NULL,
  avatar_url text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE circles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text UNIQUE NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  schema_name text UNIQUE NOT NULL CHECK (schema_name ~ '^c_[a-f0-9]{12}$'),
  role_name text UNIQUE NOT NULL CHECK (role_name='role_'||schema_name),
  shared_executor boolean NOT NULL DEFAULT false,
  head_commit_id uuid,
  created_by uuid REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE circle_members (
  circle_id uuid REFERENCES circles ON DELETE CASCADE,
  email text NOT NULL CHECK (email=lower(email)),
  user_id uuid REFERENCES users ON DELETE SET NULL,
  role text NOT NULL CHECK (role IN ('owner','editor','reader')),
  invited_by uuid REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(circle_id,email)
);
CREATE INDEX memberships_by_user ON circle_members(user_id);
CREATE TABLE commits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  circle_id uuid NOT NULL REFERENCES circles ON DELETE CASCADE,
  parent_commit_id uuid REFERENCES commits,
  author_user_id uuid REFERENCES users,
  author_email text NOT NULL,
  author_agent_label text,
  message text NOT NULL,
  sql_text text NOT NULL,
  tables_touched text[] NOT NULL DEFAULT '{}',
  row_changes_count int NOT NULL DEFAULT 0,
  truncated boolean NOT NULL DEFAULT false,
  reverts_commit_id uuid REFERENCES commits,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE circles ADD FOREIGN KEY (head_commit_id) REFERENCES commits;
CREATE INDEX circle_log ON commits(circle_id,created_at DESC);
CREATE TABLE commit_changes (
  id bigserial PRIMARY KEY,
  commit_id uuid NOT NULL REFERENCES commits ON DELETE CASCADE,
  circle_id uuid NOT NULL,
  table_name text NOT NULL,
  op text NOT NULL CHECK (op IN ('INSERT','UPDATE','DELETE')),
  pk jsonb NOT NULL,
  before_diff jsonb,
  after_diff jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX commit_diff ON commit_changes(circle_id,commit_id);
CREATE INDEX row_history ON commit_changes(circle_id,table_name,pk);
CREATE TABLE files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  circle_id uuid NOT NULL REFERENCES circles ON DELETE CASCADE,
  s3_key text UNIQUE NOT NULL,
  filename text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint CHECK (size_bytes > 0),
  sha256 text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','deleted')),
  uploaded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finalized_at timestamptz
);
CREATE TABLE agent_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  label text NOT NULL,
  token_prefix text NOT NULL,
  token_hash text UNIQUE NOT NULL,
  allowed_circle_ids uuid[] NOT NULL,
  scopes text[] NOT NULL CHECK (scopes <@ ARRAY['read','write'] AND 'read'=ANY(scopes)),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tokens_user ON agent_tokens(user_id);
CREATE TABLE oauth_clients (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  redirect_uris text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE oauth_codes (
  code_hash text PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES oauth_clients,
  user_id uuid NOT NULL REFERENCES users,
  redirect_uri text NOT NULL,
  resource text NOT NULL,
  challenge text NOT NULL,
  scopes text[] NOT NULL CHECK (scopes <@ ARRAY['read','write'] AND 'read'=ANY(scopes)),
  circle_id uuid NOT NULL REFERENCES circles,
  expires_at timestamptz NOT NULL
);

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, shared_context_sql_exec;

-- The shared executor sees only barrier views in r_c_... schemas. The
-- transaction supplies the authorized circle IDs before switching roles.
CREATE FUNCTION public.sc_read_view(s text, t text, cid uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  EXECUTE format(
    'CREATE OR REPLACE VIEW %I.%I WITH (security_barrier=true) AS
     SELECT * FROM %I.%I WHERE %L = ANY(string_to_array(current_setting(''app.read_ids'',true),'','')) OFFSET 0',
    'r_'||s,t,s,t,cid);
  EXECUTE format('GRANT SELECT ON %I.%I TO shared_context_sql_exec','r_'||s,t);
END $$;

CREATE FUNCTION public.sc_provision_circle(p_circle_id uuid, p_schema_name text, p_role_name text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  shared boolean := false;
BEGIN
  IF NOT EXISTS (SELECT FROM public.circles WHERE id=p_circle_id
                 AND schema_name=p_schema_name AND role_name=p_role_name) THEN
    RAISE EXCEPTION 'Invalid circle identifiers';
  END IF;
  BEGIN
    EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT',p_role_name);
    EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE',p_role_name);
    EXECUTE format('GRANT %I TO CURRENT_USER WITH SET TRUE',p_role_name);
  EXCEPTION WHEN insufficient_privilege THEN
    shared := true;
    UPDATE public.circles SET shared_executor=true WHERE id=p_circle_id;
  END;
  EXECUTE format('CREATE SCHEMA %I',p_schema_name);
  IF NOT shared THEN
    EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO %I',p_schema_name,p_role_name);
  END IF;
  EXECUTE format(
    'CREATE VIEW %I._commits WITH (security_barrier=true) AS
     SELECT id,parent_commit_id,author_email,author_agent_label,message,tables_touched,
            row_changes_count,truncated,reverts_commit_id,created_at
     FROM public.commits WHERE circle_id=%L OFFSET 0',p_schema_name,p_circle_id);
  EXECUTE format('GRANT SELECT ON %I._commits TO %I',p_schema_name,
                 CASE WHEN shared THEN 'shared_context_sql_exec' ELSE p_role_name END);
  EXECUTE format('CREATE SCHEMA %I','r_'||p_schema_name);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO shared_context_sql_exec','r_'||p_schema_name);
  PERFORM public.sc_read_view(p_schema_name,'_commits',p_circle_id);
END $$;

CREATE FUNCTION public.sc_audit_trigger() RETURNS trigger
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

-- Called as the runtime login after table/view DDL, before any subsequent DML.
CREATE FUNCTION public.sc_instrument(cid uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  s text;
  rel record;
  keys text;
BEGIN
  SELECT schema_name INTO STRICT s FROM public.circles WHERE id=cid;
  FOR rel IN SELECT c.oid,c.relname,c.relkind FROM pg_class c
    JOIN pg_namespace ns ON ns.oid=c.relnamespace
    WHERE ns.nspname=s AND c.relkind IN ('r','v') AND c.relname<>'_commits'
  LOOP
    IF rel.relkind='r' THEN
      SELECT string_agg(a.attname,',' ORDER BY k.ord) INTO keys
      FROM pg_constraint p CROSS JOIN LATERAL unnest(p.conkey) WITH ORDINALITY k(num,ord)
      JOIN pg_attribute a ON a.attrelid=p.conrelid AND a.attnum=k.num
      WHERE p.conrelid=rel.oid AND p.contype='p';
      IF keys IS NULL THEN
        RAISE EXCEPTION 'Declare a PRIMARY KEY on table %',rel.relname;
      END IF;
      IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid=rel.oid AND tgname='sc_audit') THEN
        EXECUTE format('CREATE TRIGGER sc_audit AFTER INSERT OR UPDATE OR DELETE ON %I.%I
                        FOR EACH ROW EXECUTE FUNCTION public.sc_audit_trigger(%L)',s,rel.relname,keys);
      END IF;
    END IF;
    PERFORM public.sc_read_view(s,rel.relname,cid);
  END LOOP;
END $$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, shared_context_sql_exec;
