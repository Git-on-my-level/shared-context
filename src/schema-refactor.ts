import { check, Problem, savepoint, type Circle, type Database, type Query, type Store, type TransactionOptions } from './model.ts';
import { catalogTrigger, isTrashName, trashPrefix, type Refactor, type Trigger } from './sql-guard.ts';

export const identifier = (s: string) => '"' + s.replaceAll('"', '""') + '"';
const qualified = (schema: string, name: string) => identifier(schema) + '.' + identifier(name);
const shared = 'shared_context_sql_exec';

type Undo =
  | (Refactor & { relationId?: string; columnId?: number; restoreGuard?: string })
  | { kind: 'drop_trigger'; name: string; ifExists: false; relationId: string; expected: Trigger; createdGuard?: string }
  | { kind: 'restore_trash'; id: string }
  | { kind: 'add_constraint'; name: string; definition: string; validated: boolean; relationId: string }
  | { kind: 'drop_constraint'; name: string; ifExists: false; expected: Constraint; relationId: string }
  | { kind: 'validate_constraint'; name: string; expected: Constraint; relationId: string }
  | { kind: 'unvalidate_constraint'; name: string; prior: Constraint; expected: Constraint; relationId: string }
  | { kind: 'restore_view'; expected: View | null; prior: View | null };

type Constraint = { type: string; definition: string; validated: boolean };
type View = { definition: string; comment: string | null };
export type SchemaChange = { table: string; undo: Undo; at: number; action?: Undo['kind'] };
type Run = (sql: string) => Promise<void>;
type Relation = { id: string; kind: string; definition: string | null; comment: string | null };
type Column = { id: number; name: string; not_null: boolean };
type TrashItem = {
  id: string; kind: 'table' | 'column'; original_table: string; original_column: string | null;
  current_table: string; trash_name: string; was_not_null: boolean;
  restored_at: string | null; purged_at: string | null; expired: boolean;
};
const trashFields = 'id,kind,original_table,current_table,original_column,trash_name,was_not_null,restored_at,purged_at';

export async function relation(q: Query, schema: string, table: string) {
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
  if (writable) await repairWritableViewDependents(q, c.schema_name, [table]);
  await q('DROP VIEW IF EXISTS ' + qualified('r_' + c.schema_name, table));
  if (writable) await q('DROP VIEW IF EXISTS ' + qualified('w_' + c.schema_name, table));
}

