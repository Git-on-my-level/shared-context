import { check, lockActiveCircle, Problem, type Circle, type Principal, type Query } from '../model.ts';
import { assertNoSecrets } from '../secret-guard.ts';
import { applyRefactor, lockSchema } from '../schema-refactor.ts';
import { sqlError } from '../sql-errors.ts';
import { shared, beginExecution } from './session.ts';
import { gate } from './gate.ts';
import { type SchemaMetadata, type Written, insertCommit, advanceHead } from './audit.ts';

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
