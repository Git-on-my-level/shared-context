import {
  check,
  type Database,
  type Store,
  type Item,
  type Token,
  type User,
  type Circle,
  type FileRow,
  type Kind,
  type Hit,
  type Revision,
  type Audit,
  type Code,
  type ClientInfo,
} from './model.ts';

export interface SqlConnection {
  connect(): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<unknown>;
}

// Client is request-local. Interactive transactions keep authorization, locks,
// snapshots, metadata and batch writes on one connection until commit.
export function postgres(open: () => SqlConnection): Database {
  return {
    async transaction(fn) {
      const client = open();
      await client.connect();
      try {
        await client.query('BEGIN');
        const query: Query = async <T>(sql: string, params?: unknown[]) =>
          (await client.query(sql, params)).rows as T[];
        const result = await fn(store(query));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        await client.end();
      }
    },
  };
}

const tokenFields =
  'id,user_id,label,token_prefix,allowed_circle_ids,scopes,expires_at,revoked_at,last_used_at,created_at';
const itemFields =
  'id,circle_id,kind,title,body_md,data,tags,pinned,protected,version,source_actor,source_human_id,source_agent_id,external_id,source_url,copied_from,created_at,updated_at,archived_at';
const fileFields = 'id,circle_id,item_id,s3_key,filename,mime_type,size_bytes::int,status,uploaded_by';
type Query = <T>(sql: string, params?: unknown[]) => Promise<T[]>;
function store(query: Query): Store {
  async function one<T>(sql: string, params: unknown[]): Promise<T | undefined> {
    return (await query<T>(sql, params))[0];
  }
  // In addition to RLS, restrict every access by the live membership and token.
  const read = 'sc_access(circle_id,false)';
  const write = 'sc_access(circle_id,true)';
  async function insert(sql: string, params: unknown[]) {
    check(await one(sql + ' RETURNING 1', params), 403, 'Write denied');
  }
  return {
    async login(u) {
      return (await one<User>(
        `INSERT INTO users(email,display_name,avatar_url) VALUES($1,$2,$3)
        ON CONFLICT(email) DO UPDATE SET display_name=excluded.display_name,avatar_url=excluded.avatar_url
        RETURNING id,email,display_name,avatar_url`,
        [u.email, u.display_name, u.avatar_url],
      ))!;
    },
    user: (id) => one<User>('SELECT id,email,display_name,avatar_url FROM users WHERE id=$1', [id]),
    authenticate: (hash) =>
      one<Token>(
        `UPDATE agent_tokens SET last_used_at=now()
      WHERE token_hash=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now()) RETURNING ${tokenFields}`,
        [hash],
      ),
    async register(c) {
      await query('INSERT INTO oauth_clients(id,name,redirect_uris) VALUES($1,$2,$3)', [
        c.id,
        c.name,
        c.redirect_uris,
      ]);
    },
    client: (id) => one<ClientInfo>('SELECT id,name,redirect_uris FROM oauth_clients WHERE id=$1', [id]),
    async grant(hash, c) {
      await query(
        `INSERT INTO oauth_codes(code_hash,client_id,user_id,redirect_uri,resource,challenge,scopes,circle_id,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          hash,
          c.client_id,
          c.user_id,
          c.redirect_uri,
          c.resource,
          c.challenge,
          c.scopes,
          c.circle_id,
          c.expires_at,
        ],
      );
    },
    consume: (hash) =>
      one<Code>(
        'DELETE FROM oauth_codes WHERE code_hash=$1 AND expires_at>now() RETURNING client_id,user_id,redirect_uri,resource,challenge,scopes,circle_id,expires_at',
        [hash],
      ),
    async addToken(t, hash) {
      await query(
        `INSERT INTO agent_tokens(id,user_id,label,token_prefix,allowed_circle_ids,scopes,expires_at,token_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [t.id, t.user_id, t.label, t.token_prefix, t.allowed_circle_ids, t.scopes, t.expires_at, hash],
      );
    },
    tokens: (user) =>
      query<Token>(`SELECT ${tokenFields} FROM agent_tokens WHERE user_id=$1 ORDER BY created_at DESC`, [
        user,
      ]),
    async revoke(user, id) {
      await query(
        'UPDATE agent_tokens SET revoked_at=now() WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL',
        [user, id],
      );
    },
    async memberships(p) {
      await query("SELECT set_config('sc.user_id',$1,true),set_config('sc.agent_id',$2,true)", [
        p.user.id,
        p.agent?.id ?? '',
      ]);
      return query<Circle>(
        `SELECT c.id,c.name,c.slug,c.kind,m.role FROM circles c
        JOIN circle_members m ON m.circle_id=c.id WHERE m.user_id=$1 AND sc_granted(c.id,'read')
        ORDER BY c.slug`,
        [p.user.id],
      );
    },
    async createCircle(user, c) {
      await query(
        `INSERT INTO circles(id,name,slug,kind,created_by)
        SELECT $1,$2,$3,$4,$5::uuid WHERE sc_user()=$5 AND sc_agent() IS NULL`,
        [c.id, c.name, c.slug, c.kind, user],
      );
      await insert(
        `INSERT INTO circle_members(circle_id,user_id,role)
        SELECT id,created_by,'owner' FROM circles WHERE id=$1 AND created_by=$2 AND created_by=sc_user() AND sc_agent() IS NULL`,
        [c.id, user],
      );
    },
    kinds: (circle) =>
      query<Kind>(
        `WITH live AS (
        SELECT kind,count(*)::int AS count FROM items WHERE circle_id=$1 AND ${read} AND archived_at IS NULL GROUP BY kind
      ), registry AS (SELECT kind,description,suggested_keys,example FROM kind_schemas WHERE circle_id=$1 AND ${read})
      SELECT kind,description,coalesce(suggested_keys,'[]'::jsonb) AS suggested_keys,example,coalesce(count,0) AS count
      FROM live FULL JOIN registry USING(kind) ORDER BY kind`,
        [circle],
      ),
    search(circle, s) {
      const params: unknown[] = [circle, s.query || ''];
      const bind = (v: unknown) => '$' + params.push(v);
      const filters = ['circle_id=$1', read];
      if (!s.include_archived) filters.push('archived_at IS NULL');
      if (s.pinned !== undefined) filters.push('pinned=' + bind(s.pinned));
      if (s.since) filters.push('updated_at>=' + bind(s.since));
      if (s.kind) filters.push('kind=' + bind(s.kind));
      if (s.tags?.length) filters.push('tags @> ' + bind(s.tags) + '::text[]');
      if (s.json_filters) filters.push('data @> ' + bind(JSON.stringify(s.json_filters)) + '::jsonb');
      const exact =
        "(lower(title)=lower($2) OR lower(coalesce(external_id,''))=lower($2) OR $2=ANY(tags))";
      if (s.query)
        filters.push(
          `(tsv @@ q OR ${exact} OR strpos(lower(body_md),lower($2))>0 OR strpos(lower(title),lower($2))>0)`,
        );
      return query<Hit>(
        `SELECT id,circle_id,kind,title,version,pinned,protected,source_actor,updated_at,archived_at,
        substring(body_md FROM greatest(1,strpos(lower(body_md),lower($2))-80) FOR 300) AS snippet
        FROM items CROSS JOIN websearch_to_tsquery('simple',$2) AS q
        WHERE ${filters.join(' AND ')}
        ORDER BY ${s.query ? exact + ' DESC NULLS LAST,ts_rank(tsv,q) DESC,' : ''} updated_at DESC,id
        LIMIT ${bind(s.limit + 1)} OFFSET ${bind(Number(s.cursor ?? 0))}`,
        params,
      );
    },
    async items(circles, ids, lock) {
      const where = 'circle_id=ANY($1::uuid[]) AND id=ANY($2::uuid[])';
      const fetch = (forUpdate: boolean) =>
        query<Item>(
          `SELECT ${itemFields} FROM items WHERE ${where}
        AND ${forUpdate ? write + ' FOR UPDATE' : read}`,
          [circles, ids],
        );
      const rows = await fetch(!!lock);
      // FOR UPDATE also applies update policies. Distinguish readable but
      // protected/reader-only rows from unknown IDs without dropping the lock.
      if (lock && !rows.length) {
        const visible = await fetch(false);
        check(
          !visible.length,
          403,
          visible[0]?.protected ? 'Protected item requires a human' : 'Write access required',
        );
      }
      return rows;
    },
    async insert(i, key) {
      const result = await one(
        `INSERT INTO items(${itemFields},idempotency_key)
        SELECT $1,$2::uuid,$3,$4,$5,$6::jsonb,$7::text[],$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20
        WHERE sc_access($2,true) AND (sc_agent() IS NULL OR NOT $9::boolean)
        ON CONFLICT(circle_id,idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id`,
        [
          i.id,
          i.circle_id,
          i.kind,
          i.title,
          i.body_md,
          JSON.stringify(i.data),
          i.tags,
          i.pinned,
          i.protected,
          i.version,
          i.source_actor,
          i.source_human_id,
          i.source_agent_id,
          i.external_id,
          i.source_url,
          i.copied_from,
          i.created_at,
          i.updated_at,
          i.archived_at,
          key ?? null,
        ],
      );
      if (result) return;
      const existing = await one<Item>(
        `SELECT ${itemFields} FROM items WHERE circle_id=$1 AND idempotency_key=$2 AND ${write}`,
        [i.circle_id, key],
      );
      check(existing, 403, 'Write denied');
      return existing;
    },
    async update(old, i, actor) {
      const identity = [i.circle_id, i.id, old.version];
      const where = `circle_id=$1 AND id=$2 AND version=$3 AND ${write} AND (sc_agent() IS NULL OR NOT protected)`;
      const snapshot =
        'version,title,body_md,data,tags,kind,pinned,protected,archived_at,source_url,external_id';
      await query(
        `INSERT INTO item_revisions(circle_id,item_id,${snapshot},edited_by)
        SELECT circle_id,id,${snapshot},$4 FROM items WHERE ${where}`,
        [...identity, actor],
      );
      const changed = await one(
        `UPDATE items SET title=$4,body_md=$5,data=$6,tags=$7,kind=$8,pinned=$9,protected=$10,
        archived_at=$11,source_url=$12,external_id=$13,version=version+1,updated_at=$14
        WHERE ${where} RETURNING version`,
        [
          ...identity,
          i.title,
          i.body_md,
          JSON.stringify(i.data),
          i.tags,
          i.kind,
          i.pinned,
          i.protected,
          i.archived_at,
          i.source_url,
          i.external_id,
          i.updated_at,
        ],
      );
      check(changed, 409, 'Version conflict or permission changed');
      await query(
        `DELETE FROM item_revisions WHERE circle_id=$1 AND item_id=$2 AND version <= $3::int-10 AND ${write}`,
        identity,
      );
    },
    revisions: (circle, id) =>
      query<Revision>(
        `SELECT * FROM item_revisions WHERE circle_id=$1 AND item_id=$2 AND ${read} ORDER BY version DESC LIMIT 10`,
        [circle, id],
      ),
    async suggest(i) {
      await query(
        `INSERT INTO kind_schemas(circle_id,kind,suggested_keys)
        SELECT $1::uuid,$2,$3::jsonb WHERE sc_access($1,true)
        ON CONFLICT(circle_id,kind) DO UPDATE SET updated_at=now(),suggested_keys=(
          SELECT coalesce(jsonb_agg(k ORDER BY k),'[]'::jsonb) FROM (
            SELECT DISTINCT k FROM jsonb_array_elements_text(kind_schemas.suggested_keys || excluded.suggested_keys) AS k ORDER BY k LIMIT 100
          ) combined) WHERE sc_access(kind_schemas.circle_id,true)`,
        [i.circle_id, i.kind, JSON.stringify(Object.keys(i.data).slice(0, 100))],
      );
    },
    async addFile(f) {
      await insert(
        `INSERT INTO files(id,circle_id,s3_key,filename,mime_type,size_bytes,uploaded_by)
        SELECT $1,$2::uuid,$3,$4,$5,$6,$7 WHERE sc_access($2,true)`,
        [f.id, f.circle_id, f.s3_key, f.filename, f.mime_type, f.size_bytes, f.uploaded_by],
      );
    },
    file: (circles, id) =>
      one<FileRow>(
        `SELECT ${fileFields} FROM files WHERE circle_id=ANY($1::uuid[]) AND id=$2 AND ${read} AND status<>'deleted'`,
        [circles, id],
      ),
    attached: (circles, ids) =>
      query<FileRow>(
        `SELECT ${fileFields} FROM files WHERE circle_id=ANY($1::uuid[]) AND item_id=ANY($2::uuid[]) AND ${read} AND status='ready'`,
        [circles, ids],
      ),
    async finalize(f) {
      check(
        await one(
          `UPDATE files SET status='ready',item_id=$3,finalized_at=now()
        WHERE circle_id=$1 AND id=$2 AND uploaded_by=$4 AND status='pending' AND ${write} RETURNING id`,
          [f.circle_id, f.id, f.item_id, f.uploaded_by],
        ),
        409,
        'Cannot finalize',
      );
    },
    async audit(e) {
      await insert(
        `INSERT INTO audit_log(actor_type,actor_id,circle_id,action,target_id,meta)
        SELECT $1,$2,$3::uuid,$4,$5,$6::jsonb WHERE sc_access($3,true)`,
        [e.actor_type, e.actor_id, e.circle_id, e.action, e.target_id, JSON.stringify(e.meta)],
      );
    },
    activity: (circle) =>
      query<Audit>(`SELECT * FROM audit_log WHERE circle_id=$1 AND ${read} ORDER BY id DESC LIMIT 100`, [
        circle,
      ]),
  };
}
