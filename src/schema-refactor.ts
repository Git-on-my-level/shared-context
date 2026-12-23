import { check, Problem, type Circle, type Query } from './model.ts';
import { isTrashName, trashPrefix, type Refactor } from './sql-guard.ts';

export const identifier = (s: string) => '"' + s.replaceAll('"', '""') + '"';
const qualified = (schema: string, name: string) => identifier(schema) + '.' + identifier(name);
const shared = 'shared_context_sql_exec';

type Undo =
  | (Refactor & { relationId?: string })
  | { kind: 'restore_trash'; id: string }
  | { kind: 'set_not_null'; column: string; relationId: string; columnId: number }
  | { kind: 'restore_view'; expected: View | null; prior: View | null };

type View = { definition: string; comment: string | null };
export type SchemaChange = { table: string; undo: Undo; at: number };
type Run = (sql: string, visibleColumns?: boolean) => Promise<void>;
type Relation = { id: string; kind: string; definition: string | null; comment: string | null };
type Column = { id: number; name: string; not_null: boolean };
type TrashItem = {
  id: string; kind: 'table' | 'column'; original_table: string; original_column: string | null;
  current_table: string; trash_name: string; was_not_null: boolean;
  restored_at: string | null; purged_at: string | null; expired: boolean;
};
const trashFields = 'id,kind,original_table,current_table,original_column,trash_name,was_not_null,restored_at,purged_at';

async function relation(q: Query, schema: string, table: string) {
  const [row] = await q<Relation>(
    `SELECT t.oid::text AS id,t.relkind::text AS kind,
      CASE WHEN t.relkind='v' THEN pg_get_viewdef(t.oid) END AS definition,
      obj_description(t.oid,'pg_class') AS comment
     FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname=$1 AND t.relname=$2`,
    [schema, table],
  );
  return row;
}

async function columns(q: Query, schema: string, table: string) {
  return q<Column>(
    `SELECT a.attnum AS id,a.attname AS name,a.attnotnull AS not_null FROM pg_attribute a
     JOIN pg_class t ON t.oid=a.attrelid JOIN pg_namespace n ON n.oid=t.relnamespace
     WHERE n.nspname=$1 AND t.relname=$2 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`,
    [schema, table],
  );
}

function view(row: Relation | undefined): View | null {
  return row?.definition == null ? null : { definition: row.definition, comment: row.comment };
}

async function detach(q: Query, c: Circle, table: string, writable = true) {
  await q('DROP VIEW IF EXISTS ' + qualified('r_' + c.schema_name, table));
  if (writable) await q('DROP VIEW IF EXISTS ' + qualified('w_' + c.schema_name, table));
}

