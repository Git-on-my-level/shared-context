import { membershipChanged, tokenChanging, tokenIssued, tokenMetadataChanged } from './head-cache.ts';
import { Problem, circleAliases, workspaceAliases } from './model.ts';
import type { Database, TransactionOptions, Store, Query, User, Token, Circle, Code, ClientInfo, Seen } from './model.ts';
export interface SqlConnection {
  connect(): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  end(): Promise<unknown>;
}

export type SqlTags = { route: 'api' | 'auth' | 'mcp' | 'health'; tool?: string };

function sqlComment(tags?: SqlTags) {
  if (!tags) return '';
  // Only the server's fixed route and tool names enter this comment.
  return tags.tool ? `/*route='${tags.route}',tool='${tags.tool}'*/ ` : `/*route='${tags.route}'*/ `;
}

// Client is request-local. Interactive transactions keep authorization, locks,
// snapshots, metadata and batch writes on one connection until commit.
export function postgres(open: () => SqlConnection, { simpleQuery = false, tags }: { simpleQuery?: boolean; tags?: SqlTags } = {}): Database {
  const database: Database = {
    async transaction<T>(fn: (db: Store) => Promise<T>, options: TransactionOptions = false) {
      const tasks: Array<(database: Database) => Promise<void>> = [];
      let result: T;
      const readOnly = typeof options === 'boolean' ? options : !!options.readOnly;
      const repeatableRead = typeof options === 'object' && !!options.repeatableRead;
      const client = open();
      let began = false;
      try {
        await client.connect();
        const budget = (typeof options === 'object' ? options.deadlineMs : undefined) ?? 15_000;
        const deadline = Date.now() + budget;
        const expired = new Problem(504, 'Transaction deadline exceeded. Reduce the batch size and retry.', {
          code: 'transaction_timeout', retryable: true,
        });
        let closed = false;
        const checkDeadline = () => {
          if (closed || Date.now() >= deadline) throw expired;
        };
        const begin = repeatableRead
          ? (readOnly ? 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ')
          : (readOnly ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN');
        if (simpleQuery) {
          // pg sends parameterless text via the simple protocol. Ignore the array of command results.
          began = true; // A later SET could fail after BEGIN succeeded.
          await client.query(begin + '; SET LOCAL search_path = public; SET LOCAL standard_conforming_strings = on');
        } else {
          await client.query(begin);
          began = true;
          await client.query("SELECT pg_catalog.set_config('search_path','public',true), pg_catalog.set_config('standard_conforming_strings','on',true)");
        }
        const query: Query = async <T>(sql: string, params?: unknown[], count?: (rowCount: number) => void) => {
          checkDeadline();
          const result = await client.query(sqlComment(tags) + sql, params);
          checkDeadline();
          count?.(result.rowCount ?? 0);
          return result.rows as T[];
        };
        checkDeadline();
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(expired), deadline - Date.now());
        });
        // Stop late callbacks issuing SQL after rollback. Never race COMMIT itself:
        // once submitted, its outcome must come from the database.
        try {
          result = await Promise.race([fn(store(query, readOnly, deadline, task => tasks.push(task))), timeout]);
          checkDeadline();
          closed = true;
          await client.query('COMMIT');
        } finally {
          closed = true;
          clearTimeout(timer!);
        }
      } catch (error) {
        if (began) await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        await client.end().catch(() => {});
      }
      // Release the connection before external effects or follow-up transactions.
      // A post-commit failure must never attempt ROLLBACK or replay the callback.
      for (const task of tasks) await task(database);
      return result;
    },
  };
  return database;
}

const tokenFields =
  'id,user_id,label,token_prefix,allowed_circle_ids,write_circle_ids,workspace_id,scopes,expires_at,revoked_at,last_used_at,last_host,last_client,created_at';
const joinedTokenFields = tokenFields.split(',').map(field => 'agent_tokens.' + field).join(',');
const liveToken = 'token_hash=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())';
const seenDue = `(last_used_at IS NULL OR last_used_at < now() - interval '5 minutes'
  OR ($2::text IS NOT NULL AND last_host IS DISTINCT FROM $2)
  OR ($3::text IS NOT NULL AND last_client IS DISTINCT FROM $3))`;

// Recheck the same credential and debounce under the update lock, including after a rotation.
export async function recordTokenSeen(query: Query, hash: string, seen: Seen, refreshingCache = false) {
  const [token] = await query<Token>(
    `UPDATE agent_tokens SET last_used_at=now(),last_host=COALESCE($2,last_host),last_client=COALESCE($3,last_client)
     WHERE ${liveToken} AND ${seenDue} RETURNING ${tokenFields}`,
    [hash, seen.host ?? null, seen.client ?? null],
  );
  // A different client can update these fields via a DB-backed call between
  // initialize requests. Discard the old comparison values after commit.
  if (token && !refreshingCache && (seen.host || seen.client)) tokenMetadataChanged(query, hash);
  return token;
}

