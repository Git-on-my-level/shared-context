import { largestFit, parseExact, takeWithin } from '../bounds.ts';
import { check, Problem, type Circle, type Principal, type Query, type TransactionOptions } from '../model.ts';
import { guardQuery, readTables } from '../sql-guard.ts';
import { checkLegacyViews, identifier as quote } from '../schema-refactor.ts';
import { shared, readTimeout, enter, identify, resetSession } from './session.ts';
import { boundRow, boundRows, RETURNING_BYTES } from './rows.ts';

export const truncationHint = (by?: 'bytes' | 'rows') =>
  (by === 'bytes' ? 'Byte limit reached. Select fewer or narrower columns, or page: ' : 'Row limit reached. Page: ') +
  'ORDER BY <key> with WHERE <key> > $1 LIMIT N, passing the last key returned.';

// Accept ISO text, PostgreSQL text and Date values. Values without a zone are UTC, as in the database session.
function timestamp(value: unknown) {
  if (value instanceof Date) return value.getTime();
  const match = typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?) ?(?:(Z)|([+-]\d{2})(?::?(\d{2}))?)?)?$/i.exec(value);
  if (!match) return NaN;
  const [, day, time = '00:00:00', , hours, minutes = '00'] = match;
  return Date.parse(day + 'T' + time + (hours ? hours + ':' + minutes : 'Z'));
}

// Flag past expires_at values beside the rows, which stay exactly as the SQL returned them.
export function expiredRows(rows: unknown[]) {
  const now = Date.now();
  const indices = rows.flatMap((row, i) => timestamp((row as Record<string, unknown>).expires_at) < now ? [i] : []);
  return indices.length ? { expired_rows: { count: indices.length, column: 'expires_at' as const, indices } } : {};
}

export const cursorOf = (selected: Circle[], multi: boolean) => multi
  ? { heads: Object.fromEntries(selected.map(c => [c.slug, Number(c.head)])) }
  : { head: Number(selected[0].head) };

function sqlAliases(selected: Circle[], multi: boolean) {
  const aliases = new Map<string, string>();
  if (multi)
    for (const c of selected) {
      const alias = c.slug.replaceAll('-', '_');
      check(!aliases.has(alias), 400, 'Duplicate SQL circle alias "' + alias + '". Query these circles separately.');
      aliases.set(alias, quote('r_' + c.schema_name));
    }
  return aliases;
}

/** Transaction mode for readBatch: every statement, including the head lookup, sees one snapshot. */
export const readSnapshot: TransactionOptions = { readOnly: true, repeatableRead: true };

/** The caller owns a readSnapshot transaction. Errors name the zero-based query as `statement`, like commit. */
export async function readBatch(
  q: Query, p: Principal, selected: Circle[], multi: boolean,
  queries: { name?: string; sql: string; params?: unknown[] }[], maxCellBytes?: number,
) {
  async function at<T>(statement: number, run: () => T | Promise<T>) {
    try {
      return await run();
    } catch (error) {
      if (error instanceof Problem) {
        error.message = `queries[${statement}]: ${error.message}`;
        error.details.statement = statement;
      } else if (error instanceof Error) Object.assign(error, { statement });
      throw error;
    }
  }
  // Reject the whole batch before running any of it.
  const aliases = sqlAliases(selected, multi);
  for (const [i, { sql }] of queries.entries()) await at(i, () => guardQuery(sql, aliases));
  const results = [];
  for (const [i, { name, sql, params }] of queries.entries())
    results.push({ ...(name === undefined ? {} : { name }), ...await at(i, () => readRows(q, p, selected, multi, sql, params, maxCellBytes)) });
  return results;
}

/** Clip the largest results first, so small ones come back whole. */
export function fitResults<T extends Awaited<ReturnType<typeof readBatch>>[number]>(results: T[], fits: (results: T[]) => boolean) {
  if (fits(results)) return results;
  const clip = (share: number) => results.map((result) => {
    const { kept, truncated } = takeWithin(result.rows, share);
    if (!truncated) return result;
    const rows = kept.length ? kept : [boundRow({ ...result.rows[0] as Record<string, unknown> }, Math.max(2, share)).row];
    const { expired_rows: _, rows: original, ...rest } = result;
    return {
      ...rest, ...expiredRows(rows), hint: truncationHint('bytes'), truncated: true, truncated_by: 'bytes', returned: rows.length,
      matched_at_least: result.matched_at_least ?? original.length, rows,
    } as T;
  });
  check(fits(clip(0)), 400, 'Query metadata exceeds 32 KiB');
  return clip(largestFit(RETURNING_BYTES, share => fits(clip(share))));
}