async function syncWritableView(q: Query, c: Circle, table: string) {
  if (isTrashName(table)) return;
  const cols = await columns(q, c.schema_name, table);
  if (!cols.some(col => isTrashName(col.name))) return;
  const names = cols.filter(col => !isTrashName(col.name)).map(col => identifier(col.name)).join(',');
  const schema = 'w_' + c.schema_name;
  const target = qualified(schema, table);
  const gate = c.shared_executor ? ` WHERE current_setting('app.circle_id',true)='${c.id}' WITH LOCAL CHECK OPTION` : '';
  const role = identifier(c.shared_executor ? shared : c.role_name);
  await q('CREATE SCHEMA IF NOT EXISTS ' + identifier(schema));
  await q('GRANT USAGE ON SCHEMA ' + identifier(schema) + ' TO ' + role);
  await q(`CREATE OR REPLACE VIEW ${target} AS SELECT ${names} FROM ${qualified(c.schema_name, table)}${gate}`);
  await q(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${target} TO ${role}`);
}

async function protectDependencies(q: Query, id: string, column?: Column) {
  const [dependent] = await q(
    `SELECT 1 AS dependency FROM pg_depend d
     WHERE d.refclassid='pg_class'::regclass AND d.refobjid=$1::oid
       AND d.classid='pg_rewrite'::regclass AND ($2::integer IS NULL OR d.refobjsubid IN (0,$2))
     UNION ALL
     SELECT 1 FROM pg_constraint c WHERE
       (c.contype='f' AND c.confrelid=$1::oid AND ($2::integer IS NULL OR $2=ANY(c.confkey))
        AND (c.conrelid<>$1::oid OR $2::integer IS NOT NULL))
       OR (c.conrelid=$1::oid AND c.contype IN ('p','u','f','c','x') AND $2=ANY(c.conkey))
     LIMIT 1`,
    [id, column?.id ?? null],
  );
  check(!dependent, 409, 'Remove dependent views or constraints before moving this data to trash');
}

async function protectManagedView(q: Query, c: Circle, table: string) {
  const [projection] = await q('SELECT 1 FROM circle_projections WHERE target_circle_id=$1 AND view_name=$2',
    [c.id, table]);
  check(!projection, 403, 'Use the projections tool to manage published views');
}

async function moveTable(q: Query, c: Circle, run: Run, from: string, to: string) {
  await run(`ALTER TABLE ${identifier(from)} RENAME TO ${identifier(to)}`);
  await q("UPDATE circle_trash SET current_table=$1 WHERE circle_id=$2 AND current_table=$3 AND kind='column' AND restored_at IS NULL AND purged_at IS NULL",
    [to, c.id, from]);
}

export async function applyRefactor(
  q: Query, c: Circle, run: Run, commit: string, table: string, op: Undo, reverting: boolean,
): Promise<{ table: string; undo: Undo } | undefined> {
  const target = identifier(table);
  const qualifiedTarget = qualified(c.schema_name, table);
  if (op.kind === 'restore_trash') {
    const [item] = await q<TrashItem>(
      `SELECT ${trashFields},expires_at<=now() AS expired FROM circle_trash WHERE circle_id=$1 AND id=$2`,
      [c.id, op.id],
    );
    check(item && !item.restored_at && !item.purged_at && !item.expired, 409, 'This trash item is no longer restorable');
    if (item.kind === 'table') {
      await moveTable(q, c, run, item.trash_name, item.original_table);
      await syncWritableView(q, c, item.original_table);
    } else {
      table = item.current_table;
      check(!isTrashName(table), 409, 'Restore the parent table first');
      await detach(q, c, table);
      const name = identifier(item.original_column!);
      const t = identifier(table);
      if (item.was_not_null) await run(`ALTER TABLE ${t} ALTER COLUMN ${identifier(item.trash_name)} SET NOT NULL`);
      await run(`ALTER TABLE ${t} RENAME COLUMN ${identifier(item.trash_name)} TO ${name}`);
      await syncWritableView(q, c, table);
    }
    await q('UPDATE circle_trash SET restored_at=now() WHERE id=$1', [item.id]);
    return { table, undo: item.kind === 'table' ? { kind: 'drop_table', ifExists: false } :
      { kind: 'drop_column', column: item.original_column!, ifExists: false } };
  }

  const rel = await relation(q, c.schema_name, table);
  const previousView = view(rel);
  if (op.kind === 'replace_view' || op.kind === 'drop_view' || op.kind === 'restore_view') {
    await protectManagedView(q, c, table);
    check(!rel || rel.kind === 'v', reverting ? 409 : 400, 'Expected a view named ' + table);
    if (op.kind === 'drop_view' && !rel && op.ifExists) return;
    if (op.kind === 'restore_view') {
      check(previousView?.definition === op.expected?.definition &&
        previousView?.comment === op.expected?.comment, 409, 'The view has changed since this commit');
    }
    const definition = op.kind === 'replace_view' ? op.select : op.kind === 'restore_view' ? op.prior?.definition : undefined;
    if (definition !== undefined) {
      await run(`CREATE OR REPLACE VIEW ${qualifiedTarget} AS ${definition}`, true);
      if (op.kind === 'restore_view' && op.prior?.comment !== previousView?.comment) {
        const comment = op.prior?.comment;
        await run(`COMMENT ON VIEW ${qualifiedTarget} IS ${comment == null ? 'NULL' : "'" + comment.replaceAll("'", "''") + "'"}`);
      }
    } else {
      check(rel, reverting ? 409 : 400, 'View not found: ' + table);
      await detach(q, c, table, false);
      await run(`DROP VIEW ${qualifiedTarget}`);
    }
    const after = view(await relation(q, c.schema_name, table));
    if (after?.definition === previousView?.definition && after?.comment === previousView?.comment) return;
    return { table, undo: { kind: 'restore_view', expected: after, prior: previousView } };
  }

  if (!rel && op.kind === 'drop_table' && op.ifExists) return;
  check(rel?.kind === 'r', reverting ? 409 : 400, 'Table not found: ' + table);
  if ('relationId' in op && op.relationId)
    check(rel.id === op.relationId, 409, 'The table has changed since this commit');

  if (op.kind === 'rename_table') {
    await detach(q, c, table);
    await moveTable(q, c, run, table, op.to);
    await syncWritableView(q, c, op.to);
    return { table: op.to, undo: { kind: 'rename_table', to: table, relationId: rel.id } };
  }

  const col = 'column' in op ? (await columns(q, c.schema_name, table)).find(x => x.name === op.column) : undefined;
  if ('column' in op && !col) {
    if (op.kind === 'drop_column' && op.ifExists) return;
    throw new Problem(reverting ? 409 : 400, 'Column not found: ' + op.column);
  }
  if (op.kind === 'rename_column') {
    await detach(q, c, table);
    await run(`ALTER TABLE ${target} RENAME COLUMN ${identifier(op.column)} TO ${identifier(op.to)}`);
    await syncWritableView(q, c, table);
    return { table, undo: { kind: 'rename_column', column: op.to, to: op.column, relationId: rel.id } };
  }
  if (op.kind === 'drop_not_null' || op.kind === 'set_not_null') {
    if (op.kind === 'drop_not_null' && !col!.not_null) return;
    if (op.kind === 'set_not_null')
      check(col!.id === op.columnId && !col!.not_null, 409, 'Column nullability has changed since this commit');
    await run(`ALTER TABLE ${target} ALTER COLUMN ${identifier(op.column)} ${op.kind === 'set_not_null' ? 'SET' : 'DROP'} NOT NULL`);
    return { table, undo: op.kind === 'set_not_null' ? { kind: 'drop_not_null', column: op.column, relationId: rel.id } :
      { kind: 'set_not_null', column: op.column, relationId: rel.id, columnId: col!.id } };
  }

  await detach(q, c, table);
  await protectDependencies(q, rel.id, col);
  const id = crypto.randomUUID();
  const trash = trashPrefix + id.replaceAll('-', '');
  if (op.kind === 'drop_table') {
    await moveTable(q, c, run, table, trash);
  } else {
    const hidden = identifier(trash);
    await run(`ALTER TABLE ${target} RENAME COLUMN ${identifier(op.column)} TO ${hidden}`);
    if (col!.not_null) await run(`ALTER TABLE ${target} ALTER COLUMN ${hidden} DROP NOT NULL`);
    await syncWritableView(q, c, table);
  }
  const time = Date.now();
  await q(
    `INSERT INTO circle_trash(id,circle_id,kind,original_table,current_table,original_column,trash_name,commit_id,
        dropped_at,expires_at,was_not_null)
     VALUES($1,$2,$3,$4,$4,$5,$6,$7,$8,$9,$10)`,
    [id, c.id, op.kind === 'drop_table' ? 'table' : 'column', table, col?.name ?? null, trash, commit,
      new Date(time).toISOString(), new Date(time + 30 * 24 * 60 * 60 * 1000).toISOString(), col?.not_null ?? false],
  );
  return { table, undo: { kind: 'restore_trash', id } };
}

export async function syncAddedColumns(q: Query, c: Circle, table: string) {
  // ALTER TABLE ADD COLUMN can append to both the read and write views without dropping either.
  const current = await relation(q, 'w_' + c.schema_name, table);
  if (current) await syncWritableView(q, c, table);
}

export async function listTrash(q: Query, c: Circle, limit: number, offset: number) {
  const trash = await q(
    `SELECT id,kind,original_table,original_column,commit_id,dropped_at,expires_at
     FROM circle_trash WHERE circle_id=$1 AND restored_at IS NULL AND purged_at IS NULL
     ORDER BY dropped_at DESC,id LIMIT $2 OFFSET $3`, [c.id, limit + 1, offset],
  );
  return { trash: trash.slice(0, limit), ...(trash.length > limit ? { next_offset: offset + limit } : {}) };
}

// Caller holds the circle's schema lock. RESTRICT leaves any unexpected dependent object
// intact. Each item has its own savepoint so one dependency cannot block other expiries.
export async function purgeExpiredTrash(q: Query, c: Circle) {
  const rows = await q<TrashItem>(
    `SELECT ${trashFields} FROM circle_trash WHERE circle_id=$1 AND expires_at<=now()
      AND restored_at IS NULL AND purged_at IS NULL ORDER BY expires_at,id LIMIT 50`,
    [c.id],
  );
  const purged: string[] = [];
  const blocked: string[] = [];
  for (const item of rows) {
    await q('SAVEPOINT trash_purge');
    try {
      if (item.kind === 'table') {
        await q('DROP TABLE IF EXISTS ' + qualified(c.schema_name, item.trash_name));
        await q(`UPDATE circle_trash SET purged_at=now() WHERE circle_id=$1 AND current_table=$2
          AND kind='column' AND restored_at IS NULL AND purged_at IS NULL`, [c.id, item.trash_name]);
      } else {
        await q(`ALTER TABLE IF EXISTS ${qualified(c.schema_name, item.current_table)} DROP COLUMN IF EXISTS ${identifier(item.trash_name)}`);
      }
      await q('UPDATE circle_trash SET purged_at=now() WHERE id=$1', [item.id]);
      purged.push(item.id);
    } catch (error) {
      await q('ROLLBACK TO SAVEPOINT trash_purge');
      if (!(error instanceof Error) || !('code' in error) || error.code !== '2BP01') throw error;
      blocked.push(item.id);
    }
    await q('RELEASE SAVEPOINT trash_purge');
  }
  return { purged, blocked };
}
