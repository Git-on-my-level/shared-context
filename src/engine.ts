import {
  check,
  found,
  Problem,
  type Circle,
  type Principal,
  type Query,
  type commit,
  type history,
} from './model.ts';
import { guardCommit, guardQuery } from './sql-guard.ts';
import type { z } from 'zod';

const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
const shared = 'shared_context_sql_exec';
const summary =
  'id,parent_commit_id,author_email,author_agent_label,message,tables_touched,row_changes_count,truncated,reverts_commit_id,created_at';

const EXACT_ROWS_LIMIT = 1000;
const commitsComment =
  'Read-only commit history (use the history tool). Columns: ' + summary.replaceAll(',', ', ');
type Described = {
  name: string;
  kind: string;
  approx_rows: number | null;
  definition?: string | null;
  columns: unknown[];
  comment: string | null;
};
// summary: table and view names, kinds and row counts only, small enough to list every circle on turn 1.
// full: adds columns, view definitions and comments, plus the five latest commits.
export async function describe(q: Query, c: Circle, detail: 'summary' | 'full' = 'full') {
  const tables = await q<Described>(
    `SELECT t.relname AS name,CASE t.relkind WHEN 'v' THEN 'view' ELSE 'table' END AS kind,
    coalesce(obj_description(t.oid,'pg_class'), CASE WHEN cp.id IS NOT NULL THEN 'Read-only cross-circle projection' END) AS comment,
    CASE WHEN t.relkind='v' AND t.relname<>'_commits' AND cp.id IS NULL THEN pg_get_viewdef(t.oid,true) END AS definition,
    greatest(0,t.reltuples,coalesce(max(s.n_live_tup),0))::bigint::float8 AS approx_rows,
    json_agg(json_strip_nulls(json_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),
      'nullable',NOT a.attnotnull,'pk',coalesce(a.attnum=ANY(p.conkey),false),
      'comment',col_description(t.oid,a.attnum))) ORDER BY a.attnum) AS columns
    FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
    LEFT JOIN pg_constraint p ON p.conrelid=t.oid AND p.contype='p'
    LEFT JOIN pg_stat_user_tables s ON s.relid=t.oid
    LEFT JOIN public.circle_projections cp ON cp.target_circle_id=$2 AND cp.view_name=t.relname
    WHERE n.nspname=$1 AND t.relkind IN ('r','v')
    GROUP BY t.oid,t.relname,t.relkind,t.reltuples,cp.id ORDER BY t.relname`,
    [c.schema_name, c.id],
  );
  // reltuples stays 0/-1 until ANALYZE and n_live_tup can lag, so count small tables exactly.
  // _commits is a view over the circle's own history, so it is counted too. Other views have no cheap
  // row estimate (reltuples is always 0 for them), so they report null rather than a misleading 0.
  for (const t of tables) if (t.kind === 'view' && t.name !== '_commits') t.approx_rows = null;
  const small = tables.filter(
    (t) => (t.kind === 'table' || t.name === '_commits') && Number(t.approx_rows) <= EXACT_ROWS_LIMIT,
  );
  if (small.length) {
    await q('SAVEPOINT describe_counts');
    try {
      await q("SET LOCAL statement_timeout = '1500ms'");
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
    } catch {
      await q('ROLLBACK TO SAVEPOINT describe_counts');
    } finally {
      await q('RELEASE SAVEPOINT describe_counts');
    }
  }
  for (const t of tables)
    if (t.name === '_commits') {
      // The view's shape is fixed, so describe it once in a comment instead of 10 column objects.
      t.columns = [];
      t.comment = commitsComment;
    }
  if (detail === 'summary')
    return { tables: tables.map(({ name, kind, approx_rows }) => ({ name, kind, approx_rows })) };
  // pg_get_viewdef qualifies names with the internal schema; agents query with search_path set to it.
  for (const t of tables)
    if (t.definition == null) delete t.definition;
    else t.definition = t.definition.replaceAll(quote(c.schema_name) + '.', '').replaceAll(c.schema_name + '.', '').trim();
  return { tables, commits: await log(q, c, { action: 'log', limit: 5 }) };
}
async function enter(q: Query, role: string, schema: string) {
  await q('SET LOCAL ROLE ' + quote(role));
  await q('SET LOCAL search_path = ' + quote(schema));
}
// Gateway-enforced actor identity, transaction-local. SQL reads it with
// current_setting('app.agent_name', true) (also app.token_id, app.actor_type); the guard blocks
// set_config and every other setting, so a statement can never forge or widen it. Agents are named
// by their token's server-side label, never the self-reported agent_label.
async function identify(q: Query, p: Principal) {
  await q(
    "SELECT set_config('app.agent_name',$1,true),set_config('app.token_id',$2,true),set_config('app.actor_type',$3,true)",
    [p.agent ? p.agent.label : p.user.email, p.agent?.id ?? '', p.agent ? 'agent' : 'human'],
  );
}
async function leave(q: Query) {
  await q('RESET ROLE');
  await q('SET LOCAL search_path = public');
}
export async function read(
  q: Query,
  p: Principal,
  selected: Circle[],
  multi: boolean,
  sql: string,
  params: unknown[] = [],
) {
  const first = selected[0];
  const mirror = multi || first.shared_executor;
  const aliases = new Map<string, string>();
  if (multi)
    for (const c of selected) aliases.set(c.slug.replaceAll('-', '_'), quote('r_' + c.schema_name));
  const statement = guardQuery(sql, aliases);
  await q("SET LOCAL statement_timeout = '2000ms'");
  if (mirror)
    await q("SELECT set_config('app.read_ids',$1,true)", [selected.map((c) => c.id).join(',')]);
  await identify(q, p);
  await enter(q, mirror ? shared : first.role_name, (mirror ? 'r_' : '') + first.schema_name);
  const { rows, truncated } = await boundRows(q, statement, params);
  return { rows, truncated };
}

