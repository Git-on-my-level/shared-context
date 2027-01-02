import { reviewCounts, reviewFlags } from './review.ts';
import type { Hono } from 'hono';
import { human, type Bindings, type Ctx } from './auth.ts';
import { relationSizes, scheduleUsage, usageStubs, withUsageDrain } from './usage.ts';
import { workspace } from './workspaces.ts';
import { circleKey, found, resolveCircle, savepoint, slug, type Principal, type Store } from './model.ts';

// High-level, read-only "disk usage tree" for humans: footprint, momentum and
// freshness per circle and table. Never returns row contents. Table names,
// commit messages and contributors are limited to circles the viewer belongs
// to; workspace admins see only aggregate numbers for other circles.

const DAY = 86400000;
const RECENT_DAYS = 7;
const TREND_DAYS = 30;
const MAX_TABLES = 40;
const EXACT_ROWS_LIMIT = 200000;

type Freshness = 'active' | 'quiet' | 'stale' | 'empty';
type CircleRow = {
  id: string;
  slug: string;
  name: string;
  schema_name: string;
  allow_agent_ddl: boolean;
  created_at: string;
  role: string | null;
  members_count: number;
  history_bytes: number;
};
type CatalogRow = {
  schema_name: string;
  name: string;
  kind: 'table' | 'view';
  bytes: number;
  approx_rows: number | null;
  has_review_by: boolean;
  review_columns: string[];
  has_status: boolean;
};
type Counts = { n: number; tracked: number | null; stale: number | null; active: number | null };

const time = (v: unknown) => (v == null ? null : new Date(v as string).getTime() || null);
const iso = (v: unknown) => (time(v) == null ? null : new Date(time(v)!).toISOString());
const n = (v: unknown) => Number(v ?? 0) || 0;

export function freshness(last: number | null, now = Date.now()): Freshness {
  if (!last) return 'empty';
  const age = now - last;
  return age <= RECENT_DAYS * DAY ? 'active' : age <= TREND_DAYS * DAY ? 'quiet' : 'stale';
}
// Compare the last 7 days with the weekly average of the 23 days before.
export function trend(recent: number, month: number, created: number | null, now = Date.now()) {
  if (created && now - created < RECENT_DAYS * DAY) return 'new';
  if (!month) return 'idle';
  const base = ((month - recent) * RECENT_DAYS) / (TREND_DAYS - RECENT_DAYS);
  if (recent > base * 1.25) return 'up';
  if (recent < base * 0.75) return 'down';
  return 'flat';
}
function fileKind(mime: string) {
  if (mime.startsWith('image/')) return 'images';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('text/') || mime === 'application/json') return 'text';
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return 'media';
  return 'other';
}

type Activity = { reads_7d: number; table_writes_7d: number; reads_30d: number; table_writes_30d: number };
type Lean = 'read' | 'write' | 'mixed' | 'idle';
// Which way recent agent traffic leans: two-thirds or more of one kind reads as that kind.
export function lean(reads: number, writes: number): Lean {
  const total = reads + writes;
  if (!total) return 'idle';
  if (reads * 3 >= total * 2) return 'read';
  if (writes * 3 >= total * 2) return 'write';
  return 'mixed';
}
const emptyActivity = (): Activity => ({ reads_7d: 0, table_writes_7d: 0, reads_30d: 0, table_writes_30d: 0 });
function addActivity(into: Activity, from: Activity) {
  into.reads_7d += from.reads_7d;
  into.table_writes_7d += from.table_writes_7d;
  into.reads_30d += from.reads_30d;
  into.table_writes_30d += from.table_writes_30d;
  return into;
}
const withLean = (a: Activity) => ({ ...a, lean: lean(a.reads_7d, a.table_writes_7d) });

// A failing catalog probe must not abort the surrounding transaction.
const guarded = <T>(db: Store, name: string, fallback: T, fn: () => Promise<T>) =>
  savepoint(db.query, name, fn).catch(() => fallback);

