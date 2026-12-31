import { parseExact } from '../bounds.ts';
import { check, found, Problem, type Circle, type Principal, type Query } from '../model.ts';
import { findSecret } from '../secret-guard.ts';
import { hasSchemaStatements } from '../sql-guard.ts';
import { historyRenames, identifier as quote, type SchemaChange } from '../schema-refactor.ts';
import { compactedReason } from './history.ts';
import type { Statement } from './statements.ts';
import { type Gate, isCircleAdmin } from './gate.ts';
import type { SchemaMetadata } from './audit.ts';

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

export function checkRevertAuthor(author: string | null, p: Principal, gate: Gate) {
  check(author === p.user.id || isCircleAdmin(p, gate), 403,
    'Only the commit author, a circle owner or a workspace admin can revert it. Agents reverting another author’s commit need admin token scope.');
}

export async function revertPlan(q: Query, c: Circle, target: string, p: Principal, access: Gate) {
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

export function revertConflict(table: string, pk: string) {
  return new Problem(409, 'Revert conflict: the row has changed', {
    code: 'revert_conflict',
    table,
    pk: parseExact(pk),
  });
}
