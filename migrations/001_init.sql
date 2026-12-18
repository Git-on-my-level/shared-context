BEGIN;

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL,
  display_name text NOT NULL,
  avatar_url text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS circles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text UNIQUE NOT NULL,
  name text NOT NULL,
  kind text NOT NULL,
  created_by uuid NOT NULL REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS circle_members (
  circle_id uuid REFERENCES circles ON DELETE CASCADE,
  user_id uuid REFERENCES users ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner','editor','reader')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (circle_id,user_id)
);
CREATE INDEX IF NOT EXISTS memberships_by_user ON circle_members (user_id);
CREATE TABLE IF NOT EXISTS kind_schemas (
  circle_id uuid REFERENCES circles ON DELETE CASCADE,
  kind text,
  description text,
  suggested_keys jsonb NOT NULL DEFAULT '[]',
  example jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (circle_id,kind)
);

-- array_to_string is polymorphic and STABLE. Only text[] is accepted here.
CREATE OR REPLACE FUNCTION sc_tag_text(text[]) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT array_to_string($1,' ') $$;
CREATE TABLE IF NOT EXISTS items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  circle_id uuid NOT NULL REFERENCES circles,
  kind text NOT NULL DEFAULT 'note',
  title text NOT NULL,
  body_md text NOT NULL DEFAULT '',
  data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data)='object'),
  tags text[] NOT NULL DEFAULT '{}',
  pinned boolean NOT NULL DEFAULT false,
  protected boolean NOT NULL DEFAULT false,
  version int NOT NULL DEFAULT 1 CHECK (version > 0),
  idempotency_key text,
  source_actor text NOT NULL,
  source_human_id uuid REFERENCES users,
  source_agent_id uuid,
  external_id text,
  source_url text,
  copied_from uuid,
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple'::regconfig,title),'A') ||
    setweight(to_tsvector('simple'::regconfig,sc_tag_text(tags)),'B') ||
    setweight(to_tsvector('simple'::regconfig,body_md),'C')
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (circle_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS item_idempotency ON items (circle_id,idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS items_recent ON items (circle_id,updated_at DESC) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS items_kind ON items (circle_id,kind) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS items_fts ON items USING gin(tsv);
CREATE TABLE IF NOT EXISTS item_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL REFERENCES items ON DELETE CASCADE,
  circle_id uuid NOT NULL,
  version int NOT NULL,
  title text NOT NULL,
  body_md text NOT NULL,
  data jsonb NOT NULL,
  tags text[] NOT NULL,
  kind text NOT NULL,
  pinned boolean NOT NULL,
  protected boolean NOT NULL,
  archived_at timestamptz,
  source_url text,
  external_id text,
  edited_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (item_id,version),
  FOREIGN KEY (circle_id,item_id) REFERENCES items(circle_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  circle_id uuid NOT NULL REFERENCES circles,
  item_id uuid REFERENCES items ON DELETE SET NULL,
  s3_key text UNIQUE NOT NULL,
  filename text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint CHECK (size_bytes > 0),
  sha256 text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','deleted')),
  uploaded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finalized_at timestamptz,
  FOREIGN KEY (circle_id,item_id) REFERENCES items(circle_id,id) ON DELETE SET NULL (item_id)
);
CREATE INDEX IF NOT EXISTS files_attached ON files(circle_id,item_id) WHERE status='ready';
CREATE TABLE IF NOT EXISTS agent_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  label text NOT NULL,
  token_prefix text NOT NULL,
  token_hash text UNIQUE NOT NULL,
  allowed_circle_ids uuid[] NOT NULL,
  scopes text[] NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tokens_user ON agent_tokens(user_id);
CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  actor_type text NOT NULL,
  actor_id text NOT NULL,
  circle_id uuid NOT NULL REFERENCES circles,
  action text NOT NULL,
  target_id text NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS activity_recent ON audit_log(circle_id,created_at DESC);
CREATE TABLE IF NOT EXISTS oauth_clients (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  redirect_uris text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash text PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES oauth_clients,
  user_id uuid NOT NULL REFERENCES users,
  redirect_uri text NOT NULL,
  resource text NOT NULL,
  challenge text NOT NULL,
  scopes text[] NOT NULL,
  circle_id uuid NOT NULL REFERENCES circles,
  expires_at timestamptz NOT NULL
);

-- Context is transaction-local. Use a dedicated non-owner role without BYPASSRLS.
CREATE OR REPLACE FUNCTION sc_user() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('sc.user_id',true),'')::uuid $$;
CREATE OR REPLACE FUNCTION sc_agent() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('sc.agent_id',true),'')::uuid $$;
CREATE OR REPLACE FUNCTION sc_granted(cid uuid, permission text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT sc_agent() IS NULL OR EXISTS (
    SELECT FROM agent_tokens t WHERE t.id=sc_agent() AND t.user_id=sc_user()
      AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at>now())
      AND cid=ANY(t.allowed_circle_ids) AND permission=ANY(t.scopes))
$$;

ALTER TABLE circle_members ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS own_membership ON circle_members;
CREATE POLICY own_membership ON circle_members FOR SELECT
  USING (user_id=sc_user() AND sc_granted(circle_id,'read'));
CREATE OR REPLACE FUNCTION sc_access(cid uuid, writing boolean) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT FROM circle_members m WHERE m.circle_id=cid AND m.user_id=sc_user()
    AND (NOT writing OR (m.role IN ('owner','editor') AND sc_granted(cid,'write'))))
$$;
ALTER TABLE circles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS circle_read ON circles;
CREATE POLICY circle_read ON circles FOR SELECT USING (
  sc_access(id,false) OR (sc_agent() IS NULL AND created_by=sc_user() AND created_at=now()));
DROP POLICY IF EXISTS circle_create ON circles;
CREATE POLICY circle_create ON circles FOR INSERT WITH CHECK (
  sc_agent() IS NULL AND created_by=sc_user() AND created_at=now());
DROP POLICY IF EXISTS bootstrap_owner ON circle_members;
CREATE POLICY bootstrap_owner ON circle_members FOR INSERT WITH CHECK (
  sc_agent() IS NULL AND user_id=sc_user() AND role='owner' AND EXISTS (
    SELECT FROM circles WHERE id=circle_id AND created_by=sc_user() AND created_at=now()));

DO $$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['kind_schemas','items','item_revisions','files','audit_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
    EXECUTE format('DROP POLICY IF EXISTS circle_read ON %I',tab);
    EXECUTE format('CREATE POLICY circle_read ON %I FOR SELECT USING (sc_access(circle_id,false))',tab);
    EXECUTE format('DROP POLICY IF EXISTS circle_insert ON %I',tab);
    EXECUTE format('CREATE POLICY circle_insert ON %I FOR INSERT WITH CHECK (sc_access(circle_id,true))',tab);
    EXECUTE format('DROP POLICY IF EXISTS circle_update ON %I',tab);
    IF tab IN ('kind_schemas','items','files') THEN
      EXECUTE format('CREATE POLICY circle_update ON %I FOR UPDATE USING (sc_access(circle_id,true)) WITH CHECK (sc_access(circle_id,true))',tab);
    END IF;
  END LOOP;
END $$;
DROP POLICY IF EXISTS agent_protection ON items;
CREATE POLICY agent_protection ON items AS RESTRICTIVE FOR UPDATE
  USING (sc_agent() IS NULL OR NOT protected) WITH CHECK (sc_agent() IS NULL OR NOT protected);
DROP POLICY IF EXISTS revision_prune ON item_revisions;
CREATE POLICY revision_prune ON item_revisions FOR DELETE USING (sc_access(circle_id,true));
COMMIT;
