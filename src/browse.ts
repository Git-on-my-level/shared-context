import * as z from 'zod';
import { read } from './engine.ts';
import { check, found, type Circle, type Principal, type Store } from './model.ts';
import { isTrashName, trashPrefix } from './sql-guard.ts';

// The human table viewer: one bounded page of one relation, never caller-supplied SQL.
const MAX_ROWS = 50;
const relationName = z.string().max(63).regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/);
const pageInput = z.object({
  limit: z.coerce.number().int().default(MAX_ROWS).transform((n) => Math.min(MAX_ROWS, Math.max(1, n))),
  offset: z.coerce.number().int().min(0).default(0),
});

type Shape = { kind: 'table' | 'view' | 'projection'; columns: { name: string; type: string }[] };

export async function browse(db: Store, p: Principal, c: Circle, name: unknown, page: Record<string, string>) {
  const relation = relationName.parse(name);
  const { limit, offset } = pageInput.parse(page);
  check(!isTrashName(relation), 404, 'Table or view not found');
  const [shape] = await db.query<Shape>(
    `SELECT CASE WHEN cp.id IS NOT NULL THEN 'projection' WHEN t.relkind='v' THEN 'view' ELSE 'table' END AS kind,
      json_agg(json_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod)) ORDER BY a.attnum) AS columns
     FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
     JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped AND left(lower(a.attname),11)<>$4
     LEFT JOIN public.circle_projections cp ON cp.target_circle_id=$3 AND cp.view_name=t.relname
     WHERE n.nspname=$1 AND t.relname=$2 AND t.relkind IN ('r','v')
     GROUP BY t.oid,t.relkind,cp.id`,
    [c.schema_name, relation, c.id, trashPrefix],
  );
  const { kind, columns } = found(shape);
  // One extra row tells whether another page exists. read() applies the read-only role, timeout and byte cap.
  const result = await read(db.query, p, [c], false, `SELECT * FROM "${relation}" LIMIT ${limit + 1} OFFSET ${offset}`);
  const matched = result.matched_at_least ?? result.rows.length;
  const rows = result.rows.slice(0, limit);
  return {
    circle: c.slug, relation, kind, columns, rows, offset, limit,
    // The byte cap can end a page early, so the next page starts at offset + rows.length.
    has_more: matched > rows.length,
    truncated: result.truncated,
    truncated_by: result.truncated_by,
    untrusted_content: true,
  };
}
