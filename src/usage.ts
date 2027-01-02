import { circleCache, USAGE_FLUSH_THRESHOLD, type PendingTable, type PendingUsage, type UsageBatch, type HeadCacheStub } from './head-cache.ts';
import { getPlan, historyRetentionDays, PAID_PLANS } from './plans.ts';
import type { Ctx } from './auth.ts';
import { hasLiveSubscription } from './billing.ts';
import { Problem, savepoint, type Principal, type Seen, type Store, type Token, type User, type Workspace } from './model.ts';
import { recordTokenSeen } from './postgres.ts';
import { primaryMembership } from './workspaces.ts';

export type Activity = {
  workspace_id?: string;
  circle_id?: string;
  circleIds?: Set<string>;
  tokenCircles?: string[];
  seen?: Seen & { hash: string };
  commits?: number;
  bytes_uploaded?: number;
  // Reads vs. writes per circle table for the radar, keyed by circle_id + '\0' + table.
  tables?: Map<string, { circle_id: string; table_name: string; reads: number; writes: number }>;
};

// Bound the telemetry a single call can produce. Names are Postgres identifiers (<= 63 chars).
const MAX_TABLES_PER_CALL = 32;
export function touchTables(event: Activity, circle_id: string, names: Iterable<unknown>, kind: 'reads' | 'writes') {
  event.tables ??= new Map();
  for (const name of names) {
    if (typeof name !== 'string' || !name || name.length > 63) continue;
    const key = circle_id + '\0' + name;
    const row = event.tables.get(key);
    if (row) row[kind] = 1;
    else if (event.tables.size < MAX_TABLES_PER_CALL)
      event.tables.set(key, { circle_id, table_name: name, reads: 0, writes: 0, [kind]: 1 });
  }
}

type TableActivity = { circle_id: string; table_name: string; reads: number; writes: number };
async function recordTables(db: Store, tables: TableActivity[], day: string) {
  const params: unknown[] = [day];
  const values = tables.map(t => {
    const i = params.length;
    params.push(t.circle_id, t.table_name, t.reads, t.writes);
    return `($1,$${i + 1},$${i + 2},$${i + 3},$${i + 4})`;
  });
  await db.query(
    `INSERT INTO table_activity_daily(day,circle_id,table_name,reads,writes) VALUES ${values.join(',')}
     ON CONFLICT(circle_id,day,table_name) DO UPDATE SET
       reads=table_activity_daily.reads+excluded.reads,
       writes=table_activity_daily.writes+excluded.writes`,
    params,
  );
}

function usageRow(p: Principal | undefined, event: Activity, day: string): PendingUsage | undefined {
  const agent = p?.agent;
  if (!agent?.allowed_circle_ids.length) event.workspace_id ??= agent?.workspace_id ?? undefined;
  if (!event.workspace_id) return;
  return {
    day, workspace_id: event.workspace_id, circle_id: event.circle_id ?? '', user_id: p?.user.id ?? '',
    token_id: agent?.id ?? '', agent_label: agent?.label ?? '', api_calls: agent ? 0 : 1, mcp_calls: agent ? 1 : 0,
  };
}

async function record(db: Store, p: Principal | undefined, event: Activity, day: string) {
  let row = usageRow(p, event, day);
  if (!row && p) {
    const { agent } = p;
    const ids = agent?.allowed_circle_ids ?? event.tokenCircles;
    if (ids) {
      const [first] = await db.query<{ workspace_id: string; id: string }>(
        `SELECT c.workspace_id,c.id FROM circles c JOIN circle_members m ON m.circle_id=c.id
         JOIN workspace_members wm ON wm.workspace_id=c.workspace_id AND wm.user_id=m.user_id
         WHERE m.user_id=$1 AND c.id=ANY($2::uuid[]) ORDER BY c.slug LIMIT 1`,
        [p.user.id, ids]);
      if (first) {
        event.workspace_id = first.workspace_id;
        if (ids.length === 1) event.circle_id = first.id;
      }
    }
    if (!agent && !event.workspace_id)
      event.workspace_id = (await primaryMembership(db, p.user))?.id;
  }
  row ??= usageRow(p, event, day);
  if (row) await addUsage(db, row, event.commits, event.bytes_uploaded);
}