type History = z.infer<typeof history>;
export function log(q: Query, c: Circle, input: History) {
  const blame = input.action === 'blame';
  check(
    !blame || (input.table && input.pk && Object.keys(input.pk).length),
    400,
    'Supply table and pk',
  );
  const params: unknown[] = [c.id, input.author ?? null, input.limit ?? (blame ? null : 30)];
  if (blame) params.push(input.table, JSON.stringify(input.pk));
  return q(
    `SELECT ${summary} FROM commits h WHERE circle_id=$1 AND ($2::text IS NULL OR author_email=$2)
    ${blame ? 'AND EXISTS (SELECT 1 FROM commit_changes d WHERE d.circle_id=$1 AND d.commit_id=h.id AND d.table_name=$4 AND d.pk=$5::jsonb)' : ''}
    ORDER BY created_at DESC LIMIT $3`,
    params,
  );
}
export async function diff(q: Query, c: Circle, id: string) {
  const commit = found(
    (
      await q(`SELECT ${summary},sql_text FROM commits WHERE circle_id=$1 AND id=$2`, [c.id, id])
    )[0],
  );
  const changes = await q(
    'SELECT table_name,op,pk,before_diff,after_diff FROM commit_changes WHERE circle_id=$1 AND commit_id=$2 ORDER BY id',
    [c.id, id],
  );
  return { commit, changes };
}
type Statement = {
  sql: string;
  table: string;
  instrument?: boolean;
  returning?: boolean;
  ddl?: boolean;
  params?: unknown[];
};
function schemaLocked(sql: string) {
  return new Problem(
    403,
    'Schema changes are locked in this circle (allow_agent_ddl is off). Use the existing tables ' +
      'and views (run discover to see them) and row changes only. If a new table or column is truly ' +
      'needed, tell your human: this circle predates day-1 agent schema shaping and its owner can ' +
      'enable allow_agent_ddl through the API (PATCH /api/circles/:slug).',
    { allow_agent_ddl: false, blocked_statement: sql.slice(0, 120) },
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
    sql: `${undo}
    WHERE to_jsonb(t.*) @> $${start}::jsonb AND NOT EXISTS (
      SELECT 1 FROM jsonb_each($${start}::jsonb || $${start + 1}::jsonb) j
      WHERE to_jsonb(t.*)->j.key IS DISTINCT FROM j.value) RETURNING 1`,
  };
}
async function revertPlan(q: Query, c: Circle, target: string) {
  const meta = found(
    (
      await q('SELECT message,truncated FROM commits WHERE circle_id=$1 AND id=$2', [c.id, target])
    )[0],
  );
  check(!meta.truncated, 409, 'Cannot revert a truncated commit');
  const changes = await q<Delta>(
    `SELECT table_name,op,pk::text,before_diff::text,after_diff::text
    FROM commit_changes WHERE circle_id=$1 AND commit_id=$2 ORDER BY id DESC`,
    [c.id, target],
  );
  check(changes.length, 409, 'Cannot revert a DDL-only commit or one with no row changes');
  return {
    message: `Revert ${target.slice(0, 8)}: ${meta.message}`,
    statements: changes.map(inverse),
  };
}
export const RETURNING_ROWS = 500;
export const RETURNING_BYTES = 32768;
const COLUMN_BYTES = 8192;
const utf8 = new TextEncoder();

