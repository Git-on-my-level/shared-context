import { rateRoutes, type RateGrant, type RateRoute } from './rate-limit.ts';
import type { RateLimit } from './plans.ts';
import type { Circle, Database, Principal, Query, Token } from './model.ts';

export const AUTH_CACHE_TTL_MS = 30 * 60 * 1000;
// Bumps are published after commit. If the Worker dies in between, the cached
// head is stale until the next write, so it also expires.
export const HEAD_CACHE_TTL_MS = 5 * 60 * 1000;
export const USAGE_FLUSH_THRESHOLD = 500;

export type Readable = Pick<Circle, 'id' | 'slug' | 'aliases' | 'workspace_id' | 'workspace_slug' | 'workspace_aliases' | 'archived_at' | 'role'>;
export type AuthData = {
  principal: Principal & { agent: Token };
  // Stateless auth can be primed without fetching memberships. Only poll primes
  // supply circles, and only those entries may answer a cached poll.
  circles: Readable[];
  usage_workspace_id?: string;
  cached_at_ms: number;
};
export type AuthResult = { generation: number } & ({ hit: false } | { hit: true; data: AuthData });
export type Head = { head: number; head_commit_id: string | null };
export type Bump = Head & { tables_touched: string[] };
export type CircleHead = {
  known: boolean;
  head: number | null;
  head_commit_id: string | null;
  generation: number;
  table_heads_valid_from: number | null;
  table_heads: Record<string, number>;
};
export type PendingUsage = {
  day: string;
  workspace_id: string;
  circle_id: string;
  user_id: string;
  token_id: string;
  agent_label: string;
  api_calls: number;
  mcp_calls: number;
};

export type PendingTable = { day: string; circle_id: string; table_name: string; reads: number };
// tables is absent from batches drained by an older Worker version during a rollout.
export type UsageBatch = { batchId: string; rows: PendingUsage[]; tables?: PendingTable[] };

export function unchanged(state: CircleHead, since: number, tables?: string[]) {
  if (!state.known || state.head === null || since > state.head) return false;
  return since === state.head || (!!tables?.length && state.table_heads_valid_from !== null &&
    since >= state.table_heads_valid_from && tables.every(t =>
      !Object.hasOwn(state.table_heads, t) || state.table_heads[t] <= since));
}

export function live(agent: Token) {
  return !agent.revoked_at && (!agent.expires_at || Date.parse(agent.expires_at) > Date.now());
}

export type HeadCacheStub = {
  [K in keyof HeadCacheStorage]: (...args: Parameters<HeadCacheStorage[K]>) => Promise<Awaited<ReturnType<HeadCacheStorage[K]>>>;
};
export interface HeadCacheNamespace {
  getByName(name: string): HeadCacheStub;
}
export const circleCache = (ns: HeadCacheNamespace, id: string) => ns.getByName('circle:' + id);
export const authCache = (ns: HeadCacheNamespace, hash: string) => ns.getByName('auth:' + hash);

export interface CacheSql {
  exec<T>(statement: string, ...params: (string | number | null)[]): { toArray(): T[] };
}

