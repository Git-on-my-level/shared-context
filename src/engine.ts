import { reviewColumn, reviewFlags, type ReviewTable } from './review.ts';
import { hash } from './crypto.ts';
import { recordHead } from './head-cache.ts';
import { clipText, jsonBytes, LIST_BYTES, parseExact, previewText, takeWithin } from './bounds.ts';
import {
  canWriteCircle,
  check,
  found,
  id as uuid,
  lockActiveCircle,
  requireActiveCircle,
  savepoint,
  timedProbe,
  Problem,
  type Circle,
  type ExpectedHead,
  type Principal,
  type Query,
  type commit,
  type history,
} from './model.ts';
import { assertNoSecrets, findSecret } from './secret-guard.ts';
import { guardCommit, guardQuery, hasSchemaStatements, readTables } from './sql-guard.ts';
import { applyRefactor, checkLegacyViews, historyRenames, identifier as quote, lockSchema, purgeExpiredTrash, reconcileStamps, relation, stampsPending, syncAddedColumns, validateViewDependencies, type SchemaChange } from './schema-refactor.ts';
import { sqlError } from './sql-errors.ts';
import type { z } from 'zod';

const shared = 'shared_context_sql_exec';
const summary =
  'id,parent_commit_id,author_email,author_agent_label,author_token_id,message,tables_touched,row_changes_count,truncated,reverts_commit_id,created_at';

const EXACT_ROWS_LIMIT = 1000;
const commitsComment =
  'Read-only commit history. Columns: id, parent_commit_id, author_email, author_agent_label, message, tables_touched, ' +
  'row_changes_count, truncated, reverts_commit_id, created_at, author_token_id, head, compacted_at, redacted_at, redacted_by';
const changesComment = 'Read-only row history. Columns: commit_id, head, table_name, op, pk, before_diff, after_diff, ' +
  'author_email, author_agent_label, author_token_id, compacted_at, redacted_at, created_at';
const projectionComment = 'Read-only cross-circle projection';
// The most tables and views one summary page lists. The caller's byte budget can lower it.
export const SUMMARY_TABLES = 30;
type Described = ReviewTable & {
  approx_rows: number | null;
  definition?: string | null;
  columns: { comment?: string }[];
  columns_total?: number;
  defaults?: Record<string, string>;
  constraints?: { name: string; definition: string; validated: boolean }[];
  indexes?: { name: string; definition: string }[];
  triggers?: { name: string; timing: string; events: string[]; function: string; args: string[] }[];
  comment: string | null;
  projection_source_id: string | null;
};
// Summary needs only the presence of a visible column. Keep the full catalog's
// exclusion of relations with no visible columns without building their JSON.
export async function describeCatalog(q: Query, circles: Circle[], detail: 'summary' | 'full', names?: string[]) {
  const grouped = new Map<string, Described[]>();
  if (!circles.length) return grouped;
  const full = detail === 'full';
  const visible = "a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped AND left(lower(a.attname),11)<>'__sc_trash_'";
  // Use the same deparsers as schemaFingerprint. Correlate by relation OID
  // so constraints, indexes and triggers never multiply the column aggregate.
  const details = full ? `
    coalesce((SELECT json_object_agg(a.attname,pg_get_expr(d.adbin,d.adrelid))
      FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid=d.adrelid AND a.attnum=d.adnum
      WHERE ${visible}), '{}') AS defaults,
    coalesce((SELECT json_agg(json_build_object('name',k.conname,'definition',pg_get_constraintdef(k.oid),
      'validated',k.convalidated) ORDER BY k.conname) FROM pg_constraint k
      WHERE k.conrelid=t.oid AND k.contype IN ('c','u','f') AND strpos(lower(pg_get_constraintdef(k.oid)),'__sc_trash_')=0), '[]') AS constraints,
    coalesce((SELECT json_agg(json_build_object('name',i.relname,'definition',pg_get_indexdef(i.oid)) ORDER BY i.relname)
      FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid WHERE x.indrelid=t.oid AND NOT x.indisprimary
      AND strpos(lower(pg_get_indexdef(i.oid)),'__sc_trash_')=0), '[]') AS indexes,
    coalesce((SELECT json_agg(json_build_object('name',g.tgname,
      'timing',CASE WHEN g.tgtype & 2 <> 0 THEN 'BEFORE' ELSE 'AFTER' END,
      'events',array_remove(ARRAY[CASE WHEN g.tgtype & 4 <> 0 THEN 'INSERT' END,
        CASE WHEN g.tgtype & 16 <> 0 THEN 'UPDATE' END,CASE WHEN g.tgtype & 8 <> 0 THEN 'DELETE' END],NULL),
      'function',f.proname,'args',array_remove(string_to_array(encode(g.tgargs,'escape'),'\\000'),''))
      ORDER BY g.tgname) FROM pg_trigger g JOIN pg_proc f ON f.oid=g.tgfoid
      WHERE g.tgrelid=t.oid AND NOT g.tgisinternal AND f.pronamespace='public'::regnamespace
        AND left(f.proname,7)='sc_tpl_'), '[]') AS triggers,` : '';
  // Use the same counter as pg_stat_user_tables directly for the selected
  // relations. Joining that view can aggregate stats for every schema.
  const rows = await q<Described & { schema_name: string }>(
    `SELECT t.relname AS name,CASE t.relkind WHEN 'v' THEN 'view' ELSE 'table' END AS kind,
    ${reviewFlags},${details}
    n.nspname AS schema_name,obj_description(t.oid,'pg_class') AS comment,cp.source_circle_id AS projection_source_id,
    ${full ? `CASE WHEN t.relkind='v' AND t.relname NOT IN ('_commits','_changes') AND cp.id IS NULL THEN pg_get_viewdef(t.oid,true) END AS definition,` : ''}
    greatest(0,t.reltuples,pg_stat_get_live_tuples(t.oid))::bigint::float8 AS approx_rows
    ${full ? `,json_agg(json_strip_nulls(json_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),
      'nullable',NOT a.attnotnull,'pk',coalesce(a.attnum=ANY(p.conkey),false),
      'comment',col_description(t.oid,a.attnum))) ORDER BY a.attnum) AS columns` : ''}
    FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN public.circles c ON c.schema_name=n.nspname
    ${full ? `JOIN pg_attribute a ON ${visible}
    LEFT JOIN pg_constraint p ON p.conrelid=t.oid AND p.contype='p'` : ''}
    LEFT JOIN public.circle_projections cp ON cp.target_circle_id=c.id AND cp.view_name=t.relname
    WHERE n.nspname=ANY($1::text[]) AND t.relkind IN ('r','v') AND left(lower(t.relname),11)<>'__sc_trash_'
      AND ($2::text[] IS NULL OR t.relname=ANY($2::text[]) OR (t.relkind='r' AND ${reviewColumn}))
    ${full ? 'GROUP BY n.nspname,t.oid,t.relname,t.relkind,t.reltuples,cp.id'
      : `AND EXISTS (SELECT 1 FROM pg_attribute a WHERE ${visible})`}
    ORDER BY n.nspname,t.relname`,
    [circles.map(c => c.schema_name), names ? [...names, 'files', 'v_stale_queue'] : null],
  );
  for (const { schema_name, ...table } of rows) {
    if (!grouped.has(schema_name)) grouped.set(schema_name, []);
    grouped.get(schema_name)!.push(table);
  }
  return grouped;
}