async function addUsage(db: Store, input: PendingUsage | PendingUsage[], commits = 0, bytes = 0) {
  // Fixed parameter count even when a report drains thousands of distinct keys.
  const batch = Array.isArray(input);
  const source = batch
    ? `SELECT u.*,0,0 FROM unnest($1::date[],$2::uuid[],$3::text[],$4::text[],
         $5::text[],$6::text[],$7::bigint[],$8::bigint[]) AS u`
    : 'VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)';
  const params = batch
    ? [input.map(r => r.day), input.map(r => r.workspace_id), input.map(r => r.circle_id), input.map(r => r.user_id),
      input.map(r => r.token_id), input.map(r => r.agent_label), input.map(r => r.api_calls), input.map(r => r.mcp_calls)]
    : [input.day, input.workspace_id, input.circle_id, input.user_id, input.token_id, input.agent_label,
      input.api_calls, input.mcp_calls, commits, bytes];
  await db.query(
    `INSERT INTO usage_daily(day,workspace_id,circle_id,user_id,token_id,agent_label,
       api_calls,mcp_calls,commits,bytes_uploaded)
     ${source}
     ON CONFLICT(day,workspace_id,circle_id,user_id,token_id) DO UPDATE SET
       agent_label=excluded.agent_label,
       api_calls=usage_daily.api_calls+excluded.api_calls,
       mcp_calls=usage_daily.mcp_calls+excluded.mcp_calls,
       commits=usage_daily.commits+excluded.commits,
       bytes_uploaded=usage_daily.bytes_uploaded+excluded.bytes_uploaded`,
    params,
  );
}

// Workspace-scoped and multi-circle calls have no single circle in usage_daily.
export function usageStubs(c: Ctx, ids: Iterable<string>, workspace?: string) {
  const ns = c.env.HEAD_CACHE;
  if (!ns) return [];
  const stubs = Array.from(new Set(ids), id => circleCache(ns, id));
  if (workspace) stubs.push(ns.getByName('workspace:' + workspace));
  return stubs;
}

export async function withUsageDrain<T>(
  c: Ctx, stubs: HeadCacheStub[], run: (db: Store) => Promise<T>,
) {
  const drained = new Map<HeadCacheStub, UsageBatch>();
  try {
    const rows = new Map<string, PendingUsage>();
    const days = new Map<string, Map<string, TableActivity>>();
    for (const stub of stubs) {
      const batch = await stub.drainPendingUsage().catch(() => {
        console.warn('Cached usage drain failed');
      });
      if (!batch?.rows.length && !batch?.tables?.length) continue;
      drained.set(stub, batch);
      for (const { day, circle_id, table_name, reads } of batch.tables ?? []) {
        const tables = days.get(day) ?? new Map<string, TableActivity>();
        days.set(day, tables);
        const key = circle_id + '\0' + table_name;
        tables.set(key, { circle_id, table_name, reads: (tables.get(key)?.reads ?? 0) + reads, writes: 0 });
      }
      // SQLite keys include the label. Postgres may update each key only once per INSERT.
      for (const row of batch.rows) {
        const key = [row.day, row.workspace_id, row.circle_id, row.user_id, row.token_id].join(':');
        const prev = rows.get(key);
        rows.set(key, prev ? { ...row, api_calls: prev.api_calls + row.api_calls,
          mcp_calls: prev.mcp_calls + row.mcp_calls } : row);
      }
    }
    return await c.var.db.transaction(async db => {
      if (rows.size) await addUsage(db, [...rows.values()]);
      // Table activity is best effort, so a failure must not requeue the usage forever.
      for (const [day, tables] of days)
        await savepoint(db.query, 'record_tables', () => recordTables(db, [...tables.values()], day))
          .catch(() => console.warn('Table activity recording failed'));
      return run(db);
    });
  } catch (error) {
    await Promise.all([...drained].map(async ([stub, batch]) => {
      try { await stub.requeuePendingUsage(batch); }
      catch { await stub.requeuePendingUsage(batch); }
    }));
    throw error;
  }
}