export async function read(...args: Parameters<typeof readRows>) {
  const [, , selected, multi] = args;
  return { ...cursorOf(selected, multi), ...await readRows(...args) };
}

async function readRows(
  q: Query,
  p: Principal,
  selected: Circle[],
  multi: boolean,
  sql: string,
  params: unknown[] = [],
  maxCellBytes?: number,
  { deadlineMs, byteBudget }: { deadlineMs?: number; byteBudget?: number } = {},
) {
  const first = selected[0];
  const mirror = multi || first.shared_executor;
  const statement = guardQuery(sql, sqlAliases(selected, multi));
  // A shared wall-clock deadline (epoch ms) means EVERY subsequent SQL statement in this read()
  // runs with statement_timeout set to the remaining budget, not the original full budget. Without
  // this, Postgres would let each statement — checkAmbiguousTables, checkLegacyViews, the metadata
  // set_config calls, enter(), and the final SELECT — spend the full budget independently, so a
  // slow view-check followed by a slow SELECT could spend the budget multiple times.
  const tick = deadlineMs !== undefined
    ? async <T>(call: () => Promise<T>): Promise<T> => {
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) {
          // Emulate Postgres' statement_timeout cancel so the per-table search catch (which keys on
          // code === '57014') treats a client-side deadline hit exactly like a server-side one.
          const err = new Error('read: deadline exceeded') as Error & { code: string };
          err.code = '57014';
          throw err;
        }
        await q(`SET LOCAL statement_timeout = '${Math.max(1, Math.floor(remaining))}ms'`);
        if (deadlineMs - Date.now() <= 0) {
          const err = new Error('read: deadline exceeded') as Error & { code: string };
          err.code = '57014';
          throw err;
        }
        return await call();
      }
    : async <T>(call: () => Promise<T>): Promise<T> => await call();
  try {
    if (multi) await tick(() => checkAmbiguousTables(q, selected, statement));
    if (deadlineMs === undefined) await q(readTimeout);
    await tick(() => checkLegacyViews(q, selected.map(c => c.schema_name), readTables(sql).map(ref => ref.table)));
    await tick(() => identify(q, p, mirror ? { readIds: selected.map(c => c.id).join(',') } : undefined));
    await tick(() => enter(q, mirror ? shared : first.role_name, (mirror ? 'r_' : '') + first.schema_name, !mirror));
    const { bytes: _, row_count, rows, ...result } = await tick(() => boundRows(q, statement, params,
      { cellBytes: maxCellBytes, ...(byteBudget !== undefined ? { bytes: byteBudget } : {}) }));
    return {
      ...expiredRows(rows), ...(result.truncated ? { hint: truncationHint(result.truncated_by) } : {}),
      ...result, ...(result.truncated ? { matched_at_least: row_count } : {}), rows,
    };
  } finally {
    // Release role and schema search_path so a later read() in the same transaction starts clean.
    await resetSession(q, mirror).catch(() => {});
  }
}