// Summary gives names, kinds, row counts and comment previews. Full adds columns,
// view definitions, longer comments and the five latest commits.
export async function describe(q: Query, c: Circle, detail: 'summary' | 'full' = 'full', names?: string[], offset = 0,
  readable: ReadonlyMap<string, Circle> = new Map(), prefetched?: Described[], run = timedProbe,
) {
  const catalog = prefetched ?? (await describeCatalog(q, [c], detail, names)).get(c.schema_name) ?? [];
  const freshnessTables = catalog.filter(t => t.name === 'files' || t.name === 'v_stale_queue' || (t.kind === 'table' && t.has_review_by));
  const matches = names ? catalog.filter(t => names.includes(t.name)) : catalog;
  const tables_total = matches.length;
  const tables = matches.slice(offset);
  // reltuples stays 0/-1 until ANALYZE and n_live_tup can lag, so count small tables exactly.
  // _commits is a view over the circle's own history, so it is counted too. Other views have no cheap
  // row estimate (reltuples is always 0 for them), so they report null rather than a misleading 0.
  for (const t of tables) if (t.kind === 'view' && t.name !== '_commits') t.approx_rows = null;
  const counted = detail === 'summary' ? tables.slice(0, SUMMARY_TABLES) : tables;
  const small = counted.filter(
    (t) => (t.kind === 'table' || t.name === '_commits') && Number(t.approx_rows) <= EXACT_ROWS_LIMIT,
  );
  if (small.length) {
    await run(q, 'describe_counts', async () => {
      const rows = await q<{ i: number; n: number }>(
        small
          .map(
            (t, i) =>
              'SELECT ' + i + ' AS i,count(*)::float8 AS n FROM (SELECT 1 FROM ' +
              quote(c.schema_name) + '.' + quote(t.name) + ' LIMIT ' + (EXACT_ROWS_LIMIT + 1) + ') AS x',
          )
          .join(' UNION ALL '),
      );
      for (const r of rows) small[Number(r.i)].approx_rows = Number(r.n);
    });
  }
  for (const t of tables)
    if (t.name === '_commits' || t.name === '_changes') {
      t.columns = [];
      t.comment = t.name === '_commits' ? commitsComment : changesComment;
    }
  if (detail === 'summary')
    return {
      tables: tables.map(({ name, kind, approx_rows, comment, projection_source_id }) => {
        const text = comment ?? (projection_source_id ? projectionComment : null);
        return { name, kind, approx_rows, ...(text ? { comment: previewText(text, 80) } : {}) };
      }),
      tables_total, freshnessTables, truncated: undefined,
    };
  // pg_get_viewdef qualifies names with the internal schema; agents query with search_path set to it.
  let truncated = false;
  function clipComment(comment: string) {
    const clipped = clipText(comment, 512);
    truncated ||= clipped !== comment;
    return clipped;
  }
  for (const t of tables) {
    if (t.kind === 'view') {
      delete t.defaults;
      delete t.constraints;
      delete t.indexes;
      delete t.triggers;
    }
    if (t.definition == null) delete t.definition;
    else t.definition = t.definition.replaceAll(quote(c.schema_name) + '.', '').replaceAll(c.schema_name + '.', '').trim();
    if (typeof t.comment === 'string') t.comment = clipComment(t.comment);
    for (const col of t.columns)
      if (typeof col.comment === 'string') col.comment = clipComment(col.comment);
  }
  const recent = await log(q, c, { action: 'log', limit: 5 });
  return { tables: tables.map(({ projection_source_id, has_review_by, has_status, ...table }) => {
    if (!projection_source_id) return table;
    const source = readable.get(projection_source_id);
    return {
      ...table,
      comment: table.comment ?? projectionComment,
      projection: {
        source_circle: source ? { id: source.id, slug: source.slug, name: source.name } : null,
        description: table.comment,
      },
    };
  }), tables_total, freshnessTables, commits: recent.commits, ...(truncated || recent.truncated ? { truncated: true } : {}) };
}
async function enter(q: Query, role: string, schema: string, visibleColumns = false) {
  await q('SET LOCAL ROLE ' + quote(role));
  await q('SET LOCAL search_path = ' + (visibleColumns ? quote('w_' + schema) + ',' : '') + quote(schema));
}
// Gateway-enforced actor identity, transaction-local. SQL reads it with
// current_setting('app.agent_name', true) (also app.token_id, app.actor_type); the guard blocks
// set_config and every other setting, so a statement can never forge or widen it. Agents are named
// by their token's server-side label, never the self-reported agent_label.
async function identify(q: Query, p: Principal, scope?: { readIds: string } | { circleId: string; commitId: string }) {
  const settings = !scope ? '' : 'readIds' in scope ? ",set_config('app.read_ids',$5,true)" :
    ",set_config('app.circle_id',$5,true),set_config('app.commit_id',$6,true),set_config('app.commit_change_count','0',true)";
  const values = !scope ? [] : 'readIds' in scope ? [scope.readIds] : [scope.circleId, scope.commitId];
  await q(
    "SELECT set_config('app.agent_name',$1,true),set_config('app.token_id',$2,true),set_config('app.actor_type',$3,true),set_config('ctx.actor',$4,true),set_config('ctx.actor_label',$1,true)" + settings,
    [p.agent ? p.agent.label : p.user.email, p.agent?.id ?? '', p.agent ? 'agent' : 'human', p.agent ? 'agent:' + p.agent.id : 'user:' + p.user.id, ...values],
  );
}
async function leave(q: Query) {
  await q('RESET ROLE');
  await q('SET LOCAL search_path = public');
}
// Return the role, search_path and statement_timeout the transaction started with. The read()
// helper is called multiple times per transaction (cross-table search, bulk export), so a leaked
// restricted role and schema-only search_path from the previous call would break the next query
// on real PostgreSQL. Resetting timeout too keeps every call free to pick its own bound.
async function resetSession(q: Query, clearReadIds = false) {
  await q('RESET ROLE');
  await q('SET LOCAL search_path = public');
  await q('RESET statement_timeout');
  if (clearReadIds) await q("SELECT set_config('app.read_ids',$1,true)", ['']);
}
const readTimeout = "SET LOCAL statement_timeout = '2000ms'";

export async function read(
  q: Query,
  p: Principal,
  selected: Circle[],
  multi: boolean,
  sql: string,
  params: unknown[] = [],
  maxCellBytes?: number,
  { deadlineMs, byteBudget }: { deadlineMs?: number; byteBudget?: number } = {},
) {
  const first = selected[0];
  const mirror = multi || first.shared_executor;
  const aliases = new Map<string, string>();
  if (multi)
    for (const c of selected) {
      const alias = c.slug.replaceAll('-', '_');
      check(!aliases.has(alias), 400, 'Duplicate SQL circle alias "' + alias + '". Query these circles separately.');
      aliases.set(alias, quote('r_' + c.schema_name));
    }
  const statement = guardQuery(sql, aliases);
  // A shared wall-clock deadline (epoch ms) means EVERY subsequent SQL statement in this read()
  // runs with statement_timeout set to the remaining budget, not the original full budget. Without
  // this, Postgres would let each statement — checkAmbiguousTables, checkLegacyViews, the metadata
  // set_config calls, enter(), and the final SELECT — spend the full budget independently, so a
  // slow view-check followed by a slow SELECT could spend the budget multiple times.
  const tick = deadlineMs !== undefined
    ? async <T>(call: () => Promise<T>): Promise<T> => {
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) {
          // Emulate Postgres' statement_timeout cancel so the per-table search catch (which keys on
          // code === '57014') treats a client-side deadline hit exactly like a server-side one.
          const err = new Error('read: deadline exceeded') as Error & { code: string };
          err.code = '57014';
          throw err;
        }
        await q(`SET LOCAL statement_timeout = '${Math.max(1, Math.floor(remaining))}ms'`);
        if (deadlineMs - Date.now() <= 0) {
          const err = new Error('read: deadline exceeded') as Error & { code: string };
          err.code = '57014';
          throw err;
        }
        return await call();
      }
    : async <T>(call: () => Promise<T>): Promise<T> => await call();
  try {
    if (multi) await tick(() => checkAmbiguousTables(q, selected, statement));
    if (deadlineMs === undefined) await q(readTimeout);
    await tick(() => checkLegacyViews(q, selected.map(c => c.schema_name), readTables(sql).map(ref => ref.table)));
    await tick(() => identify(q, p, mirror ? { readIds: selected.map(c => c.id).join(',') } : undefined));
    await tick(() => enter(q, mirror ? shared : first.role_name, (mirror ? 'r_' : '') + first.schema_name, !mirror));
    const { bytes: _, row_count, rows, ...result } = await tick(() => boundRows(q, statement, params,
      { cellBytes: maxCellBytes, ...(byteBudget !== undefined ? { bytes: byteBudget } : {}) }));
    const cursor = multi
      ? { heads: Object.fromEntries(selected.map(c => [c.slug, Number(c.head)])) }
      : { head: Number(first.head) };
    return { ...cursor, ...result, ...(result.truncated ? { matched_at_least: row_count } : {}), rows };
  } finally {
    // Release role and schema search_path so a later read() in the same transaction starts clean.
    await resetSession(q, mirror).catch(() => {});
  }
}

// The caller owns a repeatable-read, read-only transaction and one savepoint per relation so multi-page
// keyed exports stay on a single database snapshot. Keep rows encoded in pages so a 16 MiB export never
// needs a second, expanded JS object tree.
export async function exportRows(
  q: Query, p: Principal, c: Circle, table: string, columns: string[], keys: string[], budget: number, deadline: number,
) {
  const mirror = c.shared_executor;
  const pageSize = 512;
  const pageBytes = 512 * 1024;
  const pages: Uint8Array<ArrayBuffer>[] = [];
  const encoder = new TextEncoder();
  const order = keys.map(quote).join(',');
  // Preserve PostgreSQL cursor precision (including bigint and sub-millisecond timestamps).
  const key = keys.length ? 'json_build_array(' + keys.map(k => 'r.' + quote(k) + '::text').join(',') + ')' : 'NULL';
  const source = `SELECT ${columns.map(quote).join(',')} FROM ${quote(table)}`;
  let cursor: string[] = [];
  let bytes = 0;
  let truncated = false;
  try {
    await q(readTimeout);
    await checkLegacyViews(q, [c.schema_name], [table]);
    await identify(q, p, mirror ? { readIds: c.id } : undefined);
    await enter(q, mirror ? shared : c.role_name, (mirror ? 'r_' : '') + c.schema_name, !mirror);
    // A forward-only portal keeps one stable order for views and keyless relations.
    if (!keys.length) await q(`DECLARE sc_export NO SCROLL CURSOR FOR
      SELECT CASE WHEN sum(octet_length(payload)+1) OVER (ROWS UNBOUNDED PRECEDING) <= ${budget + 1}
        THEN payload END AS payload FROM (SELECT row_to_json(r.*)::text AS payload FROM (${source}) r) s`);
    while (true) {
      if (Date.now() >= deadline) { truncated = true; break; }
      const where = cursor.length ? ` WHERE (${order}) > (${cursor.map((_, i) => '$' + (i + 1)).join(',')})` : '';
      // Bound the wire result before transferring large values to the Worker.
      const remaining = budget - bytes + Number(!pages.length);
      // For keyed tables, a page may end early at 512 KiB. Always allow one
      // larger row if it fits the export, then resume from its exact key.
      const rows = await q<{ payload: string | null; next_key: string[]; page_full?: boolean }>(keys.length ? `
        SELECT CASE WHEN used <= ${remaining} AND (used <= ${pageBytes} OR used = octet_length(payload)+1)
          THEN payload END AS payload, next_key, used > ${pageBytes} AND used <= ${remaining} AS page_full FROM (
          SELECT payload,next_key,sum(octet_length(payload)+1) OVER (ROWS UNBOUNDED PRECEDING) AS used
          FROM (SELECT row_to_json(r.*)::text AS payload, ${key} AS next_key
            FROM (${source}${where} ORDER BY ${order} LIMIT ${pageSize}) r) s
        ) bounded` : `FETCH FORWARD ${pageSize} FROM sc_export`, cursor);
      const batch: string[] = [];
      let pageFull = false;
      for (const row of rows) {
        if (row.payload === null) {
          pageFull = !!row.page_full;
          truncated = !pageFull;
          break;
        }
        const text = JSON.stringify(parseExact(row.payload));
        const size = encoder.encode(text).length + Number(bytes > 0);
        if (bytes + size > budget) { truncated = true; break; }
        bytes += size;
        batch.push(text);
        if (keys.length) cursor = row.next_key;
      }
      if (batch.length) pages.push(encoder.encode((pages.length ? ',' : '') + batch.join(',')));
      if (truncated || (!pageFull && rows.length < pageSize)) break;
    }
    if (!keys.length) await q('CLOSE sc_export');
    return { pages, bytes, truncated };
  } finally {
    await resetSession(q, mirror).catch(() => {});
  }
}

