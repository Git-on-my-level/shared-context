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
  // Bound material sent to the Worker even if individual columns are huge.
  const rows = await q<{ payload: string | null }>(
    `SELECT CASE WHEN sum(octet_length(payload)) OVER
    (ORDER BY seq ROWS UNBOUNDED PRECEDING)<=32768 THEN payload END AS payload
    FROM (SELECT row_to_json(r.*)::text AS payload,row_number() OVER () AS seq
      FROM (${statement}) AS r LIMIT 501) AS bounded ORDER BY seq`,
    params,
  );
  const data = [];
  for (const { payload } of rows) {
    if (payload === null || data.length === 500) break;
    data.push(JSON.parse(payload));
  }
  return { rows: data, truncated: data.length < rows.length };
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
export async function write(
  q: Query,
  c: Circle,
  p: Principal,
  input: z.infer<typeof commit> | string,
  attribution = '',
) {
  const target = typeof input === 'string' ? input : null;
  const locked = found(
    (
      await q<{ head_commit_id: string | null; allow_agent_ddl: boolean }>(
        'SELECT head_commit_id,allow_agent_ddl FROM circles WHERE id=$1 FOR UPDATE',
        [c.id],
      )
    )[0],
  );
  const head = locked.head_commit_id;
  // Membership changes lock the same circle. Recheck after waiting for it.
  const writer = await q(
    "SELECT 1 FROM circle_members WHERE circle_id=$1 AND user_id=$2 AND role IN ('owner','editor')",
    [c.id, p.user.id],
  );
  check(writer.length, 403, 'Write access required');
  if (
    typeof input !== 'string' &&
    input.expected_head !== undefined &&
    input.expected_head !== head
  )
    throw new Problem(409, 'Head changed. Review history and retry.', {
      code: 'head_conflict',
      head_commit_id: head,
      expected_head: input.expected_head,
    });
  const { message, statements }: { message: string; statements: Statement[] } =
    typeof input === 'string'
      ? await revertPlan(q, c, input)
      : { message: input.message, statements: guardCommit(input.sql) };
  // Read under the circle lock so a concurrent settings change cannot race the batch.
  const ddl = statements.find((s) => s.ddl);
  if (p.agent && ddl && !locked.allow_agent_ddl) throw schemaLocked(ddl.sql);
  const id = crypto.randomUUID();
  await q(
    `INSERT INTO commits(id,circle_id,parent_commit_id,author_user_id,author_email,author_agent_label,
    message,sql_text,reverts_commit_id,tables_touched,created_at,seq)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp(),
      (SELECT coalesce(max(seq),0)+1 FROM commits WHERE circle_id=$2))`,
    [
      id,
      c.id,
      head,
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
  for (const s of statements) {
    if (!active) await enter(q, c.shared_executor ? shared : c.role_name, c.schema_name);
    active = true;
    const rows = await q(s.sql, s.params);
    if (target) check(rows.length === 1, 409, 'Revert conflict: the row has changed');
    if (s.instrument) {
      await leave(q);
      active = false;
      await q('SELECT public.sc_instrument($1)', [c.id]);
    }
  }
  if (active) await leave(q);
  if (c.shared_executor) await q(`REVOKE ALL ON SCHEMA ${schema} FROM ${shared}`);
  await q('UPDATE circles SET head_commit_id=$1 WHERE id=$2', [id, c.id]);
  // head is the circle's commit sequence number: pass it as since_head to the changes feed.
  const done = found(
    (
      await q<{ commit_id: string; head: number | string } & Record<string, unknown>>(
        'SELECT id AS commit_id,parent_commit_id,seq AS head,tables_touched,row_changes_count,truncated,reverts_commit_id FROM commits WHERE id=$1',
        [id],
      )
    )[0],
  );
  return { ...done, head: Number(done.head) };
}