// The caller owns a repeatable-read, read-only transaction and one savepoint per relation so multi-page
// keyed exports stay on a single database snapshot. Keep rows encoded in pages so a 16 MiB export never
// needs a second, expanded JS object tree.
export async function exportRows(
  q: Query, p: Principal, c: Circle, table: string, columns: string[], keys: string[], budget: number, deadline: number,
) {
  const mirror = c.shared_executor;
  const pageSize = 512;
  const pageBytes = 512 * 1024;
  const pages: Uint8Array<ArrayBuffer>[] = [];
  const encoder = new TextEncoder();
  const order = keys.map(quote).join(',');
  // Preserve PostgreSQL cursor precision (including bigint and sub-millisecond timestamps).
  const key = keys.length ? 'json_build_array(' + keys.map(k => 'r.' + quote(k) + '::text').join(',') + ')' : 'NULL';
  const source = `SELECT ${columns.map(quote).join(',')} FROM ${quote(table)}`;
  let cursor: string[] = [];
  let bytes = 0;
  let truncated = false;
  try {
    await q(readTimeout);
    await checkLegacyViews(q, [c.schema_name], [table]);
    await identify(q, p, mirror ? { readIds: c.id } : undefined);
    await enter(q, mirror ? shared : c.role_name, (mirror ? 'r_' : '') + c.schema_name, !mirror);
    // A forward-only portal keeps one stable order for views and keyless relations.
    if (!keys.length) await q(`DECLARE sc_export NO SCROLL CURSOR FOR
      SELECT CASE WHEN sum(octet_length(payload)+1) OVER (ROWS UNBOUNDED PRECEDING) <= ${budget + 1}
        THEN payload END AS payload FROM (SELECT row_to_json(r.*)::text AS payload FROM (${source}) r) s`);
    while (true) {
      if (Date.now() >= deadline) { truncated = true; break; }
      const where = cursor.length ? ` WHERE (${order}) > (${cursor.map((_, i) => '$' + (i + 1)).join(',')})` : '';
      // Bound the wire result before transferring large values to the Worker.
      const remaining = budget - bytes + Number(!pages.length);
      // For keyed tables, a page may end early at 512 KiB. Always allow one
      // larger row if it fits the export, then resume from its exact key.
      const rows = await q<{ payload: string | null; next_key: string[]; page_full?: boolean }>(keys.length ? `
        SELECT CASE WHEN used <= ${remaining} AND (used <= ${pageBytes} OR used = octet_length(payload)+1)
          THEN payload END AS payload, next_key, used > ${pageBytes} AND used <= ${remaining} AS page_full FROM (
          SELECT payload,next_key,sum(octet_length(payload)+1) OVER (ROWS UNBOUNDED PRECEDING) AS used
          FROM (SELECT row_to_json(r.*)::text AS payload, ${key} AS next_key
            FROM (${source}${where} ORDER BY ${order} LIMIT ${pageSize}) r) s
        ) bounded` : `FETCH FORWARD ${pageSize} FROM sc_export`, cursor);
      const batch: string[] = [];
      let pageFull = false;
      for (const row of rows) {
        if (row.payload === null) {
          pageFull = !!row.page_full;
          truncated = !pageFull;
          break;
        }
        const text = JSON.stringify(parseExact(row.payload));
        const size = encoder.encode(text).length + Number(bytes > 0);
        if (bytes + size > budget) { truncated = true; break; }
        bytes += size;
        batch.push(text);
        if (keys.length) cursor = row.next_key;
      }
      if (batch.length) pages.push(encoder.encode((pages.length ? ',' : '') + batch.join(',')));
      if (truncated || (!pageFull && rows.length < pageSize)) break;
    }
    if (!keys.length) await q('CLOSE sc_export');
    return { pages, bytes, truncated };
  } finally {
    await resetSession(q, mirror).catch(() => {});
  }
}

async function checkAmbiguousTables(q: Query, circles: Circle[], statement: string) {
  const bySchema = new Map(circles.map((c) => ['r_' + c.schema_name, c.slug.replaceAll('-', '_')]));
  if (bySchema.size < 2) return;
  const tables = readTables(statement).filter((ref) => ref.qualifier === null).map((ref) => ref.table);
  if (!tables.length) return;
  const matches = await q<{ name: string; schemas: string[] }>(
    `SELECT c.relname AS name,array_agg(n.nspname ORDER BY n.nspname) AS schemas
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=ANY($1::text[]) AND c.relname=ANY($2::text[]) AND c.relkind IN ('r','v')
     GROUP BY c.relname HAVING count(*) > 1 ORDER BY c.relname`,
    [[...bySchema.keys()], tables],
  );
  if (matches.length) {
    const [{ name, schemas }] = matches;
    const aliases = schemas.map((schema) => bySchema.get(schema)!).sort();
    const table = name === name.toLowerCase() ? name : quote(name);
    throw new Problem(400,
      `Table "${name}" exists in circles ${aliases.join(' and ')}. Qualify it as ${aliases.map((alias) => alias + '.' + table).join(' or ')}.`,
    );
  }
}