async function checkAmbiguousTables(q: Query, circles: Circle[], statement: string) {
  const bySchema = new Map(circles.map((c) => ['r_' + c.schema_name, c.slug.replaceAll('-', '_')]));
  if (bySchema.size < 2) return;
  const tables = readTables(statement).filter((ref) => ref.qualifier === null).map((ref) => ref.table);
  if (!tables.length) return;
  const matches = await q<{ name: string; schemas: string[] }>(
    `SELECT c.relname AS name,array_agg(n.nspname ORDER BY n.nspname) AS schemas
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=ANY($1::text[]) AND c.relname=ANY($2::text[]) AND c.relkind IN ('r','v')
     GROUP BY c.relname HAVING count(*) > 1 ORDER BY c.relname`,
    [[...bySchema.keys()], tables],
  );
  if (matches.length) {
    const [{ name, schemas }] = matches;
    const aliases = schemas.map((schema) => bySchema.get(schema)!).sort();
    const table = name === name.toLowerCase() ? name : quote(name);
    throw new Problem(400,
      `Table "${name}" exists in circles ${aliases.join(' and ')}. Qualify it as ${aliases.map((alias) => alias + '.' + table).join(' or ')}.`,
    );
  }
}

type History = z.infer<typeof history>;
const compactedReason = 'History compacted past workspace plan retention window';
function revertability<T extends { truncated: boolean; compacted_at?: Date | string | null; redacted_at?: Date | string | null }>(commit: T) {
  if (commit.redacted_at)
    return { ...commit, ...(commit.compacted_at && { compacted: true }), redacted: true, revertable: false as const, warning: 'History redacted' };
  if (commit.compacted_at)
    return { ...commit, compacted: true, revertable: false as const, warning: compactedReason };
  return commit.truncated
    ? { ...commit, revertable: false as const, warning: 'Row changes exceeded the 500-row capture limit. This commit cannot be reverted.' }
    : commit;
}

// Build disjoint intervals over (head, delta id) in reverse chronological order.
// Both blame and erasure must use the same exact key, including large numerics.
async function rowPredicate(q: Query, c: Pick<Circle, 'id' | 'schema_name'>, input: History, params: unknown[]) {
  let { table, pk } = input;
  check(table && pk !== undefined && pk !== null && !Array.isArray(pk), 400, 'Supply table and pk');
  const cols = await q<{ name: string; type: string; is_pk: boolean }>(
    `SELECT a.attname AS name, format_type(a.atttypid, NULL) AS type,
      EXISTS (
        SELECT 1 FROM pg_constraint p
        WHERE p.conrelid=t.oid AND p.contype='p' AND a.attnum=ANY(p.conkey)
      ) AS is_pk
     FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
     JOIN pg_attribute a ON a.attrelid=t.oid
     WHERE n.nspname=$1 AND t.relname=$2 AND a.attnum > 0 AND NOT a.attisdropped`,
    [c.schema_name, table],
  );
  if (typeof pk !== 'object') {
    const keys = cols.filter((col) => col.is_pk);
    check(keys.length === 1, 400, 'Scalar pk requires a table with a single-column primary key. Supply pk as a record.');
    pk = { [keys[0].name]: pk };
  }
  check(Object.keys(pk).length, 400, 'Supply table and pk');
  const types = new Map(cols.map(col => [col.name, col.type]));
  const keys = Object.entries(pk).map(([name, value]) => {
    const type = types.get(name);
    const numeric = typeof value === 'string' && (type !== undefined
      ? ['bigint', 'integer', 'smallint', 'numeric'].includes(type) && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)
      : /^-?[1-9]\d{15,}$/.test(value));
    return { name, value, literal: numeric ? value : JSON.stringify(value) };
  });
  const spans = [];
  let upper = ['9223372036854775807', '9223372036854775807'];
  function span(lower: string[]) {
    const original = JSON.stringify(Object.fromEntries(keys.map(k => [k.name, k.value])));
    const numeric = '{' + keys.map(k => JSON.stringify(k.name) + ':' + k.literal).join(',') + '}';
    return { name: table, original, numeric, lo: lower[0], first_id: lower[1], hi: upper[0], last_id: upper[1] };
  }
  let reused = false;
  for (const r of (await historyRenames(q, c.id)).reverse()) {
    const boundary = [r.seq, r.boundary];
    if (!r.column_name && r.prior === table) {
      // A later table reused the vacated name. Earlier rows belong to another relation.
      spans.push(span(boundary));
      reused = true;
      break;
    }
    if (r.table_name !== table) continue;
    const key = keys.find(k => k.name === r.column_name);
    if (r.column_name && !key) continue;
    spans.push(span(boundary));
    upper = boundary;
    if (key) key.name = r.prior;
    else table = r.prior;
  }
  if (!reused && !spans.length) {
    const key = span(['0', '0']);
    const n = params.push(table, key.original, key.numeric);
    return `d.table_name=$${n - 2} AND (d.pk=$${n - 1}::jsonb OR d.pk=$${n}::jsonb)`;
  }
  if (!reused) spans.push(span(['0', '0']));
  const n = params.push(JSON.stringify(spans));
  return `EXISTS (SELECT FROM jsonb_to_recordset($${n}::jsonb)
    AS s(name text,original text,numeric text,lo bigint,first_id bigint,hi bigint,last_id bigint)
    WHERE d.table_name=s.name AND (d.pk=s.original::jsonb OR d.pk=s.numeric::jsonb)
      AND (h.seq,d.id)>(s.lo,s.first_id) AND (h.seq,d.id)<=(s.hi,s.last_id))`;
}

export async function redact(q: Query, c: Pick<Circle, 'id' | 'schema_name' | 'workspace_id'>, p: Principal, input: History) {
  check(!p.agent || canWriteCircle(p.agent, c), 403, 'Write scope required');
  await q("SET LOCAL statement_timeout = '5000ms'");
  await lockSchema(q, c.id);
  await lockActiveCircle(q, c.id);
  const access = found((await q<Gate>(gateSql, [c.id, p.user.id]))[0]);
  check((access.role === 'owner' || access.admin) && (!p.agent || access.role), 403, 'Circle owner or workspace admin required');
  check(input.commit_id || input.table, 400, 'Supply commit_id or table and pk');
  const params: unknown[] = [c.id, input.commit_id ?? null, !!input.redact_pk, p.agent ? 'agent:' + p.agent.id : 'user:' + p.user.id];
  const match = input.table ? await rowPredicate(q, c, input, params) : 'true';
  // Lock the parents before touching deltas, just like revert and compaction.
  // A partial erase disables undo of the entire batch and clears its shared text.
  const [result] = await q<{ commits: number; changes: number; redacted_at: Date; redacted_by: string }>(
    `WITH targets AS MATERIALIZED (
       SELECT h.id,h.seq FROM commits h WHERE h.circle_id=$1 AND ($2::uuid IS NULL OR h.id=$2)
       ${input.table ? `AND EXISTS (SELECT FROM commit_changes d WHERE d.circle_id=$1 AND d.commit_id=h.id AND ${match})` : ''}
       ORDER BY h.seq FOR NO KEY UPDATE
     ), erased AS (
       UPDATE commit_changes d SET before_diff=NULL,after_diff=NULL,redacted_at=now(),
         pk=CASE WHEN $3 THEN '{"$redacted":true}'::jsonb ELSE d.pk END
       FROM targets h WHERE d.circle_id=$1 AND d.commit_id=h.id AND ${match} RETURNING d.id
     ), marked AS (
       UPDATE commits c SET sql_text='',message='[redacted]',redacted_at=now(),redacted_by=$4,
         schema_changes=CASE WHEN schema_changes IS NOT NULL THEN jsonb_set(schema_changes,'{operations}',
           coalesce((SELECT jsonb_agg(op ORDER BY ord)
             FROM jsonb_array_elements(schema_changes->'operations') WITH ORDINALITY a(op,ord)
             WHERE op->'undo'->>'kind' IN ('rename_table','rename_column')), '[]')) END
       FROM targets h WHERE c.id=h.id RETURNING c.id
     ) SELECT count(*)::int AS commits,(SELECT count(*)::int FROM erased) AS changes,
         now() AS redacted_at,$4::text AS redacted_by FROM marked`, params,
  );
  check(result.commits > 0, 404, 'No matching history');
  return { ...result, redacted: true, revertable: false, commit_id: input.commit_id };
}