async function bufferUsage(c: Ctx, row: PendingUsage, tables?: PendingTable[]) {
  const ns = c.env.HEAD_CACHE!;
  const stub = row.circle_id ? circleCache(ns, row.circle_id) : ns.getByName('workspace:' + row.workspace_id);
  const { totalPending } = await stub.recordCachedUsage(row, tables?.filter(t => t.circle_id === row.circle_id));
  // Reads of other circles wait in those circles' caches, so each circle's own report finds them.
  const others = new Set(tables?.map(t => t.circle_id).filter(id => id !== row.circle_id));
  await Promise.all(Array.from(others, id =>
    circleCache(ns, id).recordCachedUsage(undefined, tables!.filter(t => t.circle_id === id))
      .catch(() => console.warn('Table activity buffering failed'))));
  if (totalPending >= USAGE_FLUSH_THRESHOLD) {
    const task = withUsageDrain(c, [stub], async () => {})
      .catch(() => console.warn('Cached usage flush failed'));
    try { c.executionCtx.waitUntil(task); }
    catch { await task; }
  }
}

export async function cachedUsage(c: Ctx, p: Principal, circle: { id: string; workspace_id: string }) {
  const agent = p.agent!;
  const day = new Date().toISOString().slice(0, 10);
  try {
    await bufferUsage(c, {
      day, workspace_id: circle.workspace_id, circle_id: circle.id, user_id: p.user.id,
      token_id: agent.id, agent_label: agent.label, api_calls: 0, mcp_calls: 1,
    });
  } catch {
    console.warn('Cached usage recording failed');
  }
}

// Called only after the business transaction commits, including read-only MCP queries.
export function scheduleUsage(c: Ctx, p?: Principal, prime?: (c: Ctx, principal: Principal & { agent: Token }) => Promise<void>) {
  const day = new Date().toISOString().slice(0, 10);
  const event = c.var.usage;
  const { seen, tables } = event;
  const ids = event.circleIds ?? new Set<string>();
  if (event.circle_id) ids.add(event.circle_id);
  // Commits, uploads, due token updates and workspaces that need a lookup write directly.
  const buffered = c.env.HEAD_CACHE && !seen && !event.commits && !event.bytes_uploaded
    ? usageRow(p, event, day) : undefined;
  const write = () => withUsageDrain(c, usageStubs(c, ids), async db => {
      // No savepoint needed when usage is the only operation.
      if (!tables?.size && !seen) return record(db, p, event, day);
      await savepoint(db.query, 'record_usage', () => record(db, p, event, day))
        .catch(() => console.warn('Usage recording failed'));
      if (tables?.size)
        await savepoint(db.query, 'record_tables', () => recordTables(db, [...tables.values()], day))
          .catch(() => console.warn('Table activity recording failed'));
      if (seen)
        return savepoint(db.query, 'record_seen', () => recordTokenSeen(db.query, seen.hash, seen, !!prime))
          .catch(() => console.warn('Token activity recording failed'));
    });
  const task = Promise.resolve()
    .then(() => buffered
      ? bufferUsage(c, buffered, Array.from(tables?.values() ?? [],
        ({ circle_id, table_name, reads }) => ({ day, circle_id, table_name, reads }))).then(() => undefined, write)
      : write())
    .then(updated => {
      // Only prime after commit, using the persisted host/client. A failed
      // update must fall through to the database on the next initialize.
      const agent = seen ? updated : p?.agent;
      if (prime && agent && p) return prime(c, { user: p.user, agent });
    })
    .catch(() => console.warn('Usage recording failed'));
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // Direct Hono callers have no Worker lifetime to drain deferred token updates.
    if (seen) return task;
  }
}

