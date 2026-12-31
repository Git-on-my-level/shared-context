import { jsonBytes, parseExact } from '../bounds.ts';
import type { Query } from '../model.ts';

export const RETURNING_ROWS = 500;
export const RETURNING_BYTES = 32768;
const COLUMN_BYTES = 8192;

const marker = (bytes: number) => ({ $truncated_bytes: bytes });
export const isMarker = (value: unknown) =>
  typeof value === 'object' && value !== null && '$truncated_bytes' in value;

export function boundedColumn(value: string, cellBytes = COLUMN_BYTES) {
  const size = `octet_length(${value}::text)`;
  return `CASE WHEN ${size} > ${cellBytes}
    THEN json_build_object('$truncated_bytes', ${size}) ELSE ${value} END`;
}

export function boundedObject(source: string, visibleOnly = false, cellBytes = COLUMN_BYTES) {
  return `coalesce((SELECT json_object_agg(key, ${boundedColumn('value', cellBytes)} ORDER BY position)
    FROM json_each(${source}) WITH ORDINALITY AS col(key, value, position)${visibleOnly ? " WHERE left(lower(key),11)<>'__sc_trash_'" : ''}), '{}'::json)`;
}

export function boundRow(row: Record<string, unknown>, ceiling: number) {
  let bytes = jsonBytes(row);
  const truncated = Object.values(row).some(isMarker);
  if (bytes <= ceiling) return { row, bytes, truncated };

  const keys = Object.keys(row);
  const identifying = new Set([keys[0], 'id', 'key', 'slug', 'name']);
  const columns = keys.map((key) => ({ key, size: jsonBytes(row[key]) }))
    .sort((a, b) => b.size - a.size);
  let count = keys.length;
  for (const preserve of [false, true]) {
    const candidates = columns.filter(({ key }) => identifying.has(key) === preserve);
    for (const { key, size } of candidates) {
      if (bytes <= ceiling) break;
      const replacement = marker(size);
      const savings = size - jsonBytes(replacement);
      if (savings <= 0 || isMarker(row[key])) continue;
      row[key] = replacement;
      bytes -= savings;
    }
    // Column names and markers can themselves exceed the ceiling.
    for (const { key } of candidates) {
      if (bytes <= ceiling) break;
      bytes -= jsonBytes(key) + 1 + jsonBytes(row[key]) + Number(count > 1);
      count--;
      delete row[key];
    }
  }
  return { row, bytes, truncated: true };
}

export async function boundRows(
  q: Query,
  sql: string,
  params: unknown[] | undefined,
  { rows: rowBudget = RETURNING_ROWS, bytes: byteBudget = RETURNING_BYTES, returning = false, cellBytes }:
    { rows?: number; bytes?: number; returning?: boolean; cellBytes?: number } = {},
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
      SELECT row_number() OVER () AS seq, ${boundedObject('row_to_json(r.*)', false, cellBytes)}::text AS payload
      FROM (SELECT * FROM ${source} AS sampled LIMIT ${Math.max(1, rowBudget) + 1}) AS r
    ) AS bounded ORDER BY seq`,
    params,
  );
  const rows: unknown[] = [];
  let bytes = 0;
  let clippedBytes = false;
  for (const { payload } of out) {
    if (payload === null) break;
    // Preserve the existing first-match behavior for RETURNING even after an earlier statement
    // spends the shared budget, while keeping each individual row bounded.
    const ceiling = Math.min(RETURNING_BYTES, rows.length === 0 && byteBudget < 4
      ? RETURNING_BYTES - 2 : byteBudget - bytes - (rows.length ? 1 : 2));
    if (ceiling < 2) {
      clippedBytes = true;
      break;
    }
    const bounded = boundRow(parseExact(payload), ceiling);
    bytes += bounded.bytes + (rows.length ? 1 : 2);
    rows.push(bounded.row);
    clippedBytes ||= bounded.truncated;
  }
  const row_count = returning ? Number(out[0]?.total ?? 0) : out.length;
  const truncated_by = clippedBytes || (rows.length < row_count && rows.length < Math.max(1, rowBudget))
    ? 'bytes' as const
    : rows.length < row_count ? 'rows' as const : undefined;
  return {
    rows, bytes, row_count, truncated: truncated_by !== undefined,
    ...(truncated_by ? { truncated_by, returned: rows.length } : {}),
  };
}
export type Returned = Omit<Awaited<ReturnType<typeof boundRows>>, 'bytes'> & { statement: number };