function catalog(db: Store, schemas: string[]) {
  return guarded(db, 'radar_catalog', [] as CatalogRow[], () =>
    db.query<CatalogRow>(
      `SELECT n.nspname AS schema_name,t.relname AS name,
        CASE t.relkind WHEN 'v' THEN 'view' ELSE 'table' END AS kind,
        (CASE WHEN t.relkind='r' THEN pg_total_relation_size(t.oid) ELSE 0 END)::float8 AS bytes,
        (CASE WHEN t.relkind='r' THEN greatest(t.reltuples,coalesce(s.n_live_tup,0),0) END)::float8 AS approx_rows,
        ${reviewFlags}
       FROM pg_namespace n JOIN pg_class t ON t.relnamespace=n.oid AND t.relkind IN ('r','v')
       LEFT JOIN pg_stat_user_tables s ON s.relid=t.oid
       WHERE n.nspname=ANY($1::text[]) AND t.relname NOT IN ('_commits','_changes') AND left(lower(t.relname),11)<>'__sc_trash_'
       ORDER BY n.nspname,t.relname`,
      [schemas],
    ),
  );
}

// Exact row and review counts for ordinary-sized tables and tables with review deadlines, one statement per circle.
async function counts(db: Store, schema: string, tables: CatalogRow[]) {
  // Limit row-count work for the detail page, but count review deadlines beyond it.
  const counted = tables.filter((t, i) => t.kind === 'table' &&
    (t.has_review_by || (i < MAX_TABLES && n(t.approx_rows) <= EXACT_ROWS_LIMIT)));
  if (!counted.length) return new Map<string, Counts>();
  const sql = reviewCounts(schema, counted);
  const rows = await guarded(db, 'radar_counts', [] as (Counts & { i: number })[], () =>
    db.query<Counts & { i: number }>(sql),
  );
  return new Map(
    rows.map((r) => [
      counted[n(r.i)].name,
      {
        n: n(r.n),
        tracked: r.tracked == null ? null : n(r.tracked),
        stale: r.stale == null ? null : n(r.stale),
        active: r.active == null ? null : n(r.active),
      },
    ]),
  );
}

type RadarScope = {
  user: Principal['user'];
  workspaceId?: string;
  circleId?: string;
  pulse?: number;
  includeArchived?: boolean;
};

function groupBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  return groups;
}

