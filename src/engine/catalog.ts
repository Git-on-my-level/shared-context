import { reviewColumn, reviewFlags, type ReviewTable } from '../review.ts';
import { clipText, previewText } from '../bounds.ts';
import { timedProbe, type Circle, type Query } from '../model.ts';
import { identifier as quote } from '../schema-refactor.ts';
import { log } from './history.ts';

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
  return { tables: tables.map(({ projection_source_id, has_review_by, review_columns, has_status, ...table }) => {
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