export function relationSizes(db: Store, workspace: string) {
  // PostgreSQL aborts the transaction on a missing/unsupported catalog function.
  return savepoint(db.query, 'storage_probe', async () => {
    const rows = await db.query<{ id: string; bytes: number }>(
      `SELECT c.id,sum(pg_total_relation_size(t.oid))::float8 AS bytes
       FROM circles c JOIN pg_namespace n ON n.nspname=c.schema_name
       JOIN pg_class t ON t.relnamespace=n.oid AND t.relkind IN ('r','m','S')
       WHERE c.workspace_id=$1 GROUP BY c.id`, [workspace]);
    return new Map(rows.map(r => [r.id, r.bytes]));
  }).catch(() => new Map<string, number>());
}

// Ready bytes per circle c: each file's head plus its older versions.
const fileBytes = `(coalesce((SELECT sum(size_bytes) FROM files WHERE circle_id=c.id AND status='ready'),0) +
       coalesce((SELECT sum(v.size_bytes) FROM file_versions v JOIN files f ON f.id=v.file_id
         WHERE v.circle_id=c.id AND v.status='ready' AND v.version<>f.version),0))`;

// Same accounting as Usage, including archived and non-visible circles. A
// current-size gate, not a reservation for pending uploads or concurrent writes.
export async function checkFreeStorage(db: Store, workspace: string) {
  const [free] = await db.query<{ limit_bytes: number }>(
    `SELECT storage_limit_bytes::float8 AS limit_bytes FROM workspaces
     WHERE id=$1 AND plan='free' AND plan_source<>'comp'`, [workspace]);
  if (!free) return;
  const sizes = await relationSizes(db, workspace);
  const [{ bytes }] = await db.query<{ bytes: number }>(
    `SELECT coalesce(sum(c.history_bytes +
       ${fileBytes}),0)::float8 AS bytes
     FROM circles c WHERE c.workspace_id=$1`, [workspace]);
  let total = bytes;
  for (const size of sizes.values()) total += size;
  if (total > free.limit_bytes)
    throw new Problem(413, 'Free workspace storage limit exceeded. Delete rows or files, use history revert, ' +
      'history redact (permanent) or history purge_trash for expired items, or upgrade the plan.',
      { code: 'storage_limit_exceeded' });
}

const sums = `coalesce(sum(api_calls),0)::float8 AS api_calls,
  coalesce(sum(mcp_calls),0)::float8 AS mcp_calls,
  coalesce(sum(commits),0)::float8 AS commits,
  coalesce(sum(bytes_uploaded),0)::float8 AS bytes_uploaded`;