async function radar(db: Store, scope: RadarScope) {
  const now = Date.now();
  const recent = new Date(now - RECENT_DAYS * DAY).toISOString();
  const month = new Date(now - TREND_DAYS * DAY).toISOString();
  const circles = await db.query<CircleRow>(
    `SELECT c.id,c.slug,c.name,c.schema_name,c.allow_agent_ddl,c.created_at,m.role,c.history_bytes::float8 AS history_bytes,
       (SELECT count(*)::int FROM circle_members WHERE circle_id=c.id) members_count
     FROM circles c JOIN workspace_members w ON w.workspace_id=c.workspace_id AND w.user_id=$1
     LEFT JOIN circle_members m ON m.circle_id=c.id AND m.user_id=w.user_id
     WHERE ($2::uuid IS NULL OR c.workspace_id=$2) AND ($3::uuid IS NULL OR c.id=$3)
       AND ($4 OR c.archived_at IS NULL)
       AND (m.user_id IS NOT NULL OR ($2::uuid IS NOT NULL AND w.role IN ('owner','admin')))
     ORDER BY c.slug`,
    [scope.user.id, scope.workspaceId ?? null, scope.circleId ?? null, scope.includeArchived ?? false],
  );
  const ids = circles.map((c) => c.id);
  const data = new Set(circles.filter((c) => c.role).map((c) => c.id));

  if (ids.length) await db.query("SET LOCAL statement_timeout = '3000ms'");
  const tables = ids.length ? await catalog(db, circles.map((c) => c.schema_name)) : [];
  const sizes = ids.length && scope.workspaceId ? await relationSizes(db, scope.workspaceId) : undefined;
  const commitStats = ids.length
    ? await db.query<Record<string, unknown>>(
        `SELECT circle_id,count(*)::float8 AS commits_total,max(created_at) AS last_commit_at,
          sum(CASE WHEN created_at>$2 THEN 1 ELSE 0 END)::float8 AS commits_7d,
          sum(CASE WHEN created_at>$3 THEN 1 ELSE 0 END)::float8 AS commits_30d,
          sum(CASE WHEN created_at>$2 THEN row_changes_count ELSE 0 END)::float8 AS rows_written_7d,
          sum(CASE WHEN created_at>$3 THEN row_changes_count ELSE 0 END)::float8 AS rows_written_30d
         FROM commits WHERE circle_id=ANY($1::uuid[]) GROUP BY circle_id`,
        [ids, recent, month],
      )
    : [];
  // Skip history lookups for circles without commits, keeping detail scoped to direct members.
  const statsByCircle = new Map(commitStats.map(row => [String(row.circle_id), row]));
  const dataIds = [...data].filter(id => statsByCircle.has(id));
  const tableStats = dataIds.length
    ? await db.query<Record<string, unknown>>(
        `SELECT circle_id,table_name,max(created_at) AS last_write_at,
          sum(CASE WHEN created_at>$2 THEN 1 ELSE 0 END)::float8 AS table_writes_7d,
          sum(CASE WHEN created_at>$3 THEN 1 ELSE 0 END)::float8 AS table_writes_30d
         FROM commit_changes WHERE circle_id=ANY($1::uuid[]) GROUP BY circle_id,table_name`,
        [dataIds, recent, month],
      )
    : [];
  const people = dataIds.some(id => n(statsByCircle.get(id)?.commits_30d) > 0)
    ? await db.query<Record<string, unknown>>(
        `SELECT circle_id,author_email,coalesce(author_agent_label,'') AS agent_label,
          count(*)::float8 AS commits,max(created_at) AS last_at
         FROM commits WHERE circle_id=ANY($1::uuid[]) AND created_at>$2
         GROUP BY circle_id,author_email,coalesce(author_agent_label,'')
         ORDER BY commits DESC,last_at DESC`,
        [dataIds, month],
      )
    : [];
  const files = ids.length
    ? await db.query<Record<string, unknown>>(
        // Older versions add bytes to their file's kind but are not separate files.
        `SELECT circle_id,mime_type,count(*)::float8 AS n,
          (coalesce(sum(size_bytes),0)+coalesce(sum((SELECT sum(v.size_bytes) FROM file_versions v
            WHERE v.file_id=files.id AND v.status='ready' AND v.version<>files.version)),0))::float8 AS bytes,
          max(finalized_at) AS last_at
         FROM files WHERE circle_id=ANY($1::uuid[]) AND status='ready' GROUP BY circle_id,mime_type`,
        [ids],
      )
    : [];
  // Reads vs. writes per table, from best-effort daily counters (absent before migration 008).
  const today = Date.parse(new Date(now).toISOString().slice(0, 10));
  const day = (back: number) => new Date(today - back * DAY).toISOString().slice(0, 10);
  const activityRows = ids.length
    ? await guarded(db, 'radar_activity', [] as Record<string, unknown>[], () =>
        db.query<Record<string, unknown>>(
          `SELECT circle_id,table_name,
            sum(CASE WHEN day>=$2 THEN reads ELSE 0 END)::float8 AS reads_7d,
            sum(CASE WHEN day>=$2 THEN writes ELSE 0 END)::float8 AS table_writes_7d,
            sum(reads)::float8 AS reads_30d,sum(writes)::float8 AS table_writes_30d
           FROM table_activity_daily WHERE circle_id=ANY($1::uuid[]) AND day>=$3
           GROUP BY circle_id,table_name`,
          [ids, day(RECENT_DAYS - 1), day(TREND_DAYS - 1)],
        ),
      )
    : [];
  const activity = new Map<string, Activity>();
  for (const r of activityRows)
    activity.set(String(r.circle_id) + '\0' + String(r.table_name), {
      reads_7d: n(r.reads_7d),
      table_writes_7d: n(r.table_writes_7d),
      reads_30d: n(r.reads_30d),
      table_writes_30d: n(r.table_writes_30d),
    });
  const pulse = dataIds.length
    ? await db.query<Record<string, unknown>>(
        `SELECT circle_id,id,message,author_email,author_agent_label,tables_touched,
          row_changes_count::float8 AS row_changes_count,reverts_commit_id,created_at
         FROM commits WHERE circle_id=ANY($1::uuid[]) ORDER BY created_at DESC LIMIT $2`,
        [dataIds, scope.pulse ?? 12],
      )
    : [];

  const filesByCircle = groupBy(files, row => String(row.circle_id));
  const peopleByCircle = groupBy(people, row => String(row.circle_id));
  const tablesBySchema = groupBy(tables, row => row.schema_name);
  const writesByTable = new Map(tableStats.map(row => [row.circle_id + '\0' + row.table_name, row]));
  const build = async (c: CircleRow) => {
    const full = data.has(c.id);
    const all = tablesBySchema.get(c.schema_name) ?? [];
    const own = all.slice(0, MAX_TABLES);
    const exact = await counts(db, c.schema_name, all);
    // Only names that exist in the catalog count, so CTE aliases or dropped tables never show.
    const circleActivity = all
      .reduce((sum, t) => addActivity(sum, activity.get(c.id + '\0' + t.name) ?? emptyActivity()), emptyActivity());
    const stats = statsByCircle.get(c.id) ?? {};
    const kinds = new Map<string, { kind: string; count: number; bytes: number }>();
    let fileLast: number | null = null;
    for (const f of filesByCircle.get(c.id) ?? []) {
      const kind = fileKind(String(f.mime_type));
      const k = kinds.get(kind) ?? { kind, count: 0, bytes: 0 };
      k.count += n(f.n);
      k.bytes += n(f.bytes);
      kinds.set(kind, k);
      fileLast = Math.max(fileLast ?? 0, time(f.last_at) ?? 0) || fileLast;
    }
    const fileList = [...kinds.values()].sort((a, b) => b.bytes - a.bytes);
    const fileBytes = fileList.reduce((s, k) => s + k.bytes, 0);
    const lastCommit = time(stats.last_commit_at);
    const last = Math.max(lastCommit ?? 0, fileLast ?? 0) || null;
    const detail = own.map((t) => {
      const count = exact.get(t.name);
      const changes = writesByTable.get(c.id + '\0' + t.name) ?? {};
      const rowsCount = t.kind === 'view' ? null : (count?.n ?? Math.round(n(t.approx_rows)));
      const lastWrite = time(changes.last_write_at);
      return {
        name: t.name,
        kind: t.kind,
        bytes: n(t.bytes),
        rows: rowsCount,
        rows_exact: !!count,
        last_write_at: iso(lastWrite),
        table_writes_7d: n(changes.table_writes_7d),
        table_writes_30d: n(changes.table_writes_30d),
        activity: withLean(activity.get(c.id + '\0' + t.name) ?? emptyActivity()),
        freshness: lastWrite ? freshness(lastWrite, now) : rowsCount ? 'quiet' : 'empty',
        review:
          count?.tracked == null
            ? null
            : { tracked: count.tracked, stale: count.stale ?? 0, active: count.active },
      };
    });
    const real = detail.filter((t) => t.kind === 'table');
    const postgres = sizes?.get(c.id) ?? real.reduce((s, t) => s + t.bytes, 0);
    const reviewed = [...exact.values()].filter(t => t.tracked != null);
    return {
      id: c.id,
      slug: c.slug,
      name: c.name,
      role: c.role,
      access: full ? 'data' : 'metadata',
      allow_agent_ddl: !!c.allow_agent_ddl,
      members_count: n(c.members_count),
      created_at: iso(c.created_at),
      bytes: postgres + n(c.history_bytes) + fileBytes,
      history_bytes: n(c.history_bytes),
      postgres_bytes: postgres,
      s3_bytes: fileBytes,
      rows: real.reduce((s, t) => s + (t.rows ?? 0), 0),
      tables_count: real.length,
      views_count: detail.length - real.length,
      files: { count: fileList.reduce((s, k) => s + k.count, 0), bytes: fileBytes, kinds: full ? fileList : null },
      commits_total: n(stats.commits_total),
      commits_7d: n(stats.commits_7d),
      commits_30d: n(stats.commits_30d),
      rows_written_7d: n(stats.rows_written_7d),
      rows_written_30d: n(stats.rows_written_30d),
      activity: withLean(circleActivity),
      last_commit_at: iso(lastCommit),
      last_activity_at: iso(last),
      freshness: freshness(last, now),
      trend: trend(n(stats.commits_7d), n(stats.commits_30d), time(c.created_at), now),
      review: reviewed.length
        ? {
            tracked: reviewed.reduce((s, t) => s + (t.tracked ?? 0), 0),
            stale: reviewed.reduce((s, t) => s + (t.stale ?? 0), 0),
          }
        : null,
      tables: full ? detail.sort((a, b) => b.bytes - a.bytes || (b.rows ?? 0) - (a.rows ?? 0)) : null,
      contributors: full
        ? (peopleByCircle.get(c.id) ?? [])
            .slice(0, 3)
            .map((x) => ({
              author_email: x.author_email,
              agent_label: x.agent_label || null,
              commits: n(x.commits),
              last_at: iso(x.last_at),
            }))
        : null,
    };
  };
  const result: Awaited<ReturnType<typeof build>>[] = [];
  for (const c of circles) result.push(await build(c));
  result.sort((a, b) => b.bytes - a.bytes || a.slug.localeCompare(b.slug));
  const sum = (k: 'bytes' | 'postgres_bytes' | 'history_bytes' | 's3_bytes' | 'rows' | 'tables_count' | 'commits_7d' | 'commits_30d' | 'rows_written_7d' | 'rows_written_30d') =>
    result.reduce((s, c) => s + c[k], 0);
  const names = new Map(circles.map((c) => [c.id, c]));
  return {
    generated_at: new Date(now).toISOString(),
    windows: { recent_days: RECENT_DAYS, trend_days: TREND_DAYS },
    totals: {
      circles: result.length,
      bytes: sum('bytes'),
      postgres_bytes: sum('postgres_bytes'),
      history_bytes: sum('history_bytes'),
      s3_bytes: sum('s3_bytes'),
      rows: sum('rows'),
      tables: sum('tables_count'),
      files: result.reduce((s, c) => s + c.files.count, 0),
      commits_7d: sum('commits_7d'),
      commits_30d: sum('commits_30d'),
      rows_written_7d: sum('rows_written_7d'),
      rows_written_30d: sum('rows_written_30d'),
      activity: withLean(result.reduce((s, c) => addActivity(s, c.activity), emptyActivity())),
      stale_rows: result.reduce((s, c) => s + (c.review?.stale ?? 0), 0),
      freshness: Object.fromEntries(
        (['active', 'quiet', 'stale', 'empty'] as const).map((f) => [f, result.filter((c) => c.freshness === f).length]),
      ),
    },
    circles: result,
    pulse: pulse.map((x) => ({
      id: x.id,
      circle_slug: names.get(String(x.circle_id))?.slug,
      circle_name: names.get(String(x.circle_id))?.name,
      message: String(x.message).slice(0, 160),
      author_email: x.author_email,
      agent_label: x.author_agent_label || null,
      tables_touched: x.tables_touched,
      row_changes_count: n(x.row_changes_count),
      revert: !!x.reverts_commit_id,
      created_at: iso(x.created_at),
    })),
  };
}