export async function log(q: Query, c: Circle, input: History, metadata: Record<string, unknown> = {}) {
  const blame = input.action === 'blame';
  check(input.token_id === undefined || uuid.safeParse(input.token_id).success, 400, 'Invalid token_id UUID');
  const params: unknown[] = [c.id, input.author ?? null, input.limit ?? (blame ? null : 30), input.agent ?? null, input.token_id ?? null];
  // Match the stored label first. A token's literal label can itself end in parentheses.
  const agentFilter = `AND (
    $4::text IS NULL OR lower(author_agent_label)=lower($4) OR (
      NOT EXISTS (SELECT 1 FROM agent_tokens t WHERE t.id=h.author_token_id AND lower(t.label)=lower(h.author_agent_label))
      AND lower($4) IN (lower(regexp_replace(author_agent_label,' \\([^()]+\\)$','')),
        lower(regexp_replace(author_agent_label,'^.* \\(([^()]+)\\)$','\\1')))
    )
  )`;
  if (blame || input.agent !== undefined) await q(readTimeout);
  try {
    const match = blame ? await rowPredicate(q, c, input, params) : '';
    const offset = params.push(input.offset ?? 0);
    const commits = await q<Record<string, unknown> & { truncated: boolean; head: number | string }>(
      `SELECT seq AS head,compacted_at,redacted_at,redacted_by,${summary} FROM commits h WHERE circle_id=$1 AND ($2::text IS NULL OR author_email=$2 OR lower(author_agent_label)=lower($2))
      ${agentFilter}
      AND ($5::uuid IS NULL OR author_token_id=$5)
      ${blame ? `AND EXISTS (SELECT 1 FROM commit_changes d WHERE d.circle_id=$1 AND d.commit_id=h.id AND ${match})` : ''}
      ORDER BY seq DESC LIMIT $3 OFFSET $${offset}`,
      params,
    );
    let clipped = false;
    const budget = LIST_BYTES - jsonBytes({ ...metadata, commits: [], truncated: true });
    const rows = commits.map((commit) => {
      const message = typeof commit.message === 'string' ? clipText(commit.message, 2048) : commit.message;
      clipped ||= message !== commit.message;
      return revertability({ ...commit, head: Number(commit.head), message });
    });
    if (rows.length && jsonBytes(rows[0]) > budget) {
      boundRow(rows[0], budget);
      clipped = true;
    }
    const { kept, truncated } = takeWithin(rows, budget);
    const labels = input.agent !== undefined && !commits.length
      ? await q<{ label: string }>(
          `SELECT author_agent_label AS label FROM commits WHERE circle_id=$1 AND author_agent_label IS NOT NULL
           GROUP BY author_agent_label ORDER BY max(seq) DESC LIMIT 10`,
          [c.id],
        )
      : undefined;
    return { commits: kept, ...(labels ? { known_agent_labels: labels.map(({ label }) => label) } : {}),
      ...(truncated || clipped ? { truncated: true } : {}) };
  } finally {
    if (blame || input.agent !== undefined) await q('RESET statement_timeout').catch(() => {});
  }
}
type DiffChange = { payload: string | null };

export async function diff(q: Query, c: Circle, id: string, provenance: Record<string, unknown> = {}, byteBudget = RETURNING_BYTES, page: Pick<History, 'offset' | 'limit'> = {}) {
  const commit = found(
    (await q<Record<string, unknown> & { truncated: boolean; head: number | string }>(
      `SELECT seq AS head,compacted_at,redacted_at,redacted_by,${summary.replace('tables_touched', boundedColumn('to_json(tables_touched)') + ' AS tables_touched')},
        ${boundedColumn('to_json(sql_text)')} AS sql_text,
        ${boundedColumn('to_json(schema_changes)')} AS schema_changes
       FROM commits WHERE circle_id=$1 AND id=$2`,
      [c.id, id],
    ))[0],
  );
  // Expose actions, never internal undo SQL, object IDs or hidden schema names.
  const metadata = commit.schema_changes as SchemaMetadata | null;
  if (metadata && !isMarker(metadata)) {
    commit.schema_changes = metadata.operations.map(({ table, action, undo, at }) => ({
      table, action, at, ...('name' in undo && { name: undo.name }), ...('column' in undo && { column: undo.column }),
    }));
  } else if (!metadata) delete commit.schema_changes;
  const images = ['pk', 'before_diff', 'after_diff'] as const;
  const changes = await q<DiffChange>(
    `WITH bounded_diff AS (SELECT id,table_name,op,${images.map((key) =>
      `CASE WHEN ${key} IS NOT NULL THEN ${boundedObject(key + '::json', true)} END AS ${key}`).join(',')}
     FROM commit_changes WHERE circle_id=$1 AND commit_id=$2 ORDER BY id LIMIT $3 OFFSET $4)
     SELECT CASE WHEN seq=1 OR used <= ${RETURNING_BYTES} THEN payload::text END AS payload
     FROM (SELECT row_number() OVER (ORDER BY id) AS seq,
       sum(octet_length(payload::text)) OVER (ORDER BY id) AS used, payload
       FROM (SELECT id,row_to_json(bounded_diff) AS payload FROM bounded_diff) p) b ORDER BY seq`,
    [c.id, id, page.limit ?? RETURNING_ROWS, page.offset ?? 0],
  );
  const result = { ...provenance, commit: revertability({ ...commit, head: Number(commit.head) }), changes: [] as Record<string, unknown>[],
    truncated: commit.truncated || isMarker(commit.schema_changes) || isMarker(commit.sql_text) || isMarker(commit.tables_touched) };
  let remaining = byteBudget - jsonBytes({ ...result, truncated: false });
  for (const { payload } of changes) {
    if (!payload) {
      result.truncated = true;
      break;
    }
    const { id: _id, ...change }: Record<string, unknown> = parseExact(payload);
    const keys = images.filter((key) => change[key] != null);
    const overhead = jsonBytes({ ...change, ...Object.fromEntries(keys.map((key) => [key, null])) })
      - keys.length * 4 + Number(result.changes.length > 0);
    // Keep both row images available when the first change alone exceeds the response budget.
    const ceiling = Math.floor((remaining - overhead) / Math.max(1, keys.length));
    if (ceiling < 2) {
      result.truncated = true;
      break;
    }
    let clipped = false;
    for (const key of keys) {
      const row = change[key] as Record<string, unknown>;
      const bounded = boundRow(row, result.changes.length ? RETURNING_BYTES : ceiling);
      change[key] = bounded.row;
      clipped ||= bounded.truncated;
    }
    const cost = jsonBytes(change) + Number(result.changes.length > 0);
    if (cost > remaining) {
      result.truncated = true;
      break;
    }
    result.changes.push(change);
    remaining -= cost;
    result.truncated ||= clipped;
  }
  return result;
}
type Statement = {
  sql: string;
  table: string;
  instrument?: boolean;
  returning?: boolean;
  ddl?: boolean;
  params?: unknown[];
  expect_rows?: NonNullable<z.infer<typeof commit>['statements']>[number]['expect_rows'];
  revertPk?: string;
  replayMutation?: boolean;
  refactor?: SchemaChange['undo'];
  createView?: { select: string; ifNotExists: boolean };
  index?: number;
};
function schemaLocked({ sql, index }: Statement) {
  return new Problem(
    403,
    'Schema changes are locked in this circle (allow_agent_ddl is off). Use the existing tables ' +
      'and views (run discover to see them) and row changes only. If a new table or column is truly ' +
      'needed, tell your human: this circle predates day-1 agent schema shaping and its owner can ' +
      'enable allow_agent_ddl through the API (PATCH /api/circles/:slug).',
    { allow_agent_ddl: false, blocked_statement: sql.slice(0, 120), ...(index === undefined ? {} : { statement: index }) },
  );
}
type Delta = {
  op: string;
  table_name: string;
  pk: string;
  before_diff: string | null;
  after_diff: string | null;
};
// Keep jsonb as text across the driver boundary to preserve large integers.
// The after image is a precondition: don't overwrite a subsequent edit.
function inverse(d: Delta): Statement {
  const table = quote(d.table_name);
  const cols = Object.keys(JSON.parse(d.before_diff ?? '{}')).map(quote);
  const values = cols.map((k) => 'v.' + k).join(',');
  const source = 'jsonb_populate_record(NULL::' + table + ',$1::jsonb) AS v';
  if (d.op === 'DELETE')
    return {
      table: d.table_name,
      sql: `INSERT INTO ${table} (${cols}) SELECT ${values} FROM ${source} RETURNING 1`,
      params: [d.before_diff],
      revertPk: d.pk,
    };
  const undo =
    d.op === 'INSERT'
      ? `DELETE FROM ${table} AS t`
      : `UPDATE ${table} AS t SET ${cols.map((k) => k + '=v.' + k).join(',')} FROM ${source}`;
  const start = d.op === 'INSERT' ? 1 : 2;
  const params = [d.pk, d.after_diff];
  if (start === 2) params.unshift(d.before_diff);
  return {
    table: d.table_name,
    params,
    replayMutation: true,
    revertPk: d.pk,
    sql: `${undo}
    WHERE to_jsonb(t.*) @> $${start}::jsonb AND NOT EXISTS (
      SELECT 1 FROM jsonb_each($${start}::jsonb || $${start + 1}::jsonb) j
      WHERE to_jsonb(t.*)->j.key IS DISTINCT FROM j.value) RETURNING 1`,
  };
}
// Keep each value as its original JSON text (including bigint and decimal
// literals). Only the top-level column names participate in a rename.
function translatedImage(column: string) {
  return `CASE WHEN ${column} IS NOT NULL THEN
    (SELECT coalesce(json_object_agg(key,value::text),'{}')::text FROM jsonb_each(${column})) END`;
}

function replayNames(later: Awaited<ReturnType<typeof historyRenames>>) {
  type Rename = Pick<(typeof later)[number], 'table_name' | 'column_name' | 'prior'>;
  const path: Rename[] = [...later];
  function current(table: string, column?: string) {
    for (const r of path) {
      if (!r.column_name && r.prior === table) table = r.table_name;
      else if (r.column_name && r.table_name === table && r.prior === column) column = r.column_name;
    }
    return { table, column };
  }
  function delta(d: Delta) {
    if (!later.length) return inverse(d);
    function translate(image: string | null) {
      if (image === null) return null;
      const fields = Object.entries(JSON.parse(image)).map(([key, value]) =>
        JSON.stringify(current(d.table_name, key).column) + ':' + value);
      return '{' + fields.join(',') + '}';
    }
    return inverse({ ...d, table_name: current(d.table_name).table, pk: translate(d.pk)!,
      before_diff: translate(d.before_diff), after_diff: translate(d.after_diff) });
  }
  function refactor({ table, undo }: SchemaChange): Statement {
    const name = current(table, 'column' in undo ? undo.column : undefined);
    // Earlier statements used the pre-rename name. Trace through the original
    // operation and the undo just planned, retaining any intervening renames.
    if (undo.kind === 'rename_table') {
      path.unshift({ table_name: table, column_name: null, prior: undo.to });
      path.push({ table_name: undo.to, column_name: null, prior: name.table });
    } else if (undo.kind === 'rename_column') {
      path.unshift({ table_name: table, column_name: undo.column, prior: undo.to });
      path.push({ table_name: name.table, column_name: undo.to, prior: name.column! });
    }
    return { table: name.table, refactor: 'column' in undo ? { ...undo, column: name.column! } : undo,
      ddl: true, instrument: true, sql: 'ALTER TABLE ' + quote(name.table) + ' /* schema revert */' };
  }
  return { delta, refactor };
}