// Each operation runs synchronously in one SQLite transaction, without yielding between reads and writes.
export class HeadCacheStorage {
  // Instance-local, never persisted. Check and register without yielding to a bump.
  #waiters = new Set<(head: number | null) => void>();
  waitForHead(since: number, seconds: number): Promise<void> {
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isFinite(seconds) || seconds <= 0)
      return Promise.resolve();
    const state = this.#head();
    if (!state.known || state.head === null || state.head > since) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.#waiters.delete(wake);
        resolve();
      };
      const wake = (head: number | null) => {
        if (head === null || head > since) finish();
      };
      const timer = setTimeout(finish, Math.min(seconds, 25) * 1000);
      this.#waiters.add(wake);
    });
  }

  #sql: CacheSql;
  #atomic: <T>(fn: () => T) => T;
  constructor(sql: CacheSql, atomic: <T>(fn: () => T) => T, epoch = '0') {
    this.#sql = sql;
    this.#atomic = atomic;
    sql.exec(`CREATE TABLE IF NOT EXISTS circle_head (
      id INTEGER PRIMARY KEY CHECK(id=1), known INTEGER NOT NULL, head INTEGER, head_commit_id TEXT,
      generation INTEGER NOT NULL, table_heads_valid_from INTEGER, updated_at INTEGER NOT NULL)`);
    sql.exec('CREATE TABLE IF NOT EXISTS table_heads (table_name TEXT PRIMARY KEY, last_head INTEGER NOT NULL)');
    sql.exec(`CREATE TABLE IF NOT EXISTS pending_usage (
      day TEXT NOT NULL, workspace_id TEXT NOT NULL, circle_id TEXT NOT NULL, user_id TEXT NOT NULL,
      token_id TEXT NOT NULL, agent_label TEXT NOT NULL, api_calls INTEGER NOT NULL, mcp_calls INTEGER NOT NULL,
      PRIMARY KEY(day, workspace_id, circle_id, user_id, token_id, agent_label))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS pending_tables (
      day TEXT NOT NULL, circle_id TEXT NOT NULL, table_name TEXT NOT NULL, reads INTEGER NOT NULL,
      PRIMARY KEY(day, circle_id, table_name))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS requeued_batches (
      batch_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS auth_cache (
      id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL, payload_json TEXT, expires_at_ms INTEGER)`);
    sql.exec('INSERT OR IGNORE INTO circle_head VALUES(1,0,NULL,NULL,0,NULL,?)', Date.now());
    sql.exec('INSERT OR IGNORE INTO auth_cache VALUES(1,0,NULL,NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS cache_epoch (id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL)');
    atomic(() => {
      const stored = sql.exec<{ epoch: string }>('SELECT epoch FROM cache_epoch').toArray()[0];
      // Pre-epoch objects belong to epoch 0. Advance generations to reject
      // stale in-flight primes. Usage and its deduplication ledger survive.
      if ((stored?.epoch ?? '0') !== epoch) {
        this.#setHead(null, null, true);
        this.invalidateAuth();
      }
      if (stored?.epoch !== epoch) sql.exec('INSERT OR REPLACE INTO cache_epoch VALUES(1,?)', epoch);
    });
  }

  // Create rate state only on first use. Auth objects store routing hints,
  // workspace objects store the bucket. Neither is a source of authorization.
  #ratesReady = false;
  #initRates() {
    if (this.#ratesReady) return;
    this.#sql.exec('CREATE TABLE IF NOT EXISTS rate_state (id INTEGER PRIMARY KEY, updated INTEGER, credit INTEGER, routes TEXT)');
    this.#ratesReady = true;
  }

  #routes(since: number): RateRoute[] {
    this.#initRates();
    const row = this.#sql.exec<{ routes: string }>(
      'SELECT routes FROM rate_state WHERE id=1 AND updated>?', since).toArray()[0];
    return row ? JSON.parse(row.routes) : [];
  }

  // Sessions have no invalidation hook, so their hints stay short-lived.
  getRateRoutes() { return this.#routes(Date.now() - 300_000); }

  // One RPC serves rate admission and cached authentication. Routes share the auth
  // TTL and never expire before the auth entry they were learned with.
  getAuthAndRateRoutes() {
    const auth = this.getAuth();
    return { auth, routes: this.#routes(auth.hit ? 0 : Date.now() - AUTH_CACHE_TTL_MS) };
  }

  setRateRoutes(routes: RateRoute[]) {
    this.#initRates();
    this.#sql.exec('INSERT OR REPLACE INTO rate_state(id,updated,routes) VALUES(1,?,?)', Date.now(), JSON.stringify(routes));
  }

  takeRequest({ rpm, burst }: RateLimit, now = Date.now()) {
    this.#initRates();
    // One token is 60,000 units, so fractional refills use integer arithmetic.
    // No writes on rejection. The next call still measures from the last debit.
    return this.#atomic(() => {
      const row = this.#sql.exec<{ updated: number; credit: number }>(
        'SELECT updated,credit FROM rate_state WHERE id=2').toArray()[0];
      const capacity = burst * 60_000;
      const credit = row ? Math.min(capacity, row.credit + Math.max(0, now - row.updated) * rpm) : capacity;
      if (credit < 60_000) return Math.ceil((60_000 - credit) / (rpm * 1000));
      this.#sql.exec('INSERT OR REPLACE INTO rate_state(id,updated,credit) VALUES(2,?,?)', now, credit - 60_000);
      return 0;
    });
  }

  // An expired head reads as unknown, so the next poll primes it from the
  // database. The number stays, so a late bump still cannot move it backwards.
  #head() {
    return this.#sql.exec<Omit<CircleHead, 'table_heads'>>(
      `SELECT known AND updated_at>? AS known,head,head_commit_id,generation,table_heads_valid_from
        FROM circle_head`, Date.now() - HEAD_CACHE_TTL_MS).toArray()[0];
  }

  getCircleHead(): CircleHead {
    const state = this.#head();
    const rows = this.#sql.exec<{ table_name: string; last_head: number }>('SELECT * FROM table_heads').toArray();
    return { ...state, known: !!state.known, table_heads: Object.fromEntries(rows.map(t => [t.table_name, t.last_head])) };
  }

  #setHead(value: Head | null, from: number | null, reset: boolean) {
    this.#sql.exec(`UPDATE circle_head SET known=?,head=?,head_commit_id=?,generation=generation+1,
      table_heads_valid_from=?,updated_at=? WHERE id=1`,
      value ? 1 : 0, value?.head ?? null, value?.head_commit_id ?? null, from, Date.now());
    if (reset) this.#sql.exec('DELETE FROM table_heads');
  }

  primeCircleHead(input: Head & { expectedGeneration: number }) {
    return this.#atomic(() => {
      const { known, generation } = this.#head();
      if (known || generation !== input.expectedGeneration) return { primed: false, generation };
      this.#setHead(input, input.head, true);
      return { primed: true, generation: generation + 1 };
    });
  }

  bumpCircleHead(input: Bump) {
    this.#atomic(() => {
      const old = this.#head();
      if (old.head !== null && input.head <= old.head) return this.#setHead(null, null, true);
      const next = old.known && old.head !== null && input.head === old.head + 1;
      this.#setHead(input, next ? old.table_heads_valid_from : input.head, !next);
      for (const table of input.tables_touched)
        this.#sql.exec('INSERT OR REPLACE INTO table_heads VALUES(?,?)', table, input.head);
    });
    if (this.#waiters.size) {
      const { head } = this.#head();
      for (const wake of this.#waiters) wake(head);
    }
  }

  invalidateCircleHead() {
    this.#atomic(() => this.#setHead(null, null, true));
    for (const wake of this.#waiters) wake(null);
  }

  getAuth(): AuthResult {
    const { generation, payload_json, expires_at_ms } = this.#sql.exec<{
      generation: number; payload_json: string | null; expires_at_ms: number;
    }>('SELECT * FROM auth_cache').toArray()[0];
    if (payload_json && Date.now() < expires_at_ms) {
      const data: AuthData = JSON.parse(payload_json);
      if (live(data.principal.agent)) return { hit: true, generation, data };
    }
    return { hit: false, generation };
  }

  primeAuth(input: { data: AuthData; ttlMs?: number; expectedGeneration: number }) {
    const rows = this.#sql.exec<{ generation: number }>(`UPDATE auth_cache SET payload_json=?,expires_at_ms=?,
      generation=generation+1 WHERE generation=? RETURNING generation`,
      JSON.stringify(input.data), Date.now() + (input.ttlMs ?? AUTH_CACHE_TTL_MS), input.expectedGeneration).toArray();
    return { primed: !!rows.length, generation: rows[0]?.generation ?? this.getAuth().generation };
  }

  invalidateAuth() {
    this.#sql.exec('UPDATE auth_cache SET generation=generation+1,payload_json=NULL,expires_at_ms=NULL');
    this.#initRates();
    this.#sql.exec('DELETE FROM rate_state WHERE id=1');
  }

  #add(row: PendingUsage) {
    this.#sql.exec(`INSERT INTO pending_usage VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET
      api_calls=api_calls+excluded.api_calls,mcp_calls=mcp_calls+excluded.mcp_calls`,
      row.day, row.workspace_id, row.circle_id, row.user_id, row.token_id, row.agent_label, row.api_calls, row.mcp_calls);
  }

  #addTable(row: PendingTable) {
    this.#sql.exec(`INSERT INTO pending_tables VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET reads=reads+excluded.reads`,
      row.day, row.circle_id, row.table_name, row.reads);
  }

  recordCachedUsage(row: PendingUsage | undefined, tables: PendingTable[] = []) {
    return this.#atomic(() => {
      if (row) this.#add(row);
      for (const table of tables) this.#addTable(table);
      return this.#sql.exec<{ totalPending: number }>(
        'SELECT coalesce(sum(api_calls+mcp_calls),0) AS totalPending FROM pending_usage').toArray()[0];
    });
  }

  drainPendingUsage(): UsageBatch {
    const batchId = crypto.randomUUID();
    return this.#atomic(() => ({
      batchId,
      rows: this.#sql.exec<PendingUsage>('DELETE FROM pending_usage RETURNING *').toArray(),
      tables: this.#sql.exec<PendingTable>('DELETE FROM pending_tables RETURNING *').toArray(),
    }));
  }

  requeuePendingUsage({ batchId, rows, tables = [] }: UsageBatch) {
    this.#atomic(() => {
      const now = Date.now();
      this.#sql.exec('DELETE FROM requeued_batches WHERE created_at < ?', now - 86400000);
      const inserted = this.#sql.exec(
        'INSERT OR IGNORE INTO requeued_batches VALUES(?,?) RETURNING batch_id', batchId, now);
      if (!inserted.toArray().length) return;
      for (const row of rows) this.#add(row);
      for (const table of tables) this.#addTable(table);
    });
  }
}

type Mutations = {
  issued?: { hash: string; grant: RateGrant; routes?: RateRoute[] }[];
  bumps: { id: string; bump: Bump }[];
  invalidated: Set<string>;
  hashes: Set<string>;
  users: Set<string>;
  workspaces: Set<string>;
};
const pending = new WeakMap<Query, Mutations>();

export function tokenIssued(q: Query, hash: string, grant: RateGrant) {
  pending.get(q)?.issued?.push({ hash, grant });
}

export function recordHead(q: Query, id: string, bump: Bump) {
  pending.get(q)?.bumps.push({ id, bump });
}

export function tokenMetadataChanged(q: Query, hash: string) {
  pending.get(q)?.hashes.add(hash);
}

export function membershipChanged(q: Query, userId?: string | null) {
  if (userId) pending.get(q)?.users.add(userId);
}

export function circleChanged(q: Query, workspaceId: string, invalidateId?: string) {
  const changes = pending.get(q);
  changes?.workspaces.add(workspaceId);
  if (invalidateId) changes?.invalidated.add(invalidateId);
}

// Capture the old hash under the same row lock as a rotation, edit or revocation.
export async function tokenChanging(q: Query, userId: string, id: string) {
  const changes = pending.get(q);
  if (!changes) return;
  const [row] = await q<{ token_hash: string }>(
    'SELECT token_hash FROM agent_tokens WHERE user_id=$1 AND id=$2 FOR UPDATE', [userId, id]);
  if (row) changes.hashes.add(row.token_hash);
  return row?.token_hash;
}

async function retry(fn: () => Promise<void>) {
  try { await fn(); }
  catch { await fn(); }
}

async function invalidateAuth(ns: HeadCacheNamespace, hash: string) {
  for (const delay of [0, 25, 75]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    try {
      await authCache(ns, hash).invalidateAuth();
      return;
    } catch {
      // Retry transient RPC failures before alerting.
    }
  }
  console.error('Auth cache invalidation failed');
}

async function publish(ns: HeadCacheNamespace, changes: Mutations) {
  const { hashes, bumps, invalidated } = changes;
  const tasks = [...hashes].map(hash => invalidateAuth(ns, hash));
  for (const id of invalidated) tasks.push(retry(() => circleCache(ns, id).invalidateCircleHead()));
  const invalidations = Promise.allSettled(tasks);
  // Preserve commit order within a transaction, including multi-statement seeds.
  for (const { id, bump } of bumps) {
    if (invalidated.has(id)) continue;
    try {
      if (!Number.isSafeInteger(bump.head) || !Array.isArray(bump.tables_touched)) throw Error();
      await retry(() => circleCache(ns, id).bumpCircleHead(bump));
    } catch {
      console.warn('Head cache bump failed, invalidating');
      await retry(() => circleCache(ns, id).invalidateCircleHead()).catch(() => console.warn('Head invalidation failed'));
    }
  }
  for (const result of await invalidations)
    if (result.status === 'rejected') console.warn('Cache invalidation failed');
}

export function cacheTransactions(db: Database, ns?: HeadCacheNamespace, rateEnabled = false): Database {
  if (!ns) return db;
  return {
    async transaction(fn, readOnly) {
      const changes: Mutations = {
        bumps: [], invalidated: new Set(), hashes: new Set(), users: new Set(), workspaces: new Set(),
      };
      if (rateEnabled) changes.issued = [];
      const result = await db.transaction(async store => {
        const q = store.query;
        // Publish committed heads even if subsequent object cleanup fails.
        store.afterCommit(async () => {
          await publish(ns, changes);
          // New credentials join the same workspace bucket from their first call.
          if (changes.issued) {
            for (const { hash, routes } of changes.issued) {
              if (!routes?.length) continue;
              try { await authCache(ns, hash).setRateRoutes(routes); }
              catch { console.warn('Rate limit routing unavailable'); }
            }
          }
        });
        pending.set(q, changes);
        try {
          const value = await fn(store);
          // Include revoked rows because offboarding can revoke them in this transaction.
          for (const user of changes.users) {
            const rows = await q<{ token_hash: string }>('SELECT token_hash FROM agent_tokens WHERE user_id=$1', [user]);
            for (const row of rows) changes.hashes.add(row.token_hash);
          }
          for (const workspace of changes.workspaces) {
            const rows = await q<{ token_hash: string }>(
              'SELECT token_hash FROM agent_tokens WHERE workspace_id=$1 AND revoked_at IS NULL', [workspace]);
            for (const row of rows) changes.hashes.add(row.token_hash);
          }
          for (const id of changes.invalidated) {
            const rows = await q<{ token_hash: string }>(
              'SELECT token_hash FROM agent_tokens WHERE allowed_circle_ids && $1::uuid[] AND revoked_at IS NULL', [[id]]);
            for (const row of rows) changes.hashes.add(row.token_hash);
          }
          if (changes.issued) {
            for (const entry of changes.issued) entry.routes = await rateRoutes(q, entry.grant);
          }
          return value;
        } finally {
          pending.delete(q);
        }
      }, readOnly);
      return result;
    },
  };
}