export async function usageReport(db: Store, w: Workspace, user: User, billingEnabled = false) {
  const today = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.parse(today) - 29 * 86400000).toISOString().slice(0, 10);
  const month = today.slice(0, 7) + '-01';
  const window = [w.id, since, today];
  const [totals_30d] = await db.query(
    `SELECT ${sums} FROM usage_daily WHERE workspace_id=$1 AND day BETWEEN $2 AND $3`, window);
  const [monthly] = await db.query(
    `SELECT coalesce(sum(api_calls+mcp_calls),0)::float8 AS ops FROM usage_daily
     WHERE workspace_id=$1 AND day BETWEEN $2 AND $3`, [w.id, month, today]);
  const sizes = await relationSizes(db, w.id);
  const rows = await db.query<{circle_id: string; history_bytes: number; s3_bytes: number; linked: string | null}>(
    `SELECT c.id AS circle_id,c.name,c.slug,m.user_id AS linked,c.history_bytes::float8 AS history_bytes,
       ${fileBytes}::float8 AS s3_bytes,
       ${sums}
     FROM circles c JOIN workspace_members wm ON wm.workspace_id=c.workspace_id AND wm.user_id=$4
     LEFT JOIN circle_members m ON m.circle_id=c.id AND m.user_id=wm.user_id
     LEFT JOIN usage_daily d ON d.workspace_id=c.workspace_id AND d.circle_id=c.id::text
       AND d.day BETWEEN $2 AND $3
     WHERE c.workspace_id=$1 GROUP BY c.id,c.name,c.slug,m.user_id ORDER BY c.slug`,
    [...window, user.id]);
  let postgres_bytes = 0, history_bytes = 0, s3_bytes = 0;
  const by_circle = [];
  for (const { linked, ...row } of rows) {
    const bytes = sizes.get(row.circle_id) ?? 0;
    postgres_bytes += bytes;
    history_bytes += row.history_bytes;
    s3_bytes += row.s3_bytes;
    if (w.role !== 'member' || linked)
      by_circle.push({ ...row, postgres_bytes: bytes, storage_bytes: bytes + row.history_bytes + row.s3_bytes });
  }
  const by_agent = await db.query(
    `SELECT u.email,d.token_id,d.agent_label,${sums},max(d.day)::text AS last_active_day
     FROM usage_daily d LEFT JOIN users u ON u.id::text=d.user_id
     WHERE d.workspace_id=$1 AND day BETWEEN $2 AND $3 AND d.token_id<>''
       AND ($4::text<>'member' OR d.user_id=$5::text OR EXISTS (
         SELECT 1 FROM circle_members m JOIN workspace_members wm
           ON wm.workspace_id=d.workspace_id AND wm.user_id=m.user_id
         WHERE m.circle_id::text=d.circle_id AND m.user_id::text=$5))
     GROUP BY u.email,d.token_id,d.agent_label ORDER BY last_active_day DESC,d.token_id`,
    [...window, w.role, user.id]);
  const plan = getPlan(w.plan);
  return {
    plan_source: w.plan_source,
    billing: {
      enabled: billingEnabled,
      plans: PAID_PLANS.map(({ id, name, monthly_price_usd, monthly_ops_limit, storage_limit_bytes, max_upload_bytes }) =>
        ({ id, name, monthly_price_usd, monthly_ops_limit, storage_limit_bytes, max_upload_bytes, history_retention_days: historyRetentionDays[id] })),
      can_manage: w.role === 'owner' || w.role === 'admin',
      status: w.stripe_subscription_status,
      current_period_end: w.stripe_current_period_end,
      cancel_at_period_end: w.stripe_cancel_at_period_end,
      has_customer: w.has_stripe_customer,
      has_live_subscription: hasLiveSubscription(w.stripe_subscription_status, w.has_stripe_subscription),
    },
    plan: w.plan, storage_limit_bytes: w.storage_limit_bytes, monthly_ops_limit: w.monthly_ops_limit,
    max_upload_bytes: plan.max_upload_bytes,
    history_retention_days: plan.history_retention_days,
    postgres_bytes, history_bytes, s3_bytes, storage_bytes: postgres_bytes + history_bytes + s3_bytes, totals_30d,
    monthly_ops: monthly.ops, by_circle, by_agent,
  };
}

/** Workspace-wide daily totals for the rolling 30 days, oldest first, with empty days as zeros. */
export async function usageDaily(db: Store, w: Workspace) {
  const today = new Date().toISOString().slice(0, 10);
  const start = Date.parse(today) - 29 * 86400000;
  const since = new Date(start).toISOString().slice(0, 10);
  const rows = await db.query<{ day: string; api_calls: number; mcp_calls: number;
    commits: number; bytes_uploaded: number }>(
    `SELECT day::text AS day,${sums} FROM usage_daily
     WHERE workspace_id=$1 AND day BETWEEN $2 AND $3 GROUP BY day ORDER BY day`, [w.id, since, today]);
  const byDay = new Map(rows.map(r => [r.day, r]));
  const days = Array.from({ length: 30 }, (_, i) => {
    const day = new Date(start + i * 86400000).toISOString().slice(0, 10);
    const { api_calls = 0, mcp_calls = 0, commits = 0, bytes_uploaded = 0 } = byDay.get(day) ?? {};
    return { day, api_calls, mcp_calls, commits, bytes_uploaded };
  });
  return { since, until: today, days };
}