function checkRevertAuthor(author: string | null, p: Principal, gate: Gate) {
  check(author === p.user.id || gate.role === 'owner' || gate.admin, 403,
    'Only the commit author, a circle owner or a workspace admin can revert it');
}
type SchemaMetadata = { operations: SchemaChange[]; other_ddl: boolean };
async function revertPlan(q: Query, c: Circle, target: string, p: Principal, access: Gate) {
  // Serialize reverts of this target before touching data rows. The lock is compatible with
  // foreign key checks by other commits. Read for a later revert after any lock wait.
  const meta = found(
    (
      await q<{ message: string; truncated: boolean; compacted_at: Date | null; redacted_at: Date | null; author_user_id: string | null; sql_text: string; seq: number | string; schema_changes: SchemaMetadata | null }>(
        'SELECT message,truncated,compacted_at,redacted_at,author_user_id,sql_text,seq,schema_changes FROM commits WHERE circle_id=$1 AND id=$2 FOR NO KEY UPDATE',
        [c.id, target],
      )
    )[0],
  );
  checkRevertAuthor(meta.author_user_id, p, access);
  if (meta.redacted_at) throw new Problem(409, 'History redacted', { code: 'history_redacted' });
  if (meta.compacted_at) throw new Problem(409, compactedReason, { code: 'history_compacted' });
  const [later] = await q<{ id: string }>(
    'SELECT id FROM commits WHERE circle_id=$1 AND reverts_commit_id=$2 AND seq>$3 ORDER BY seq LIMIT 1',
    [c.id, target, meta.seq],
  );
  if (later) throw new Problem(409, 'This commit has already been reverted', { code: 'already_reverted', reverted_by: later.id });
  check(!meta.truncated, 409, 'Cannot revert a truncated commit');
  const laterRenames = await historyRenames(q, c.id, meta.seq);
  const names = replayNames(laterRenames);
  const images = ['pk', 'before_diff', 'after_diff'].map(key =>
    laterRenames.length ? translatedImage(key) + ' AS ' + key : key + '::text');
  const changes = await q<Delta>(
    `SELECT table_name,op,${images}
    FROM commit_changes WHERE circle_id=$1 AND commit_id=$2 ORDER BY id DESC`,
    [c.id, target],
  );
  const operations = meta.schema_changes?.operations ?? [];
  check(changes.length || operations.length, 409, 'Cannot revert this commit because it has no recorded row changes or schema refactors');
  const statements: Statement[] = [];
  let undone = 0;
  for (const change of [...operations].reverse()) {
    // Relax newly added constraints before restoring legacy rows that may violate a NOT VALID check or FK.
    const relaxFirst = change.undo.kind === 'drop_constraint' || change.undo.kind === 'drop_not_null';
    if (relaxFirst) statements.push(names.refactor(change));
    while (changes.length - undone > change.at) statements.push(names.delta(changes[undone++]));
    if (!relaxFirst) statements.push(names.refactor(change));
  }
  statements.push(...changes.slice(undone).map(names.delta));
  return {
    author: meta.author_user_id,
    schema: meta.schema_changes?.other_ddl ?? hasSchemaStatements(meta.sql_text),
    message: `Revert ${target.slice(0, 8)}: ${findSecret(meta.message) ? '[redacted]' : meta.message}`,
    statements,
  };
}
export const RETURNING_ROWS = 500;
export const RETURNING_BYTES = 32768;
const COLUMN_BYTES = 8192;

const marker = (bytes: number) => ({ $truncated_bytes: bytes });
const isMarker = (value: unknown) =>
  typeof value === 'object' && value !== null && '$truncated_bytes' in value;

function boundedColumn(value: string, cellBytes = COLUMN_BYTES) {
  const size = `octet_length(${value}::text)`;
  return `CASE WHEN ${size} > ${cellBytes}
    THEN json_build_object('$truncated_bytes', ${size}) ELSE ${value} END`;
}

function boundedObject(source: string, visibleOnly = false, cellBytes = COLUMN_BYTES) {
  return `coalesce((SELECT json_object_agg(key, ${boundedColumn('value', cellBytes)} ORDER BY position)
    FROM json_each(${source}) WITH ORDINALITY AS col(key, value, position)${visibleOnly ? " WHERE left(lower(key),11)<>'__sc_trash_'" : ''}), '{}'::json)`;
}

export function boundRow(row: Record<string, unknown>, ceiling: number) {
  let bytes = jsonBytes(row);
  const truncated = Object.values(row).some(isMarker);
  if (bytes <= ceiling) return { row, bytes, truncated };

  const keys = Object.keys(row);
  const identifying = new Set([keys[0], 'id', 'key', 'slug', 'name']);
  const columns = keys.map((key) => ({ key, size: jsonBytes(row[key]) }))
    .sort((a, b) => b.size - a.size);
  let count = keys.length;
  for (const preserve of [false, true]) {
    const candidates = columns.filter(({ key }) => identifying.has(key) === preserve);
    for (const { key, size } of candidates) {
      if (bytes <= ceiling) break;
      const replacement = marker(size);
      const savings = size - jsonBytes(replacement);
      if (savings <= 0 || isMarker(row[key])) continue;
      row[key] = replacement;
      bytes -= savings;
    }
    // Column names and markers can themselves exceed the ceiling.
    for (const { key } of candidates) {
      if (bytes <= ceiling) break;
      bytes -= jsonBytes(key) + 1 + jsonBytes(row[key]) + Number(count > 1);
      count--;
      delete row[key];
    }
  }
  return { row, bytes, truncated: true };
}

async function boundRows(
  q: Query,
  sql: string,
  params: unknown[] | undefined,
  { rows: rowBudget = RETURNING_ROWS, bytes: byteBudget = RETURNING_BYTES, returning = false, cellBytes }:
    { rows?: number; bytes?: number; returning?: boolean; cellBytes?: number } = {},
) {
  // A data-modifying WITH always runs to completion. Count it separately from the bounded sample.
  const prefix = returning ? `WITH sc_returning AS (${sql}) ` : '';
  const source = returning ? 'sc_returning' : `(${sql})`;
  const total = returning ? ', (SELECT count(*) FROM sc_returning)::float8 AS total' : '';
  const out = await q<{ payload: string | null; total?: number }>(
    `${prefix}SELECT CASE WHEN seq = 1 OR (seq <= ${rowBudget} AND
      sum(octet_length(payload)) OVER (ORDER BY seq ROWS UNBOUNDED PRECEDING) <= ${byteBudget})
      THEN payload END AS payload${total}
    FROM (
      SELECT row_number() OVER () AS seq, ${boundedObject('row_to_json(r.*)', false, cellBytes)}::text AS payload
      FROM (SELECT * FROM ${source} AS sampled LIMIT ${Math.max(1, rowBudget) + 1}) AS r
    ) AS bounded ORDER BY seq`,
    params,
  );
  const rows: unknown[] = [];
  let bytes = 0;
  let clippedBytes = false;
  for (const { payload } of out) {
    if (payload === null) break;
    // Preserve the existing first-match behavior for RETURNING even after an earlier statement
    // spends the shared budget, while keeping each individual row bounded.
    const ceiling = Math.min(RETURNING_BYTES, rows.length === 0 && byteBudget < 4
      ? RETURNING_BYTES - 2 : byteBudget - bytes - (rows.length ? 1 : 2));
    if (ceiling < 2) {
      clippedBytes = true;
      break;
    }
    const bounded = boundRow(parseExact(payload), ceiling);
    bytes += bounded.bytes + (rows.length ? 1 : 2);
    rows.push(bounded.row);
    clippedBytes ||= bounded.truncated;
  }
  const row_count = returning ? Number(out[0]?.total ?? 0) : out.length;
  const truncated_by = clippedBytes || (rows.length < row_count && rows.length < Math.max(1, rowBudget))
    ? 'bytes' as const
    : rows.length < row_count ? 'rows' as const : undefined;
  return {
    rows, bytes, row_count, truncated: truncated_by !== undefined,
    ...(truncated_by ? { truncated_by, returned: rows.length } : {}),
  };
}
type Returned = Omit<Awaited<ReturnType<typeof boundRows>>, 'bytes'> & { statement: number };
type Gate = {
  archived_at: Circle['archived_at'];
  head: number | string;
  head_commit_id: string | null;
  allow_agent_ddl: boolean;
  role: Circle['role'] | null;
  admin: boolean;
};
type Written = {
  commit_id: string;
  head: number;
  parent_commit_id: string | null;
  tables_touched: string[];
  row_changes_count: number;
  truncated: boolean;
  reverts_commit_id: string | null;
  returning?: Returned[];
  schema_not_reverted?: true;
  note?: string;
  revertable?: false;
  warning?: string;
};
type Skipped = {
  skipped: true;
  commit_id: null;
  head: number;
  head_commit_id: string | null;
  returning: Returned[];
};
// Check once to fail fast, then under the circle row lock before deciding whether to advance the head.
// DDL and shared-executor writes also recheck after taking the schema lock.
async function gate(q: Query, c: Circle, p: Principal, expected?: ExpectedHead, ddl?: Statement, reverting = false) {
  check(!p.agent || canWriteCircle(p.agent, c), 403, 'Write scope required');
  const state = found((await q<Gate>(gateSql, [c.id, p.user.id]))[0]);
  check(state.role === 'owner' || state.role === 'editor' || (reverting && state.admin && state.role), 403, 'Write access required');
  requireActiveCircle(state.archived_at);
  const head = Number(state.head);
  if (typeof expected === 'number' && expected > head)
    throw new Problem(409, `expected_head ${expected} is ahead of the circle's current head ${head}; did an earlier commit fail?`, {
      code: 'head_ahead',
      head,
      head_commit_id: state.head_commit_id,
      expected_head: expected,
    });
  const current = typeof expected === 'number' ? head : state.head_commit_id;
  const expectedValue = typeof expected === 'string' ? expected.toLowerCase() : expected;
  if (expectedValue !== undefined && expectedValue !== current) {
    const [prior] = typeof expected === 'string'
      ? await q<{ seq: number | string }>('SELECT seq FROM commits WHERE circle_id=$1 AND id=$2', [c.id, expectedValue])
      : [];
    const cursor = typeof expected === 'number' ? expected : Number(prior?.seq ?? 0);
    throw new Problem(409, 'Head changed. Review history and retry.', {
      code: 'head_conflict',
      head,
      head_commit_id: state.head_commit_id,
      expected_head: expected,
      commits_since: Math.max(0, head - cursor),
    });
  }
  if (p.agent && ddl && !state.allow_agent_ddl) throw schemaLocked(ddl);
  return { ...state, head };
}
const gateSql = `SELECT c.head_commit_id,c.allow_agent_ddl,c.archived_at,coalesce(h.seq,0) AS head,
  (SELECT m.role FROM circle_members m JOIN workspace_members w ON w.workspace_id=c.workspace_id AND w.user_id=m.user_id
    WHERE m.circle_id=c.id AND m.user_id=$2) AS role
  ,EXISTS (SELECT 1 FROM workspace_members w WHERE w.workspace_id=c.workspace_id AND w.user_id=$2 AND w.role IN ('owner','admin')) AS admin
  FROM circles c LEFT JOIN commits h ON h.id=c.head_commit_id WHERE c.id=$1`;