type Handler<T> = (c: Ctx, db: Store, p: Principal) => Promise<T>;
function read(scope: Handler<{ workspace: string; circles: string[] }>, fn: Handler<unknown>) {
  return async (c: Ctx) => {
    const run = async (db: Store) => {
      const p = await human(c, db);
      return { result: await fn(c, db, p), p };
    };
    // Recent table reads wait in the cache objects. Count them before reporting activity.
    const target = c.env.HEAD_CACHE &&
      await c.var.db.transaction(async db => scope(c, db, await human(c, db)), true);
    const { result, p } = target
      ? await withUsageDrain(c, usageStubs(c, target.circles, target.workspace), run)
      : await c.var.db.transaction(run, true);
    scheduleUsage(c, p);
    return c.json(result);
  };
}

export function radarRoutes(app: Hono<Bindings>) {
  app.get(
    '/api/workspaces/:slug/radar',
    read(async (c, db, p) => {
      const w = await workspace(db, p.user, slug.parse(c.req.param('slug')), false);
      const circles = await db.query<{ id: string }>('SELECT id FROM circles WHERE workspace_id=$1', [w.id]);
      return { workspace: w.id, circles: circles.map(circle => circle.id) };
    }, async (c, db, p) => {
      const w = await workspace(db, p.user, slug.parse(c.req.param('slug')), false);
      c.var.usage.workspace_id = w.id;
      return {
        workspace: { slug: w.slug, name: w.name, role: w.role },
        ...(await radar(db, { user: p.user, workspaceId: w.id, includeArchived: c.req.query('include_archived') === 'true' })),
      };
    }),
  );
  // Read-only drill-down for one circle the viewer belongs to. Still abstract:
  // table shapes, counts and recent commit messages, never rows.
  app.get(
    '/api/circles/:slug/summary',
    read(async (c, db, p) => {
      const { id, workspace_id } = resolveCircle(await db.memberships(p, true), circleKey.parse(c.req.param('slug')));
      return { workspace: workspace_id, circles: [id] };
    }, async (c, db, p) => {
      const key = circleKey.parse(c.req.param('slug'));
      const meta = resolveCircle(await db.memberships(p, true), key);
      c.var.usage.workspace_id = meta.workspace_id;
      c.var.usage.circle_id = meta.id;
      const report = await radar(db, { user: p.user, circleId: meta.id, pulse: 15, includeArchived: true });
      const circle = found(report.circles[0]);
      return { circle: { ...circle, head_commit_id: meta.head_commit_id }, pulse: report.pulse, windows: report.windows, generated_at: report.generated_at };
    }),
  );
}
