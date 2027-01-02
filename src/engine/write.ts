import { hash } from '../crypto.ts';
import { check, found, Problem, type Circle, type Principal, type Query, type commit } from '../model.ts';
import {
  applyRefactor,
  identifier as quote,
  lockSchema,
  purgeExpiredTrash,
  reconcileStamps,
  relation,
  stampsPending,
  syncAddedColumns,
  templateTriggers,
  validateViewDependencies,
} from '../schema-refactor.ts';
import { sqlError } from '../sql-errors.ts';
import type { z } from 'zod';
import { shared, beginExecution } from './session.ts';
import { RETURNING_ROWS, RETURNING_BYTES, boundRows, type Returned } from './rows.ts';
import { type Statement, commitStatements } from './statements.ts';
import { gate, isCircleAdmin } from './gate.ts';
import { checkRevertAuthor, revertPlan, revertConflict } from './revert.ts';
import { type SchemaMetadata, type Written, findOverwrites, insertCommit, advanceHead } from './audit.ts';

const protectedRevertMessage = 'Protected reverts require a circle owner or workspace admin. Agents need admin token scope.';

type Skipped = {
  skipped: true;
  commit_id: null;
  head: number;
  head_commit_id: string | null;
  returning: Returned[];
};

type PreviewStatement = { statement: number; row_count: number };
type PreviewSchema = { statement: number; table: string };
type PreviewResult = Pick<Written, 'overwrote' | 'overwrote_truncated'> & {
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
  const circleAdmin = isCircleAdmin(p, access);
  let protectedTables: Set<string> | undefined;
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
        protectedTables = undefined;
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
        // Undoing DELETE inserts a row, so the BEFORE UPDATE OR DELETE guard cannot fire.
        if (pk !== undefined && !s.replayMutation && !circleAdmin) {
          if (!protectedTables) {
            await executeAs(undefined);
            const triggers = await templateTriggers(q, c.schema_name);
            protectedTables = new Set(triggers.filter(t => t.trigger.fn === 'sc_tpl_protect').map(t => t.table));
          }
          check(!protectedTables.has(s.table), 403, protectedRevertMessage);
        }
        await executeAs(!s.ddl && pk === undefined ? 'visible' : 'raw');
        if (s.replayMutation) await q("SELECT set_config('app.replay_table',$1,true)", [s.table]);
        const rows = await q(s.sql, s.params, (n) => { count = n; }).catch((error) => {
          if (reverting && error?.code === '23514' && error.constraint === 'sc_protected_revert')
            throw new Problem(403, protectedRevertMessage);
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
  const overwrites = reverting || statements.every(s => s.ddl) ? {} : await findOverwrites(q, c.id, id, p);
  // Read the gate in a separate statement so its snapshot includes changes made while waiting.
  await q('SELECT id FROM circles WHERE id=$1 FOR NO KEY UPDATE', [c.id]);
  const current = await gate(q, c, p, expected, ddl, reverting);
  const { head, head_commit_id } = current;
  if (revert) checkRevertAuthor(revert.author, p, current);
  if (circleAdmin && (reverting || allowProtected || statements.some(s => s.refactor?.kind === 'drop_trigger')))
    check(isCircleAdmin(p, current), 403, 'Admin access changed during this commit');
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
      dry_run: true, head, statements: preview, ...(warning && { warning }), ...overwrites,
      ...(skipped ? { would_commit: false, skipped: true } : { would_commit: true }),
      schema_changes: skipped ? [] : statements.flatMap((s, statement) => s.ddl ? [{ statement, table: s.table }] : []),
    });
  }
  if (!out) return { skipped: true, commit_id: null, head, head_commit_id, returning };
  if (warning) out.warning = warning;
  Object.assign(out, overwrites);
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