type PreviewStatement = { statement: number; row_count: number };
type PreviewSchema = { statement: number; table: string };
type PreviewResult = {
  dry_run: true; head: number; warning?: string; statements: PreviewStatement[]; schema_changes: PreviewSchema[];
} & ({ would_commit: true } | { would_commit: false; skipped: true });
// Escape the transaction so the database rolls back even on successful validation.
export class CommitPreview extends Error {
  readonly result: PreviewResult;
  constructor(result: PreviewResult) {
    super('Commit dry run completed');
    this.result = result;
  }
}

// sql is one batch, with params only for a single statement. statements binds params per entry, so each
// entry must hold exactly one statement to keep its placeholders unambiguous.
function commitStatements({ sql, params, statements: entries }: z.infer<typeof commit>, dryRun: boolean): Statement[] {
  if (!entries) {
    check(sql !== undefined, 400, 'Supply sql or statements');
    const statements: Statement[] = guardCommit(sql, dryRun);
    if (params?.length) {
      check(statements.length === 1, 400, 'Commit params require a single SQL statement. Use statements to bind params per statement.');
      statements[0].params = params;
    }
    return statements;
  }
  check(sql === undefined && params === undefined, 400, 'Use sql with optional params, or statements, not both');
  const statements = entries.map((entry, index): Statement => {
    try {
      const guarded = guardCommit(entry.sql);
      check(guarded.length === 1, 400, 'Each statements entry must hold one SQL statement. Split it into separate entries.');
      check(entry.expect_rows === undefined || !guarded[0].ddl, 400, 'expect_rows requires INSERT, UPDATE or DELETE');
      return { ...guarded[0], params: entry.params, expect_rows: entry.expect_rows };
    } catch (error) {
      if (error instanceof Problem) error.details.statement = index;
      throw error;
    }
  });
  const received = statements.filter((s) => !/^COMMENT\b/i.test(s.sql)).length;
  if (received > 50)
    throw new Problem(400, `Supply up to 50 SQL statements (COMMENT ON statements do not count, up to 250 in total); received ${received}`,
      { limit: 50, received });
  return statements;
}

type CommitResult = (Written | Skipped) & { idempotent_replay?: true };

function requestHash(input: z.infer<typeof commit>) {
  const { sql, params, statements, message, expected_head, allow_protected, allow_irreversible } = input;
  // Preserve statement and parameter order, but ignore object key order in JSON parameters.
  return hash(JSON.stringify({
    sql: sql?.trim(), params: params ?? [], message,
    statements: statements?.map(s => ({ sql: s.sql.trim(), params: s.params ?? [], expect_rows: s.expect_rows })),
    expected_head: typeof expected_head === 'string' ? expected_head.toLowerCase() : expected_head,
    allow_protected: !!allow_protected, allow_irreversible: !!allow_irreversible,
  }, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value));
}