function store(query: Query, readOnly: boolean, deadline: number, afterCommit: Store['afterCommit']): Store {
  async function one<T>(sql: string, params: unknown[]): Promise<T | undefined> {
    return (await query<T>(sql, params))[0];
  }

  async function mutateToken(user: string, id: string, sql: string, params: unknown[], replacementHash?: string) {
    const oldHash = await tokenChanging(query, user, id);
    const token = await one<Token>(sql, params);
    if (oldHash && token && !token.revoked_at) tokenIssued(query, replacementHash ?? oldHash, token);
    return token;
  }

  return {
    query, deadline, afterCommit,
    async login(u, keepProfile = false) {
      await query('SELECT pg_advisory_xact_lock(hashtext($1))', [u.email]);
      const user = (await one<User & { session_epoch: number }>(
        `INSERT INTO users(email,display_name,avatar_url) VALUES($1,$2,$3)
        ON CONFLICT(email) DO UPDATE SET
          display_name=CASE WHEN $4 THEN users.display_name ELSE excluded.display_name END,
          avatar_url=CASE WHEN $4 THEN users.avatar_url ELSE excluded.avatar_url END
        RETURNING id,email,display_name,avatar_url,session_epoch`,
        [u.email, u.display_name, u.avatar_url, keepProfile],
      ))!;
      await query('UPDATE circle_members SET user_id=$1 WHERE email=$2 AND user_id IS NULL', [
        user.id,
        u.email,
      ]);
      await query('UPDATE workspace_members SET user_id=$1 WHERE email=$2 AND user_id IS NULL', [
        user.id,
        u.email,
      ]);
      membershipChanged(query, user.id);
      return user;
    },
    user: (id) => one<User & { session_epoch: number }>('SELECT id,email,display_name,avatar_url,session_epoch FROM users WHERE id=$1', [id]),
    async authenticate(hash, seen = {}, lockToken = false) {
      // Lock only the credential, never the joined account. Shared locks defer seen
      // writes to scheduleUsage to avoid lock upgrades during parallel commits.
      const lock = readOnly ? '' : lockToken ? ' FOR UPDATE OF agent_tokens' : ' FOR SHARE OF agent_tokens';
      const row = await one<Token & Omit<User, 'id'> & { seen_due: boolean }>(
        `SELECT ${joinedTokenFields},u.email,u.display_name,u.avatar_url,${seenDue} AS seen_due
         FROM agent_tokens JOIN users u ON u.id=agent_tokens.user_id WHERE ${liveToken}${lock}`,
        [hash, seen.host ?? null, seen.client ?? null],
      );
      if (!row) return;
      const { email, display_name, avatar_url, ...token } = row;
      const user = { id: token.user_id, email, display_name, avatar_url };
      if (!readOnly && lockToken && token.seen_due) {
        const updated = await recordTokenSeen(query, hash, seen);
        if (updated) return { ...updated, user };
      }
      return { ...token, user };
    },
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
        `INSERT INTO oauth_codes(code_hash,client_id,user_id,redirect_uri,resource,challenge,scopes,circle_id,workspace_id,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          hash,
          c.client_id,
          c.user_id,
          c.redirect_uri,
          c.resource,
          c.challenge,
          c.scopes,
          c.circle_id,
          c.workspace_id,
          c.expires_at,
        ],
      );
    },
    consume: (hash) =>
      one<Code>(
        'DELETE FROM oauth_codes WHERE code_hash=$1 AND expires_at>now() RETURNING client_id,user_id,redirect_uri,resource,challenge,scopes,circle_id,workspace_id,expires_at',
        [hash],
      ),
    async addToken(t, hash, refresh) {
      tokenIssued(query, hash, t);
      await query(
        `INSERT INTO agent_tokens(id,user_id,label,token_prefix,allowed_circle_ids,workspace_id,scopes,expires_at,token_hash,
          write_circle_ids,oauth_client_id,refresh_token_hash,refresh_expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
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
          t.write_circle_ids ?? null,
          refresh?.client_id ?? null,
          refresh?.hash ?? null,
          refresh?.expires_at ?? null,
        ],
      );
    },
    tokens: (user) =>
      query<Token>(
        `SELECT ${tokenFields} FROM agent_tokens WHERE user_id=$1 ORDER BY created_at DESC`,
        [user],
      ),
    revoke: (user, id) =>
      mutateToken(user, id,
        `UPDATE agent_tokens SET revoked_at=now(),refresh_token_hash=NULL,refresh_expires_at=NULL
         WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING ${tokenFields}`,
        [user, id]),
    rename: (user, id, label)  =>
      mutateToken(user, id,
        `UPDATE agent_tokens SET label=$3 WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL
         RETURNING ${tokenFields}`,
        [user, id, label],
      ),
    regrant: (user, id, g)  =>
      mutateToken(user, id,
        `UPDATE agent_tokens SET scopes=$3,allowed_circle_ids=$4,workspace_id=$5,write_circle_ids=$6 WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL
         RETURNING ${tokenFields}`,
        [user, id, g.scopes, g.allowed_circle_ids, g.workspace_id, g.write_circle_ids ?? null],
      ),
    rekey: (user, id, hash, prefix) =>
      mutateToken(user, id,
        `UPDATE agent_tokens SET token_hash=$3,token_prefix=COALESCE($4,token_prefix),
          refresh_token_hash=NULL,refresh_expires_at=NULL
         WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING ${tokenFields}`,
        [user, id, hash, prefix ?? null], hash,
      ),
    async memberships(p, includeArchived = false) {
      return query<Circle>(
        `SELECT c.workspace_id,w.slug workspace_slug,${workspaceAliases('w')},w.name workspace_name,w.guidance workspace_guidance,
        c.id,c.name,c.slug,${circleAliases('c')},c.description,c.head_commit_id,c.schema_name,c.role_name,c.shared_executor,c.allow_agent_ddl,c.archived_at,m.role,
        coalesce(h.seq,0) AS head,h.created_at AS head_created_at,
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
