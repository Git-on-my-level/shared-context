import { check } from './model.ts';
import type { Database, Store, Query, User, Token, Circle, Code, ClientInfo } from './model.ts';
export interface SqlConnection {
  connect(): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  end(): Promise<unknown>;
}

// Client is request-local. Interactive transactions keep authorization, locks,
// snapshots, metadata and batch writes on one connection until commit.
export function postgres(open: () => SqlConnection): Database {
  return {
    async transaction(fn, readOnly = false) {
      const client = open();
      await client.connect();
      try {
        await client.query(readOnly ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN');
        await client.query('SET LOCAL search_path = public');
        await client.query('SET LOCAL standard_conforming_strings = on');
        const query: Query = async <T>(sql: string, params?: unknown[], count?: (rowCount: number) => void) => {
          const result = await client.query(sql, params);
          count?.(result.rowCount ?? 0);
          return result.rows as T[];
        };
        const result = await fn(store(query, readOnly));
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
  'id,user_id,label,token_prefix,allowed_circle_ids,workspace_id,scopes,expires_at,revoked_at,last_used_at,last_host,last_client,created_at';
function store(query: Query, readOnly: boolean): Store {
  async function one<T>(sql: string, params: unknown[]): Promise<T | undefined> {
    return (await query<T>(sql, params))[0];
  }

  return {
    query,
    async login(u, admitted) {
      await query('SELECT pg_advisory_xact_lock(hashtext($1))', [u.email]);
      if (!admitted)
        check(await one(`SELECT 1 FROM users WHERE email=$1
          UNION ALL SELECT 1 FROM workspace_members WHERE email=$1 LIMIT 1`, [u.email]),
          403, 'Account not allowed');
      const user = (await one<User & { session_epoch: number }>(
        `INSERT INTO users(email,display_name,avatar_url) VALUES($1,$2,$3)
        ON CONFLICT(email) DO UPDATE SET display_name=excluded.display_name,avatar_url=excluded.avatar_url
        RETURNING id,email,display_name,avatar_url,session_epoch`,
        [u.email, u.display_name, u.avatar_url],
      ))!;
      await query('UPDATE circle_members SET user_id=$1 WHERE email=$2 AND user_id IS NULL', [
        user.id,
        u.email,
      ]);
      await query('UPDATE workspace_members SET user_id=$1 WHERE email=$2 AND user_id IS NULL', [
        user.id,
        u.email,
      ]);
      return user;
    },
    user: (id) => one<User & { session_epoch: number }>('SELECT id,email,display_name,avatar_url,session_epoch FROM users WHERE id=$1', [id]),
    authenticate: (hash, seen) =>
      one<Token>(
        readOnly
          ? `SELECT ${tokenFields} FROM agent_tokens
      WHERE token_hash=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())`
          : `UPDATE agent_tokens SET last_used_at=now(),last_host=COALESCE($2,last_host),last_client=COALESCE($3,last_client)
      WHERE token_hash=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now()) RETURNING ${tokenFields}`,
        readOnly ? [hash] : [hash, seen?.host ?? null, seen?.client ?? null],
      ),
    async register(c) {
      await query('INSERT INTO oauth_clients(id,name,redirect_uris) VALUES($1,$2,$3)', [
        c.id,
        c.name,
        c.redirect_uris,
      ]);
    },
    client: (id) =>
      one<ClientInfo>('SELECT id,name,redirect_uris FROM oauth_clients WHERE id=$1', [id]),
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
        `INSERT INTO agent_tokens(id,user_id,label,token_prefix,allowed_circle_ids,workspace_id,scopes,expires_at,token_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          t.id,
          t.user_id,
          t.label,
          t.token_prefix,
          t.allowed_circle_ids,
          t.workspace_id,
          t.scopes,
          t.expires_at,
          hash,
        ],
      );
    },
    tokens: (user) =>
      query<Token>(
        `SELECT ${tokenFields} FROM agent_tokens WHERE user_id=$1 ORDER BY created_at DESC`,
        [user],
      ),
    async revoke(user, id) {
      const token = await one<Pick<Token, 'allowed_circle_ids'>>(
        `UPDATE agent_tokens SET revoked_at=now() WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL
         RETURNING allowed_circle_ids`,
        [user, id],
      );
      return token?.allowed_circle_ids;
    },
    rename: (user, id, label) =>
      one<Token>(
        `UPDATE agent_tokens SET label=$3 WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL
         RETURNING ${tokenFields}`,
        [user, id, label],
      ),
    regrant: (user, id, g) =>
      one<Token>(
        `UPDATE agent_tokens SET scopes=$3,allowed_circle_ids=$4,workspace_id=$5 WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL
         RETURNING ${tokenFields}`,
        [user, id, g.scopes, g.allowed_circle_ids, g.workspace_id],
      ),
    rekey: (user, id, hash, prefix) =>
      one<Token>(
        `UPDATE agent_tokens SET token_hash=$3,token_prefix=COALESCE($4,token_prefix)
         WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING ${tokenFields}`,
        [user, id, hash, prefix ?? null],
      ),
    async memberships(p, includeArchived = false) {
      return query<Circle>(
        `SELECT c.workspace_id,w.slug workspace_slug,w.name workspace_name,c.id,c.name,c.slug,c.description,c.head_commit_id,c.schema_name,c.role_name,c.shared_executor,c.allow_agent_ddl,c.archived_at,m.role,
        coalesce(h.seq,0) AS head,
        (SELECT count(*)::int FROM circle_members WHERE circle_id=c.id) members_count
        FROM circles c JOIN workspaces w ON w.id=c.workspace_id JOIN circle_members m ON m.circle_id=c.id
        LEFT JOIN commits h ON h.id=c.head_commit_id
        JOIN workspace_members wm ON wm.workspace_id=c.workspace_id AND wm.user_id=m.user_id
        WHERE m.user_id=$1 AND ($2 OR c.archived_at IS NULL) ORDER BY c.slug,w.slug`,
        [p.user.id, includeArchived],
      );
    },
  };
}