export async function write(
  q: Query, c: Circle, p: Principal, input: z.infer<typeof commit> | string,
  attribution = '', irreversibleGuard: IrreversibleCommitGuard = 'enforce',
  checkGrowth?: () => Promise<void>,
): Promise<CommitResult> {
  await q("SET LOCAL statement_timeout = '5000ms'");
  // Previews always execute, roll back and leave the key available for the real commit.
  if (typeof input === 'string' || !input.idempotency_key || input.dry_run)
    return executeBatch(q, c, p, input, attribution, irreversibleGuard, checkGrowth);
  const actor = p.agent ? 'agent:' + p.agent.id : 'user:' + p.user.id;
  const key = [c.id, actor, input.idempotency_key];
  const digest = await requestHash(input);
  await q("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ['idem:' + key.join(':')]);
  // A separate statement after the lock observes the winning transaction at READ COMMITTED.
  const [prior] = await q<{ request_hash: string; response_json: CommitResult }>(
    'SELECT request_hash,response_json FROM public.commit_idempotency WHERE circle_id=$1 AND actor_key=$2 AND idempotency_key=$3', key);
  if (prior) {
    await gate(q, c, p); // Check live permissions, but the original expected_head may now be stale.
    if (prior.request_hash !== digest)
      throw new Problem(409, 'This idempotency key was used for a different request.', { code: 'idempotency_conflict' });
    return { ...prior.response_json, idempotent_replay: true };
  }
  const result = await executeBatch(q, c, p, input, attribution, irreversibleGuard, checkGrowth);
  await q(`INSERT INTO public.commit_idempotency(circle_id,actor_key,idempotency_key,request_hash,response_json)
    VALUES($1,$2,$3,$4,$5::jsonb)`, [...key, digest, JSON.stringify(result)]);
  await q(`DELETE FROM public.commit_idempotency WHERE ctid IN (
    SELECT ctid FROM public.commit_idempotency WHERE created_at < now() - interval '7 days'
    ORDER BY created_at LIMIT 50)`);
  return result;
}

// Concurrency: row changes from many agents run in parallel under Postgres row locks (claim with
// UPDATE ... WHERE claimed_by IS NULL RETURNING *, or a FOR UPDATE SKIP LOCKED subquery). Only the
// final head move takes the circle row lock, so the history stays one linear chain without
// circle-wide 409s. With expected_head the head is compared under that same lock, so a commit that
// landed in between is still a 409. Nothing holds the circle lock while waiting on user rows, so
// claims and head moves cannot deadlock. Schema changes (they rebuild triggers and read views) and
// shared-executor circles (they GRANT on the schema) are serialized per circle with an advisory lock.
async function executeBatch(
  q: Query,
  c: Circle,
  p: Principal,
  input: z.infer<typeof commit> | string,
  attribution = '',
  irreversibleGuard: IrreversibleCommitGuard = 'enforce',
  checkGrowth?: () => Promise<void>,
): Promise<Written | Skipped> {
  const expected = typeof input === 'string' ? undefined : input.expected_head;
  const dryRun = typeof input !== 'string' && input.dry_run === true;
  const reverting = typeof input === 'string';
  const initial = await gate(q, c, p, expected, undefined, reverting);
  let access = initial;
  if (reverting) await lockSchema(q, c.id);
  const revert = reverting ? await revertPlan(q, c, input, p, initial) : null;
  const { message, statements }: { message: string; statements: Statement[] } = typeof input === 'string'
    ? found(revert)
    : { message: input.message, statements: commitStatements(input, dryRun) };
  // Inspect every normalized statement, after replay lookup and before any user SQL.
  // Recovery can itself write audit history or reinsert rows.
  if (checkGrowth && !dryRun && !reverting && statements.some(s => !/^(DELETE|DROP)\b/i.test(s.sql)))
    await checkGrowth();
  const indexErrors = dryRun || (typeof input !== 'string' && input.statements !== undefined);
  const ddl = statements.find((s) => s.ddl);
  if (ddl && indexErrors) ddl.index = statements.indexOf(ddl);
  const sharedPreview = dryRun && !ddl && !c.shared_executor && !await stampsPending(q, c);
  if (ddl || c.shared_executor || dryRun) {
    // A preview on a dedicated executor shares this lock with other previews while excluding schema changes.
    if (!reverting) await lockSchema(q, c.id, sharedPreview);
    // Re-read after waiting so a commit or settings change that landed meanwhile is seen before DDL runs.
    const current = await gate(q, c, p, expected, ddl, reverting);
    access = current;
    if (revert) checkRevertAuthor(revert.author, p, current);
  }
  await reconcileStamps(q, c);
  if (dryRun) {
    // PostgreSQL does not roll back calls to nextval on existing sequences. An existing default
    // can reach a sequence indirectly through a write or a foreign-key action in this circle.
    const [sequenceDefault] = await q(
      `SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
       JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
       LEFT JOIN pg_attrdef d ON d.adrelid=t.oid AND d.adnum=a.attnum
       WHERE n.nspname=$1 AND t.relkind='r' AND (a.attidentity<>'' OR EXISTS (
         SELECT 1 FROM pg_depend dep JOIN pg_class s ON s.oid=dep.refobjid AND s.relkind='S'
         WHERE dep.classid='pg_attrdef'::regclass AND dep.objid=d.oid AND dep.refclassid='pg_class'::regclass
       )) LIMIT 1`, [c.schema_name],
    );
    if (sequenceDefault)
      throw new Problem(400, 'Dry runs are unavailable with sequence-backed columns in this circle.', {
        code: 'dry_run_sequence',
      });
  }
  const mayBeNoOp = ddl && statements.every((s) => s.ddl) &&
    statements.some((s) => s.refactor || /^COMMENT\b|\bIF NOT EXISTS\b/i.test(s.sql));
  const schemaBefore = mayBeNoOp ? await schemaFingerprint(q, c.schema_name) : null;
  const id = await insertCommit(q, c.id, p, {
    message,
    // Placeholders stay as $1. Param values are never recorded here.
    sqlText: typeof input !== 'string' && input.sql !== undefined ? input.sql.trim() : statements.map((s) => s.sql).join(';\n'),
    reverts: typeof input === 'string' ? input : null,
    tablesTouched: [...new Set(statements.map((s) => s.table))],
    attribution,
  });
  const { schema, executeAs } = await beginExecution(q, c, p, id);
  const isAdmin = (state: Gate) => (state.role === 'owner' || state.admin) && (!p.agent || p.agent.scopes.includes('admin'));
  const circleAdmin = isAdmin(access);
  const allowProtected = !reverting && input.allow_protected === true;
  await q(
    "SELECT set_config('app.circle_admin',$1,true),set_config('app.replaying',$2,true),set_config('app.replay_table','',true)" +
      ",set_config('app.allow_protected',$3,true),set_config('app.commit_destructive','no',true)" +
      (reverting ? ",set_config('app.refresh_keys','[]',true)" : ''),
    [circleAdmin ? 'yes' : 'no', reverting ? 'yes' : 'no', allowProtected ? 'yes' : 'no'],
  );
  const schemaChanges: SchemaMetadata = { operations: [], other_ddl: statements.some(s => s.ddl && !s.refactor) };
  if (!reverting && statements.some(s => s.refactor) && !dryRun) await purgeExpiredTrash(q, c);
  let rowsLeft = RETURNING_ROWS,
    bytesLeft = RETURNING_BYTES;
  const returning: Returned[] = [];
  const preview: PreviewStatement[] = [];
  for (const [index, s] of statements.entries()) {
    let count = 0;
    try {
      if (s.refactor) {
        await executeAs(undefined);
        if (s.refactor.kind === 'drop_trigger')
          check(circleAdmin, 403, 'Only circle owners or workspace admins can drop guarded triggers. Agents need admin scope.');
        const change = await applyRefactor(q, c, async (sql) => {
          await executeAs('raw');
          await q(sql, s.params);
          await executeAs(undefined);
        }, id, s.table, s.refactor, reverting);
        if (!change) {
          if (dryRun) preview.push({ statement: index, row_count: 0 });
          continue;
        }
        const [{ row_changes_count }] = await q<{ row_changes_count: number }>(
          'SELECT row_changes_count FROM commits WHERE id=$1', [id],
        );
        schemaChanges.operations.push({ ...change, action: s.refactor.kind, at: Number(row_changes_count) });
      } else if (s.createView) {
        await executeAs(undefined);
        // PostgreSQL has no CREATE VIEW IF NOT EXISTS. The circle's schema lock serializes this check.
        if (!s.createView.ifNotExists || !await relation(q, c.schema_name, s.table)) {
          await executeAs('raw');
          await q(`CREATE VIEW ${schema}.${quote(s.table)} WITH (security_barrier=true) AS ${s.createView.select}`, s.params);
          await executeAs(undefined);
          await validateViewDependencies(q, c.schema_name, s.table);
        }
      } else if (s.returning) {
        await executeAs('visible');
        // Share the remaining budget across statements, with one row guaranteed for each match.
        const { bytes, ...sample } = await boundRows(q, s.sql, s.params, {
          rows: rowsLeft,
          bytes: bytesLeft,
          returning: true,
        });
        rowsLeft = Math.max(0, rowsLeft - sample.rows.length);
        bytesLeft = Math.max(0, bytesLeft - bytes);
        returning.push({ statement: index, ...sample });
        count = sample.row_count;
      } else {
        const pk = s.revertPk;
        await executeAs(!s.ddl && pk === undefined ? 'visible' : 'raw');
        if (s.replayMutation) await q("SELECT set_config('app.replay_table',$1,true)", [s.table]);
        const rows = await q(s.sql, s.params, (n) => { count = n; }).catch((error) => {
          if (pk !== undefined && error?.code === '23505') throw revertConflict(s.table, pk);
          throw error;
        });
        if (s.replayMutation) await q("SELECT set_config('app.replay_table',$1,true)", ['']);
        if (pk !== undefined && rows.length !== 1) throw revertConflict(s.table, pk);
      }
      const expectedRows = s.expect_rows;
      if (expectedRows !== undefined && (typeof expectedRows === 'number' ? count !== expectedRows :
        count < (expectedRows.min ?? 0) || count > (expectedRows.max ?? Infinity)))
        throw new Problem(409, 'Statement affected an unexpected number of rows.', {
          code: 'precondition_failed', statement: index, actual_rows: count, expect_rows: expectedRows, rolled_back: true,
        });
      if (s.instrument) {
        await executeAs(undefined);
        if (!s.refactor && /^ALTER TABLE /i.test(s.sql)) await syncAddedColumns(q, c, s.table);
        await q('SELECT public.sc_instrument($1)', [c.id]);
      }
    } catch (error) {
      if (indexErrors) {
        if (error instanceof Problem) error.details.statement = index;
        else if (dryRun) {
          const mapped = sqlError(error);
          if (mapped) throw new Problem(mapped.status, mapped.error, { ...mapped, rolled_back: true, statement: index });
        } else if (error instanceof Error) Object.assign(error, { statement: index }); // Keep the raw error so REST still maps its sqlstate.
      }
      if (reverting && s.refactor) {
        const mapped = sqlError(error);
        if (mapped && !mapped.retryable) throw new Problem(409, 'Schema revert conflict: ' + mapped.error, { code: 'revert_conflict' });
      }
      throw error;
    }
    if (dryRun) preview.push({ statement: index, row_count: count });
  }
  await executeAs(undefined);
  if (reverting) {
    await q("SELECT set_config('app.replaying','no',true)");
    // A revert can restore several children in a different order from the
    // original statement. Refresh once per affected key after inverse checks.
    const groups = await q<{ table_name: string; column_name: string; keys: unknown[] }>(
      `SELECT item->>'table' AS table_name, item->>'column' AS column_name,
        jsonb_agg(DISTINCT item->'key') AS keys
       FROM jsonb_array_elements(current_setting('app.refresh_keys')::jsonb) item
       GROUP BY 1,2`,
    );
    for (const { table_name, column_name, keys } of groups) {
      const fk = quote(column_name);
      const child = schema + '.' + quote(table_name);
      await q("SELECT set_config('app.refreshing_latest','yes',true)");
      await executeAs('raw');
      // A no-op UPDATE fires the same sync logic without adding an audit delta.
      await q(`UPDATE ${child} SET ${fk}=${fk} WHERE ctid IN (
        SELECT (SELECT ctid FROM ${child} WHERE ${fk}=k.${fk} LIMIT 1)
        FROM jsonb_populate_recordset(NULL::${child},$1::jsonb) k)`,
        [JSON.stringify(keys.map(key => ({ [column_name]: key })))]);
      await executeAs(undefined);
      await q("SELECT set_config('app.refreshing_latest','no',true)");
    }
  }
  if (schemaChanges.operations.length)
    await q('UPDATE commits SET schema_changes=$1::jsonb WHERE id=$2', [JSON.stringify(schemaChanges), id]);
  if (c.shared_executor) await q(`REVOKE ALL ON SCHEMA ${schema} FROM ${shared}`);
  // Read the gate in a separate statement so its snapshot includes changes made while waiting.
  await q('SELECT id FROM circles WHERE id=$1 FOR NO KEY UPDATE', [c.id]);
  const current = await gate(q, c, p, expected, ddl, reverting);
  const { head, head_commit_id } = current;
  if (revert) checkRevertAuthor(revert.author, p, current);
  if (circleAdmin && (allowProtected || statements.some(s => s.refactor?.kind === 'drop_trigger')))
    check(isAdmin(current), 403, 'Admin access changed during this commit');
  let skipped = false;
  let warning: string | undefined;
  if (!reverting) {
    const [{ row_changes_count, truncated, destructive }] = await q<{
      row_changes_count: number; truncated: boolean; destructive: string;
    }>("SELECT row_changes_count,truncated,current_setting('app.commit_destructive',true) AS destructive FROM commits WHERE id=$1", [id]);
    if (truncated && destructive === 'yes' && !input.allow_irreversible) {
      const reason = `${row_changes_count} row changes including updates or deletes exceeded the 500-row audit capture limit. This commit cannot be reverted.`;
      if (irreversibleGuard === 'enforce')
        throw new Problem(409, reason + ' Split the batch or pass allow_irreversible: true.', {
          code: 'irreversible_commit', row_changes_count, capture_limit: 500,
        });
      warning = reason + ' Enforcement will soon require allow_irreversible: true.';
    }
    skipped = Number(row_changes_count) === 0 &&
      (!ddl || (schemaBefore !== null && schemaBefore === await schemaFingerprint(q, c.schema_name)));
  }
  if (skipped) {
    await q('DELETE FROM commits WHERE id=$1', [id]);
    await q("SELECT set_config('app.history_delta','',true)");
  }
  const out = skipped ? null : await advanceHead(q, c.id, id, head_commit_id);
  if (dryRun) {
    // Surface deferred constraints just as COMMIT would, while the head and user rows are still locked.
    await q('SET CONSTRAINTS ALL IMMEDIATE');
    throw new CommitPreview({
      dry_run: true, head, statements: preview, ...(warning && { warning }),
      ...(skipped ? { would_commit: false, skipped: true } : { would_commit: true }),
      schema_changes: skipped ? [] : statements.flatMap((s, statement) => s.ddl ? [{ statement, table: s.table }] : []),
    });
  }
  if (!out) return { skipped: true, commit_id: null, head, head_commit_id, returning };
  if (warning) out.warning = warning;
  // returning is only present when a statement used RETURNING, so older callers see the same shape.
  if (returning.length) out.returning = returning;
  if (revert?.schema) {
    out.schema_not_reverted = true;
    out.note = 'Row changes were reverted. DDL and schema changes remain in place.';
  }
  return out;
}

async function schemaFingerprint(q: Query, schema: string) {
  const [state] = await q<{ fingerprint: string }>(
    `SELECT coalesce(jsonb_agg(jsonb_build_array(c.oid,c.relname,c.relkind,
      obj_description(c.oid,'pg_class'),
      (SELECT jsonb_agg(pg_get_triggerdef(t.oid) ORDER BY t.tgname) FROM pg_trigger t
       WHERE t.tgrelid=c.oid AND NOT t.tgisinternal),
      (SELECT jsonb_agg(jsonb_build_array(k.conname,k.convalidated,pg_get_constraintdef(k.oid)) ORDER BY k.conname)
       FROM pg_constraint k WHERE k.conrelid=c.oid),
      CASE WHEN c.relkind='v' THEN pg_get_viewdef(c.oid) END,
      (SELECT jsonb_agg(jsonb_build_array(a.attname,a.atttypid,a.atttypmod,a.attnotnull,
        col_description(c.oid,a.attnum),pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
       WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped)
    ) ORDER BY c.oid)::text,'[]') AS fingerprint
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1`,
    [schema],
  );
  return state.fingerprint;
}

type CommitMetadata = {
  message: string;
  sqlText: string;
  tablesTouched: string[];
  reverts?: string | null;
  attribution?: string;
};

async function insertCommit(q: Query, circleId: string, p: Principal, meta: CommitMetadata) {
  assertNoSecrets(p.agent?.label, meta.attribution);
  const id = crypto.randomUUID();
  // Keep history accounting local until the head lock, including per-row audit writes.
  await q("SELECT set_config('app.history_delta','0',true)");
  // A rolled-back preview can consume a temporary sequence value. advanceHead assigns the gap-free public head.
  // parent_commit_id and created_at are set when the head moves, so history order matches the chain.
  await q(
    `INSERT INTO commits(id,circle_id,parent_commit_id,author_user_id,author_email,author_agent_label,author_token_id,
    message,sql_text,reverts_commit_id,tables_touched,created_at,seq)
    VALUES($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp(),nextval('public.sc_commit_seq_tmp'))`,
    [
      id,
      circleId,
      p.user.id,
      p.user.email,
      p.agent ? p.agent.label + (meta.attribution ? ' (' + meta.attribution + ')' : '') : null,
      p.agent?.id ?? null,
      meta.message,
      meta.sqlText,
      meta.reverts ?? null,
      meta.tablesTouched,
    ],
  );
  return id;
}

// The caller holds FOR NO KEY UPDATE on the circle and has read its current head under that lock.
async function advanceHead(q: Query, circleId: string, id: string, head_commit_id: string | null): Promise<Written> {
  const done = found(
    (
      await q<Omit<Written, 'head'> & { head: number | string }>(
        `UPDATE commits SET parent_commit_id=$2,created_at=clock_timestamp(),
          seq=(SELECT CASE WHEN coalesce(max(seq),0) > 0 THEN max(seq) + 1 ELSE 1 END FROM commits WHERE circle_id=$3)
        WHERE id=$1
        RETURNING id AS commit_id,parent_commit_id,seq AS head,tables_touched,row_changes_count,truncated,reverts_commit_id`,
        [id, head_commit_id, circleId],
      )
    )[0],
  );
  await q(`UPDATE circles SET head_commit_id=$1,
    history_bytes=history_bytes+current_setting('app.history_delta')::bigint WHERE id=$2`, [id, circleId]);
  await q("SELECT set_config('app.history_delta','',true)");
  recordHead(q, circleId, { head: Number(done.head), head_commit_id: id, tables_touched: done.tables_touched });
  return { ...done, head: Number(done.head), ...(done.truncated && { revertable: false as const }) };
}

// Call in circle ID order when recording an operation in multiple circles.
export async function recordMetaCommit(q: Query, circleId: string, p: Principal, meta: CommitMetadata) {
  await q('SELECT id FROM circles WHERE id=$1 FOR NO KEY UPDATE', [circleId]);
  const { head_commit_id } = found((await q<{ head_commit_id: string | null }>(
    'SELECT head_commit_id FROM circles WHERE id=$1', [circleId],
  ))[0]);
  const id = await insertCommit(q, circleId, p, meta);
  return advanceHead(q, circleId, id, head_commit_id);
}

async function beginExecution(q: Query, c: Circle, p: Principal, commitId: string) {
  // Both write and restoreTrashItem already armed the transaction-local timeout.
  await identify(q, p, { circleId: c.id, commitId });
  const schema = quote(c.schema_name);
  // Uncommitted GRANTs are invisible to concurrent sessions. On failure the
  // whole transaction (including the GRANT) is rolled back.
  if (c.shared_executor) await q(`GRANT USAGE,CREATE ON SCHEMA ${schema} TO ${shared}`);
  let active: 'raw' | 'visible' | undefined;
  const executeAs = async (mode: typeof active) => {
    if (mode === active) return;
    if (active) await leave(q);
    if (mode) await enter(q, c.shared_executor ? shared : c.role_name, c.schema_name, mode === 'visible');
    active = mode;
  };
  return { schema, executeAs };
}

type RestoredItem = { id: string; kind: 'table' | 'column'; original_table: string; original_column: string | null };
// Restore one circle_trash item as a dedicated audited commit, reusing applyRefactor's checks and
// serialization so it behaves exactly like a history revert of the original drop.
export async function restoreTrashItem(
  q: Query, c: Circle, p: Principal, trashId: string,
): Promise<{ commit: Written; restored: RestoredItem }> {
  await q("SET LOCAL statement_timeout = '5000ms'");
  await gate(q, c, p, undefined, undefined, false);
  await lockSchema(q, c.id);
  await lockActiveCircle(q, c.id);
  await gate(q, c, p, undefined, undefined, false);
  const [item] = await q<{ id: string; kind: 'table' | 'column'; original_table: string; current_table: string;
    original_column: string | null; expired: boolean; restored_at: string | null; purged_at: string | null }>(
    `SELECT id,kind,original_table,current_table,original_column,
       expires_at<=now() AS expired,restored_at,purged_at
     FROM circle_trash WHERE circle_id=$1 AND id=$2 FOR UPDATE`,
    [c.id, trashId],
  );
  check(item, 404, 'Trash item not found');
  check(!item.restored_at && !item.purged_at && !item.expired, 409, 'This trash item is no longer restorable');
  const label = item.kind === 'table'
    ? 'table ' + item.original_table
    : 'column ' + item.current_table + '.' + item.original_column;
  const message = 'Restore ' + label;
  // A legacy trash item can carry a credential-shaped table or column name that would otherwise
  // re-enter _commits via the restore message or the touched-tables metadata. Scan the restore
  // commit identifiers and message before any insertCommit write.
  assertNoSecrets(message, item.original_table, item.current_table, item.original_column);
  const commitId = await insertCommit(q, c.id, p, {
    message,
    sqlText: '-- restore trash ' + trashId,
    tablesTouched: [item.kind === 'table' ? item.original_table : item.current_table],
  });
  const { schema, executeAs } = await beginExecution(q, c, p, commitId);
  let change;
  try {
    change = await applyRefactor(q, c, async (sql: string) => {
      await executeAs('raw');
      await q(sql);
      await executeAs(undefined);
    }, commitId, item.kind === 'table' ? item.original_table : item.current_table,
      { kind: 'restore_trash', id: trashId }, false);
  } catch (error) {
    const mapped = sqlError(error);
    if (mapped?.sqlstate && RESTORE_CONFLICT_SQLSTATES.has(mapped.sqlstate))
      throw new Problem(409, 'Trash restore conflict: ' + mapped.error, { code: 'restore_conflict' });
    throw error;
  }
  check(change, 409, 'Trash item could not be restored');
  await executeAs(undefined);
  const [{ row_changes_count }] = await q<{ row_changes_count: number }>(
    'SELECT row_changes_count FROM commits WHERE id=$1', [commitId],
  );
  const schemaChanges: SchemaMetadata = {
    operations: [{ ...change, at: Number(row_changes_count) }],
    other_ddl: false,
  };
  await q('SELECT public.sc_instrument($1)', [c.id]);
  await q('UPDATE commits SET schema_changes=$1::jsonb WHERE id=$2', [JSON.stringify(schemaChanges), commitId]);
  if (c.shared_executor) await q(`REVOKE ALL ON SCHEMA ${schema} FROM ${shared}`);
  await q('SELECT id FROM circles WHERE id=$1 FOR NO KEY UPDATE', [c.id]);
  const final = await gate(q, c, p, undefined, undefined, false);
  const out = await advanceHead(q, c.id, commitId, final.head_commit_id);
  return {
    commit: out,
    restored: {
      id: item.id, kind: item.kind,
      original_table: item.original_table, original_column: item.original_column,
    },
  };
}

const RESTORE_CONFLICT_SQLSTATES = new Set([
  '42P07', // duplicate_table
  '42701', // duplicate_column
  '42710', // duplicate_object
  '42P01', // undefined_table
  '42703', // undefined_column
  '23502', // not_null_violation
  '23503', // foreign_key_violation
  '23505', // unique_violation
  '23514', // check_violation
  '2BP01', // dependent_objects_still_exist
]);

function revertConflict(table: string, pk: string) {
  return new Problem(409, 'Revert conflict: the row has changed', {
    code: 'revert_conflict',
    table,
    pk: parseExact(pk),
  });
}