async function boundRows(
  q: Query,
  sql: string,
  params: unknown[] | undefined,
  { rows: rowBudget = RETURNING_ROWS, bytes: byteBudget = RETURNING_BYTES, returning = false } = {},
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
      SELECT row_number() OVER () AS seq, coalesce((
        SELECT json_object_agg(key, CASE WHEN octet_length(value::text) > ${COLUMN_BYTES}
          THEN json_build_object('$truncated_bytes', octet_length(value::text))
          ELSE value END ORDER BY position)
        FROM json_each(row_to_json(r.*)) WITH ORDINALITY AS col(key, value, position)
      ), '{}'::json)::text AS payload
      FROM (SELECT * FROM ${source} AS sampled LIMIT ${Math.max(1, rowBudget) + 1}) AS r
    ) AS bounded ORDER BY seq`,
    params,
  );
  const rows: unknown[] = [];
  let bytes = 0;
  for (const { payload } of out) {
    if (payload === null) break;
    if (returning) bytes += utf8.encode(payload).length;
    rows.push(JSON.parse(payload));
  }
  const row_count = returning ? Number(out[0]?.total ?? 0) : out.length;
  return { rows, bytes, row_count, truncated: rows.length < row_count };
}
export type Returned = { statement: number; rows: unknown[]; row_count: number; truncated: boolean };
type Gate = { head_commit_id: string | null; allow_agent_ddl: boolean; writer: boolean };
// Checks run twice: once unlocked to fail fast, and again under the circle row lock just before the
// head moves, so a membership, allow_agent_ddl or head change that commits meanwhile still wins.
function gate(g: Gate | undefined, p: Principal, expected: string | null | undefined, ddl?: Statement) {
  const state = found(g);
  check(state.writer, 403, 'Write access required');
  if (expected !== undefined && expected !== state.head_commit_id)
    throw new Problem(409, 'Head changed. Review history and retry.', {
      code: 'head_conflict',
      head_commit_id: state.head_commit_id,
      expected_head: expected,
    });
  if (p.agent && ddl && !state.allow_agent_ddl) throw schemaLocked(ddl.sql);
  return state;
}
const gateSql = `SELECT c.head_commit_id,c.allow_agent_ddl,EXISTS (SELECT 1 FROM circle_members m
  WHERE m.circle_id=c.id AND m.user_id=$2 AND m.role IN ('owner','editor')) AS writer
  FROM circles c WHERE c.id=$1`;
// Concurrency: row changes from many agents run in parallel under Postgres row locks (claim with
// UPDATE ... WHERE claimed_by IS NULL RETURNING *, or a FOR UPDATE SKIP LOCKED subquery). Only the
// final head move takes the circle row lock, so the history stays one linear chain without
// circle-wide 409s. With expected_head the head is compared under that same lock, so a commit that
// landed in between is still a 409. Nothing holds the circle lock while waiting on user rows, so
// claims and head moves cannot deadlock. Schema changes (they rebuild triggers and read views) and
// shared-executor circles (they GRANT on the schema) are serialized per circle with an advisory lock.
export async function write(
  q: Query,
  c: Circle,
  p: Principal,
  input: z.infer<typeof commit> | string,
  attribution = '',
) {
  const target = typeof input === 'string' ? input : null;
  const expected = typeof input === 'string' ? undefined : input.expected_head;
  gate((await q<Gate>(gateSql, [c.id, p.user.id]))[0], p, expected);
  const { message, statements }: { message: string; statements: Statement[] } =
    typeof input === 'string'
      ? await revertPlan(q, c, input)
      : { message: input.message, statements: guardCommit(input.sql) };
  const ddl = statements.find((s) => s.ddl);
  if (ddl || c.shared_executor) {
    await lockSchema(q, c.id);
    // Re-read after waiting so a commit or settings change that landed meanwhile is seen before DDL runs.
    gate((await q<Gate>(gateSql, [c.id, p.user.id]))[0], p, expected, ddl);
  }
  const id = crypto.randomUUID();
  // parent_commit_id and created_at are set when the head moves, so history order matches the chain.
  await q(
    `INSERT INTO commits(id,circle_id,parent_commit_id,author_user_id,author_email,author_agent_label,
    message,sql_text,reverts_commit_id,tables_touched,created_at,seq)
    VALUES($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,clock_timestamp(),nextval('public.sc_commit_seq_tmp'))`,
    [
      id,
      c.id,
      p.user.id,
      p.user.email,
      p.agent ? p.agent.label + (attribution ? ' (' + attribution + ')' : '') : null,
      message,
      typeof input === 'string' ? statements.map((s) => s.sql).join(';\n') : input.sql,
      target,
      [...new Set(statements.map((s) => s.table))],
    ],
  );
  await q(
    "SELECT set_config('app.circle_id',$1,true),set_config('app.commit_id',$2,true),set_config('app.commit_change_count','0',true)",
    [c.id, id],
  );
  await identify(q, p);
  await q("SET LOCAL statement_timeout = '5000ms'");
  const schema = quote(c.schema_name);
  // Uncommitted GRANTs are invisible to concurrent sessions. On failure the
  // whole transaction (including the GRANT) is rolled back.
  if (c.shared_executor) await q(`GRANT USAGE,CREATE ON SCHEMA ${schema} TO ${shared}`);
  let active = false;
  let rowsLeft = RETURNING_ROWS,
    bytesLeft = RETURNING_BYTES;
  const returning: Returned[] = [];
  for (const [index, s] of statements.entries()) {
    if (!active) await enter(q, c.shared_executor ? shared : c.role_name, c.schema_name);
    active = true;
    if (s.returning) {
      // Share the remaining budget across statements, with one row guaranteed for each match.
      const { rows, bytes, row_count, truncated } = await boundRows(q, s.sql, s.params, {
        rows: rowsLeft,
        bytes: bytesLeft,
        returning: true,
      });
      rowsLeft = Math.max(0, rowsLeft - rows.length);
      bytesLeft = Math.max(0, bytesLeft - bytes);
      returning.push({ statement: index, rows, row_count, truncated });
    } else {
      const rows = await q(s.sql, s.params);
      if (target) check(rows.length === 1, 409, 'Revert conflict: the row has changed');
    }
    if (s.instrument) {
      await leave(q);
      active = false;
      await q('SELECT public.sc_instrument($1)', [c.id]);
    }
  }
  if (active) await leave(q);
  if (c.shared_executor) await q(`REVOKE ALL ON SCHEMA ${schema} FROM ${shared}`);
  const head = gate(
    (await q<Gate>(gateSql + ' FOR NO KEY UPDATE OF c', [c.id, p.user.id]))[0],
    p,
    expected,
    ddl,
  ).head_commit_id;
  const done = found(
    (
      await q<{ commit_id: string; head: number | string } & Record<string, unknown>>(
        `UPDATE commits SET parent_commit_id=$2,created_at=clock_timestamp(),
          seq=(SELECT CASE WHEN coalesce(max(seq),0) > 0 THEN max(seq) + 1 ELSE 1 END FROM commits WHERE circle_id=$3)
        WHERE id=$1
        RETURNING id AS commit_id,parent_commit_id,seq AS head,tables_touched,row_changes_count,truncated,reverts_commit_id`,
        [id, head, c.id],
      )
    )[0],
  );
  await q('UPDATE circles SET head_commit_id=$1 WHERE id=$2', [id, c.id]);
  // returning is only present when a statement used RETURNING, so older callers see the same shape.
  const out: Record<string, unknown> & { commit_id: string; head: number; returning?: Returned[] } = { ...done, head: Number(done.head) };
  if (returning.length) out.returning = returning;
  return out;
}
// Per-circle schema lock: transaction scoped, never visible to agent SQL (pg_ functions are blocked).
export async function lockSchema(q: Query, circleId: string) {
  await q("SELECT pg_advisory_xact_lock(hashtext('sc_schema:' || $1))", [circleId]);
}
