import { identifier as quote } from './schema-refactor.ts';

export type ReviewTable = { name: string; kind: string; has_review_by: boolean; review_columns: string[]; has_status: boolean };

// review_by and expires_at both mark when a row stops being current.
const deadlines = `FROM pg_attribute a WHERE a.attrelid=t.oid AND a.attname IN ('review_by','expires_at')
  AND a.attnum>0 AND NOT a.attisdropped
  AND a.atttypid IN ('timestamptz'::regtype,'timestamp'::regtype,'date'::regtype)`;
export const reviewColumn = `EXISTS (SELECT 1 ${deadlines})`;
// has_review_by is true for either column. review_columns names those present.
export const reviewFlags = `${reviewColumn} AS has_review_by,
  ARRAY(SELECT a.attname::text ${deadlines} ORDER BY a.attnum) AS review_columns,
  EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=t.oid AND a.attname='status'
    AND a.attnum>0 AND NOT a.attisdropped
    AND a.atttypid IN ('text'::regtype,'varchar'::regtype)) AS has_status`;

// One bounded statement per circle. Radar also uses the scan for ordinary row counts.
export function reviewCounts(schema: string, tables: ReviewTable[]) {
  return tables.map((t, i) => {
    const eligible = t.has_status
      ? " AND (status IS NULL OR lower(status) NOT IN ('archived','closed','retired','superseded','revoked'))" : '';
    const any = (test: string) => '(' + t.review_columns.map(column => column + test).join(' OR ') + ')';
    const count = (condition: string) => `count(CASE WHEN ${condition} THEN 1 END)::float8`;
    return `SELECT ${i} AS i,count(*)::float8 AS n,
      ${t.has_review_by ? count(any(' IS NOT NULL') + eligible) : 'NULL::float8'} AS tracked,
      ${t.has_review_by ? count(any('<now()') + eligible) : 'NULL::float8'} AS stale,
      ${t.has_status ? count("status='active'") : 'NULL::float8'} AS active
      FROM ${quote(schema)}.${quote(t.name)}`;
  }).join(' UNION ALL ');
}