async function syncWritableView(q: Query, c: Circle, table: string) {
  if (isTrashName(table)) return;
  const cols = await columns(q, c.schema_name, table);
  const schema = 'w_' + c.schema_name;
  const target = qualified(schema, table);
  const current = await relation(q, schema, table);
  if (!cols.some(col => isTrashName(col.name))) {
    if (!current) return;
    const [dependent] = await q(
      `SELECT 1 AS dependency FROM pg_depend d JOIN pg_rewrite r ON r.oid=d.objid
       WHERE d.classid='pg_rewrite'::regclass AND d.refclassid='pg_class'::regclass
         AND d.refobjid=$1::oid AND r.ev_class<>d.refobjid LIMIT 1`, [current.id],
    );
    if (!dependent) {
      await q('DROP VIEW ' + target);
      return;
    }
  }
  // Keep an existing mirror's column order so CREATE OR REPLACE can append new columns.
  const visible = new Set(cols.filter(col => !isTrashName(col.name)).map(col => col.name));
  const previous = current ? await columns(q, schema, table) : [];
  const names = [...previous.map(col => col.name).filter(name => visible.delete(name)), ...visible]
    .map(identifier).join(',');
  const gate = c.shared_executor ? ` WHERE current_setting('app.circle_id',true)='${c.id}' WITH LOCAL CHECK OPTION` : '';
  const role = identifier(c.shared_executor ? shared : c.role_name);
  await q('CREATE SCHEMA IF NOT EXISTS ' + identifier(schema));
  await q('GRANT USAGE ON SCHEMA ' + identifier(schema) + ' TO ' + role);
  await q(`CREATE OR REPLACE VIEW ${target} AS SELECT ${names} FROM ${qualified(c.schema_name, table)}${gate}`);
  await q(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${target} TO ${role}`);
}

// pg_depend can omit a relation-level dependency when a view uses both a whole row
// and individual columns. PostgreSQL's selectedCols bitmap uses bit 7 for the whole row.
const wholeRowDependency = `r.ev_action::text ~ (
  '[{]RTEPERMISSIONINFO :relid ' || d.refobjid::text || ' [^{}]* :selectedCols [(]b( [0-9]+)* 7[ )]'
)`;

async function protectDependencies(q: Query, id: string, column?: Column) {
  const [dependent] = await q(
    `SELECT 1 AS dependency FROM pg_depend d JOIN pg_rewrite r ON d.objid=r.oid
     WHERE d.refclassid='pg_class'::regclass AND d.refobjid=$1::oid
       AND d.classid='pg_rewrite'::regclass AND ($2::integer IS NULL OR d.refobjsubid=$2 OR ${wholeRowDependency})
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

export async function protectProjectionSource(q: Query, schema: string, table: string) {
  const [dependent] = await q(
    `WITH RECURSIVE view_dependents(oid) AS (
       SELECT t.oid FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
       WHERE n.nspname=$1 AND t.relname=$2
       UNION
       SELECT r.ev_class FROM view_dependents v
       JOIN pg_depend d ON d.refobjid=v.oid AND d.refclassid='pg_class'::regclass
       JOIN pg_rewrite r ON r.oid=d.objid AND d.classid='pg_rewrite'::regclass
     )
     SELECT 1 FROM view_dependents v JOIN pg_class t ON t.oid=v.oid
     JOIN pg_namespace n ON n.oid=t.relnamespace JOIN circles c ON c.schema_name=n.nspname
     JOIN circle_projections p ON p.target_circle_id=c.id AND p.view_name=t.relname
     WHERE n.nspname<>$1 OR t.relname<>$2 LIMIT 1`, [schema, table],
  );
  check(!dependent, 409, 'Revoke dependent projections before changing this view');
}

async function protectManagedView(q: Query, c: Circle, table: string) {
  const [projection] = await q('SELECT 1 FROM circle_projections WHERE target_circle_id=$1 AND view_name=$2',
    [c.id, table]);
  check(!projection, 403, 'Use the projections tool to manage published views');
  await protectProjectionSource(q, c.schema_name, table);
}

export async function validateViewDependencies(q: Query, schema: string, name: string) {
  const [hidden] = await q(
    `SELECT 1 AS dependency FROM pg_class v JOIN pg_namespace n ON n.oid=v.relnamespace
     JOIN pg_rewrite r ON r.ev_class=v.oid
     JOIN pg_depend d ON d.objid=r.oid AND d.classid='pg_rewrite'::regclass AND d.refclassid='pg_class'::regclass
     JOIN pg_class t ON t.oid=d.refobjid AND t.oid<>v.oid
     LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=d.refobjsubid
     WHERE n.nspname=$1 AND v.relname=$2 AND (
       left(lower(t.relname),11)=$3 OR left(lower(a.attname),11)=$3 OR
       (${wholeRowDependency} AND EXISTS (
         SELECT 1 FROM pg_attribute col WHERE col.attrelid=t.oid AND NOT col.attisdropped
           AND left(lower(col.attname),11)=$3
       ))
     ) LIMIT 1`, [schema, name, trashPrefix],
  );
  check(!hidden, 400, 'This view references a column or table that is in trash. Select the visible columns explicitly.');
}

// A deparsed definition has explicit column lists for expanded stars. Rewrite the schema
// qualifier while preserving quoted identifiers and literals in the rest of the definition.
function rebindMirror(definition: string, schema: string) {
  const mirror = 'w_' + schema;
  return definition.replace(/E'(?:''|\\[\s\S]|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|[a-z_][a-z_0-9$]*/gi,
    (word, offset: number) => ((word === mirror || word === identifier(mirror)) &&
      definition[offset + word.length] === '.') ? schema : word);
}

async function repairWritableViewDependents(q: Query, schema: string, tables: string[]) {
  const views = await q<{ schema_name: string; name: string; definition: string }>(
    `SELECT DISTINCT n.nspname AS schema_name,v.relname AS name,pg_get_viewdef(v.oid) AS definition
     FROM pg_class w JOIN pg_namespace wn ON wn.oid=w.relnamespace
     JOIN pg_depend d ON d.refobjid=w.oid AND d.refclassid='pg_class'::regclass
     JOIN pg_rewrite r ON r.oid=d.objid AND d.classid='pg_rewrite'::regclass
     JOIN pg_class v ON v.oid=r.ev_class AND v.oid<>w.oid JOIN pg_namespace n ON n.oid=v.relnamespace
     WHERE wn.nspname=$1 AND w.relname=ANY($2::text[])
       AND (n.nspname=$3 OR EXISTS (
         SELECT 1 FROM circle_projections p JOIN circles c ON c.id=p.target_circle_id
         WHERE c.schema_name=n.nspname AND p.view_name=v.relname
       ))`, ['w_' + schema, tables, schema],
  );
  for (const view of views) {
    const target = qualified(view.schema_name, view.name);
    const definition = rebindMirror(view.definition, schema);
    if (definition === view.definition) continue;
    // Keep the same view OID, grants, comments and downstream dependencies.
    try {
      await savepoint(q, 'rebind_view', async () => {
        await q(`CREATE OR REPLACE VIEW ${target} WITH (security_barrier=true) AS ${definition}`);
        await validateViewDependencies(q, view.schema_name, view.name);
      });
    } catch (error) {
      if (!(error instanceof Problem) && !(error instanceof Error && 'code' in error &&
        typeof error.code === 'string' && /^(?:0A|42)/.test(error.code))) throw error;
      throw new Problem(409, 'An older view depends on the trash mirror. Replace the view or revoke and republish the projection.');
    }
  }
}

type MirrorSource = { id: string; schema_name: string; tables: string[] };

class LegacyViews extends Error {
  readonly sources: MirrorSource[];
  constructor(sources: MirrorSource[]) {
    super('Legacy writable view dependencies');
    this.sources = sources;
  }
}

export async function checkLegacyViews(q: Query, schemas: string[], tables: string[]) {
  if (!tables.length) return;
  const sources = await q<MirrorSource>(
    `WITH RECURSIVE view_sources(oid) AS (
       SELECT t.oid FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
       WHERE n.nspname=ANY($1::text[]) AND t.relname=ANY($2::text[]) AND t.relkind='v'
       UNION
       SELECT d.refobjid FROM view_sources v JOIN pg_rewrite r ON r.ev_class=v.oid
       JOIN pg_depend d ON d.objid=r.oid AND d.classid='pg_rewrite'::regclass AND d.refclassid='pg_class'::regclass
     )
     SELECT c.id,c.schema_name,array_agg(DISTINCT t.relname::text) AS tables FROM view_sources v JOIN pg_class t ON t.oid=v.oid
     JOIN pg_namespace n ON n.oid=t.relnamespace JOIN circles c ON n.nspname='w_'||c.schema_name
     GROUP BY c.id,c.schema_name ORDER BY c.id`, [schemas, tables],
  );
  if (sources.length) throw new LegacyViews(sources);
}

export async function withViewRepair<T>(db: Database, run: (db: Store) => Promise<T>, options: TransactionOptions = false) {
  try {
    return await db.transaction(run, options);
  } catch (error) {
    if (!(error instanceof LegacyViews)) throw error;
    // The read transaction has ended. Repair under the same locks as schema refactors
    // and projection creation, then retry with fresh authorization.
    await db.transaction(async ({ query }) => {
      await query("SET LOCAL statement_timeout = '5000ms'");
      for (const source of error.sources) await lockSchema(query, source.id);
      for (const source of error.sources) await repairWritableViewDependents(query, source.schema_name, source.tables);
    });
    return db.transaction(run, options).catch(error => {
      if (!(error instanceof LegacyViews)) throw error;
      throw new Problem(409, 'An older view still depends on the trash mirror. Replace the view or revoke and republish the projection.');
    });
  }
}

// Per-circle schema lock. The SQL guard blocks agents from calling advisory lock functions.
export async function lockSchema(q: Query, circleId: string, sharedLock = false) {
  const lock = sharedLock ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
  await q(`SELECT ${lock}(hashtext('sc_schema:' || $1))`, [circleId]);
}

// Read only platform triggers. The catalog definition is parsed back through the
// same grammar before it can enter history or be replayed.
export async function templateTriggers(q: Query, schema: string) {
  const rows = await q<{ table_name: string; definition: string; insert_only: boolean }>(
    `SELECT t.relname AS table_name,pg_get_triggerdef(g.oid) AS definition,g.tgtype=7 AS insert_only
     FROM pg_trigger g JOIN pg_class t ON t.oid=g.tgrelid JOIN pg_namespace n ON n.oid=t.relnamespace
     JOIN pg_proc f ON f.oid=g.tgfoid
     WHERE n.nspname=$1 AND f.pronamespace='public'::regnamespace AND left(f.proname,7)='sc_tpl_'`, [schema],
  );
  return rows.filter(row => !isTrashName(row.table_name)).map(({ table_name, definition, insert_only }) => {
    const sql = definition.replace(/"([a-z_][a-z0-9_]*)"/g, '$1')
      .replace('INSERT OR DELETE OR UPDATE', 'INSERT OR UPDATE OR DELETE')
      .replace('BEFORE DELETE OR UPDATE', 'BEFORE UPDATE OR DELETE')
      .replace(' ON ' + schema + '.', ' ON ').replace(' FUNCTION public.', ' FUNCTION ');
    const op = catalogTrigger(sql, table_name);
    check(op?.kind === 'create_trigger', 409, 'Unexpected template trigger definition');
    // The SQL guard normalizes legacy input. Keep the actual catalog events for repair.
    if (op.trigger.fn === 'sc_tpl_stamp_actor' && insert_only)
      op.trigger.events = 'before insert';
    return { table: table_name, trigger: op.trigger };
  });
}

function triggerColumns(table: string, { fn, args: a }: Trigger): [string, string[]][] {
  if (fn === 'sc_tpl_stamp_actor') return [[table, [a[0], a[1]]], [a[2], [a[3], a[4]]]];
  if (fn === 'sc_tpl_guard_binding' || fn === 'sc_tpl_protect') return [[table, a]];
  if (fn === 'sc_tpl_handoff') return [[table, [a[2], a[3], a[5]]], [a[0], [a[1], a[6]]]];
  return [[table, [a[2], a[4], a[6], a[7]]], [a[0], [a[1], a[3], a[5]]]];
}

async function missingTriggerDependency(q: Query, schema: string, table: string, trigger: Trigger) {
  for (const [relationName, names] of triggerColumns(table, trigger)) {
    const rel = await relation(q, schema, relationName);
    if (rel?.kind !== 'r') return 'Trigger requires a table named ' + relationName;
    const cols = await columns(q, schema, relationName);
    if (!names.every(n => cols.some(col => col.name === n))) return 'Missing trigger column on ' + relationName;
  }
}

function guardsStamp(table: string, guard: Trigger, stamp: Trigger) {
  return guard.fn === 'sc_tpl_guard_binding' && stamp.fn === 'sc_tpl_stamp_actor' &&
    table === stamp.args[2] && guard.args[0] === stamp.args[3] && guard.args[1] === stamp.args[4];
}

async function installTrigger(q: Query, target: string, { name, events, fn, args }: Trigger) {
  // The runtime login owns the functions and inherits the table owner's privileges.
  // PostgreSQL checks EXECUTE at installation, then fires as the invoking role.
  const literals = args.map(arg => "'" + arg + "'").join(',');
  await q(`CREATE TRIGGER ${name} ${events} ON ${target} FOR EACH ROW EXECUTE FUNCTION public.${fn}(${literals})`);
}

type InstalledTrigger = { table: string; trigger: Trigger };

function bindingGuard(triggers: InstalledTrigger[], stamp: Trigger) {
  return triggers.find(t => guardsStamp(t.table, t.trigger, stamp));
}

async function installGuard(q: Query, schema: string, triggers: InstalledTrigger[], stamp: Trigger, restoreName?: string) {
  const table = stamp.args[2];
  const names = new Set(triggers.filter(t => t.table === table).map(t => t.trigger.name));
  let suffix = 1;
  while (names.has('binding_guard_' + suffix)) suffix++;
  const name = restoreName ?? 'binding_guard_' + suffix;
  check(!names.has(name), 409, 'Binding guard name is already in use: ' + name);
  const trigger = {
    name, events: 'before insert or update or delete',
    fn: 'sc_tpl_guard_binding', args: stamp.args.slice(3),
  };
  await installTrigger(q, qualified(schema, table), trigger);
  triggers.push({ table, trigger });
  return name;
}

// Repair platform invariants independently of the user's audited changes.
// Recheck under the DDL lock. New stamps are protected at creation even if
// they appear after the fast check. Never parse unrelated template SQL here.
function checkStamps(q: Query, c: Circle, repair: boolean) {
  return q(
    `SELECT public.sc_repair_stamp(g.oid, $2) AS pending
     FROM pg_trigger g JOIN pg_class t ON t.oid=g.tgrelid
     JOIN pg_namespace n ON n.oid=t.relnamespace
     WHERE n.nspname=$1 AND g.tgfoid='public.sc_tpl_stamp_actor()'::regprocedure`,
    [c.schema_name, repair],
  );
}

export async function stampsPending(q: Query, c: Circle) {
  return (await checkStamps(q, c, false)).some(row => row.pending);
}

export async function reconcileStamps(q: Query, c: Circle) {
  if (!await stampsPending(q, c)) return;
  await lockSchema(q, c.id);
  await checkStamps(q, c, true);
}

async function applyTrigger(q: Query, schema: string, table: string, op: Extract<Undo, { kind: 'create_trigger' | 'drop_trigger' }>) {
  const name = op.kind === 'create_trigger' ? op.trigger.name : op.name;
  const triggers = await templateTriggers(q, schema);
  const existing = triggers.find(t => t.table === table && t.trigger.name === name);
  const target = qualified(schema, table);
  if (op.kind === 'drop_trigger') {
    if (!existing && op.ifExists) return;
    check(existing, 409, 'Template trigger not found: ' + name);
    if (existing.trigger.fn === 'sc_tpl_guard_binding')
      check(!triggers.some(({ trigger }) => guardsStamp(table, existing.trigger, trigger)),
        409, 'Drop the dependent stamp trigger first');
    if ('expected' in op)
      check(existing.trigger.fn === op.expected.fn && (existing.trigger.events === op.expected.events ||
        (op.expected.fn === 'sc_tpl_stamp_actor' && op.expected.events === 'before insert')) &&
        existing.trigger.args.join(',') === op.expected.args.join(','), 409, 'Trigger has changed since this commit');
    await q(`DROP TRIGGER ${identifier(name)} ON ${target}`);
    const guard = bindingGuard(triggers, existing.trigger);
    let restoreGuard: string | undefined;
    if (guard && !triggers.some(t => t !== existing && guardsStamp(guard.table, guard.trigger, t.trigger))) {
      restoreGuard = guard.trigger.name;
      await q(`DROP TRIGGER ${identifier(restoreGuard)} ON ${qualified(schema, guard.table)}`);
    }
    return { table, undo: { kind: 'create_trigger' as const, trigger: existing.trigger, restoreGuard } };
  }
  const { fn } = op.trigger;
  // History from migration 020 can still contain an insert-only definition.
  const events = fn === 'sc_tpl_stamp_actor' ? 'before insert or update' : op.trigger.events;
  check(!existing, 409, 'Trigger already exists: ' + name);
  const missing = await missingTriggerDependency(q, schema, table, op.trigger);
  if (missing) throw new Problem(400, missing);
  let createdGuard: string | undefined;
  if (fn === 'sc_tpl_stamp_actor' && !bindingGuard(triggers, op.trigger)) {
    // Reserve the stamp name when both triggers live on the same table.
    triggers.push({ table, trigger: op.trigger });
    createdGuard = await installGuard(q, schema, triggers, op.trigger, op.restoreGuard);
  }
  const trigger = { ...op.trigger, events };
  await installTrigger(q, target, trigger);
  return { table, undo: { kind: 'drop_trigger' as const, name, ifExists: false, expected: trigger, createdGuard } };
}

async function constraint(q: Query, relationId: string, name: string) {
  const [row] = await q<Constraint>(
    `SELECT contype AS type,pg_get_constraintdef(oid) AS definition,convalidated AS validated
     FROM pg_constraint WHERE conrelid=$1::oid AND conname=$2`, [relationId, name],
  );
  return row;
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
      table = item.original_table;
      await moveTable(q, c, run, item.trash_name, table);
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
    const rel = await relation(q, c.schema_name, table);
    check(rel, 409, 'Restored table is unavailable');
    if (item.kind === 'table') return { table, undo: { kind: 'drop_table', ifExists: false, relationId: rel.id } };
    const column = (await columns(q, c.schema_name, table)).find(col => col.name === item.original_column);
    check(column, 409, 'Restored column is unavailable');
    return { table, undo: { kind: 'drop_column', column: column.name, ifExists: false, relationId: rel.id, columnId: column.id } };
  }

  const rel = await relation(q, c.schema_name, table);
  const previousView = view(rel);
  if (op.kind === 'replace_view' || op.kind === 'drop_view' || op.kind === 'restore_view') {
    await protectManagedView(q, c, table);
    check(!rel || rel.kind === 'v', reverting ? 409 : 400, 'Expected a view named ' + table);
    if (op.kind === 'drop_view' && !rel && op.ifExists) return;
    if (op.kind === 'restore_view') {
      const expected = op.expected?.definition;
      const actual = previousView?.definition;
      check((actual === expected || (expected !== undefined && actual === rebindMirror(expected, c.schema_name))) &&
        previousView?.comment === op.expected?.comment, 409, 'The view has changed since this commit');
    }
    const definition = op.kind === 'replace_view' ? op.select
      : op.kind === 'restore_view' && op.prior ? rebindMirror(op.prior.definition, c.schema_name) : undefined;
    if (definition !== undefined) {
      await run(`CREATE OR REPLACE VIEW ${qualifiedTarget} WITH (security_barrier=true) AS ${definition}`);
      await validateViewDependencies(q, c.schema_name, table);
      if (op.kind === 'restore_view' && (op.prior?.comment ?? null) !== (previousView?.comment ?? null)) {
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
  if (reverting && (op.kind === 'drop_table' || op.kind === 'drop_column' || op.kind === 'rename_column'))
    check('relationId' in op && op.relationId &&
      (op.kind === 'drop_table' || ('columnId' in op && op.columnId !== undefined)),
    409, 'This commit has no recorded identity for the table or column');
  if ('relationId' in op && op.relationId)
    check(rel.id === op.relationId, 409, 'The table has changed since this commit');

  if (op.kind === 'add_constraint' || op.kind === 'drop_constraint' ||
      op.kind === 'validate_constraint' || op.kind === 'unvalidate_constraint') {
    const name = op.name;
    const relationId = rel.id;
    const alter = `ALTER TABLE ${target}`;
    const key = `CONSTRAINT ${identifier(name)}`;
    const prior = await constraint(q, relationId, name);
    if (op.kind === 'add_constraint') {
      check(!prior, 409, 'Constraint already exists: ' + name);
      await run(`${alter} ADD ${key} ${op.definition}`);
      const expected = await constraint(q, relationId, name);
      check(expected && (!('validated' in op) || op.validated === expected.validated),
        409, 'Could not restore constraint: ' + name);
      return { table, undo: { kind: 'drop_constraint', name, ifExists: false, expected, relationId } };
    }
    if (!prior && op.kind === 'drop_constraint' && op.ifExists) return;
    check(prior, 409, 'Constraint not found: ' + name);
    check(prior.type !== 'p', 400, 'PRIMARY KEY constraints are required and cannot be dropped');
    check(['c', 'u', 'f'].includes(prior.type), 400, 'Expected a CHECK, UNIQUE or FOREIGN KEY constraint');
    if ('expected' in op)
      check(prior.definition === op.expected.definition && prior.validated === op.expected.validated,
        409, 'Constraint has changed since this commit: ' + name);
    if (op.kind === 'validate_constraint') {
      check(prior.type !== 'u', 400, 'Only CHECK and FOREIGN KEY constraints can be validated');
      if (prior.validated) return;
      await run(`${alter} VALIDATE ${key}`);
      const expected = await constraint(q, relationId, name);
      return { table, undo: { kind: 'unvalidate_constraint', name, prior, expected, relationId } };
    }
    await run(`${alter} DROP ${key}`);
    // PostgreSQL has no inverse VALIDATE. The catalog definition includes NOT VALID.
    if (op.kind === 'unvalidate_constraint') {
      await run(`${alter} ADD ${key} ${op.prior.definition}`);
      return { table, undo: { kind: 'validate_constraint', name, expected: op.prior, relationId } };
    }
    return { table, undo: { kind: 'add_constraint', name, definition: prior.definition, validated: prior.validated, relationId } };
  }

  if (op.kind === 'create_trigger' || op.kind === 'drop_trigger') {
    const change = await applyTrigger(q, c.schema_name, table, op);
    return change && { table, undo: { ...change.undo, relationId: rel.id } };
  }
  if (op.kind === 'rename_table' || op.kind === 'drop_table' || op.kind === 'rename_column' || op.kind === 'drop_column') {
    for (const entry of await templateTriggers(q, c.schema_name)) {
      const dependent = triggerColumns(entry.table, entry.trigger).some(([name, cols]) =>
        name === table && (!('column' in op) || cols.includes(op.column)));
      check(!dependent, 409, 'Drop dependent trigger ' + entry.trigger.name + ' on ' + entry.table + ' first');
    }
  }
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
  if (col && 'columnId' in op && op.columnId !== undefined)
    check(col.id === op.columnId, 409, 'The column has changed since this commit');
  if (op.kind === 'rename_column') {
    await detach(q, c, table);
    await run(`ALTER TABLE ${target} RENAME COLUMN ${identifier(op.column)} TO ${identifier(op.to)}`);
    await syncWritableView(q, c, table);
    return { table, undo: { kind: 'rename_column', column: op.to, to: op.column, relationId: rel.id, columnId: col!.id } };
  }
  if (op.kind === 'drop_not_null' || op.kind === 'set_not_null') {
    if (col!.not_null === (op.kind === 'set_not_null')) {
      check(!reverting, 409, 'Column nullability has changed since this commit');
      return;
    }
    await run(`ALTER TABLE ${target} ALTER COLUMN ${identifier(op.column)} ${op.kind === 'set_not_null' ? 'SET' : 'DROP'} NOT NULL`);
    return { table, undo: op.kind === 'set_not_null' ? { kind: 'drop_not_null', column: op.column, relationId: rel.id, columnId: col!.id } :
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
    try {
      await savepoint(q, 'trash_purge', async () => {
        if (item.kind === 'table') {
          await q('DROP TABLE IF EXISTS ' + qualified(c.schema_name, item.trash_name));
          await q(`UPDATE circle_trash SET purged_at=now() WHERE circle_id=$1 AND current_table=$2
            AND kind='column' AND restored_at IS NULL AND purged_at IS NULL`, [c.id, item.trash_name]);
        } else {
          await q(`ALTER TABLE IF EXISTS ${qualified(c.schema_name, item.current_table)} DROP COLUMN IF EXISTS ${identifier(item.trash_name)}`);
          await syncWritableView(q, c, item.current_table);
        }
        await q('UPDATE circle_trash SET purged_at=now() WHERE id=$1', [item.id]);
      });
      purged.push(item.id);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== '2BP01') throw error;
      blocked.push(item.id);
    }
  }
  return { purged, blocked };
}

// Each undo names the object AFTER the rename, with the old name in "to".
// The audit ordinal distinguishes writes on either side of DDL in one batch.
export async function historyRenames(q: Query, circle: string, since: number | string = 0) {
  const rows = await q<{
    seq: string; boundary: string; table_name: string; column_name: string | null; prior: string;
  }>(
    `SELECT h.seq,op->>'table' AS table_name,op->'undo'->>'column' AS column_name,
       op->'undo'->>'to' AS prior,
       coalesce((SELECT max(id) FROM (SELECT id FROM commit_changes
         WHERE circle_id=$1 AND commit_id=h.id ORDER BY id LIMIT (a.op->>'at')::int) d),0) AS boundary
     FROM commits h CROSS JOIN LATERAL jsonb_array_elements(h.schema_changes->'operations') WITH ORDINALITY a(op,ord)
     WHERE h.circle_id=$1 AND h.seq>$2 AND h.schema_changes IS NOT NULL
       AND op->'undo'->>'kind' IN ('rename_table','rename_column')
     ORDER BY h.seq,ord LIMIT 513`, [circle, since],
  );
  check(rows.length <= 512, 409, 'Too many schema renames to trace safely');
  return rows;
}
