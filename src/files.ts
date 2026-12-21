import type { Circle, Query, Register } from './model.ts';
import type { Storage } from './s3.ts';

const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
// Presigned PUT URLs last minutes, so a row still pending after this long was abandoned.
export const PENDING_TTL_MS = 2 * 60 * 60 * 1000;
const SWEEP_LIMIT = 25;

// Opportunistic cleanup of abandoned uploads in one circle. Never throws: a failure here must not break the request
// that triggered it. A savepoint keeps a failed statement from aborting the surrounding transaction.
export async function sweepExpiredPendingFiles(q: Query, s3: Storage, circleId: string): Promise<number> {
  try {
    await q('SAVEPOINT sweep_pending');
    let swept: { s3_key: string }[];
    try {
      swept = await q<{ s3_key: string }>(
        `DELETE FROM files WHERE id IN (
          SELECT id FROM files WHERE circle_id=$1 AND status='pending' AND created_at < $2
          ORDER BY created_at LIMIT ${SWEEP_LIMIT}) RETURNING s3_key`,
        [circleId, new Date(Date.now() - PENDING_TTL_MS).toISOString()],
      );
      await q('RELEASE SAVEPOINT sweep_pending');
    } catch (error) {
      await q('ROLLBACK TO SAVEPOINT sweep_pending').catch(() => undefined);
      await q('RELEASE SAVEPOINT sweep_pending').catch(() => undefined);
      throw error;
    }
    // A client may have PUT bytes without finalizing; remove them too, best effort.
    await Promise.allSettled(swept.map((f) => s3.delete(f.s3_key)));
    return swept.length;
  } catch {
    return 0;
  }
}

// Which of these file ids appear in the circle's own files table. null means the circle has no usable files table.
export async function registeredIds(q: Query, schema: string, ids: string[]): Promise<Set<string> | null> {
  if (!ids.length) return new Set();
  try {
    await q('SAVEPOINT registered_files');
    try {
      const rows = await q<{ id: string }>(
        'SELECT file_id::text AS id FROM ' + quote(schema) + '.files WHERE file_id::text=ANY($1::text[])',
        [ids],
      );
      await q('RELEASE SAVEPOINT registered_files');
      return new Set(rows.map((r) => r.id));
    } catch (error) {
      await q('ROLLBACK TO SAVEPOINT registered_files').catch(() => undefined);
      await q('RELEASE SAVEPOINT registered_files').catch(() => undefined);
      throw error;
    }
  } catch {
    return null;
  }
}

const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'";
// One upsert into the circle's built-in files table. Fields left out of register keep their stored value.
export function registerSql(file: { id: string; filename: string; mime_type: string }, r: Register) {
  const set: [string, string][] = [['mime_type', literal(file.mime_type)]];
  if (r.title !== undefined) set.push(['title', literal(r.title)]);
  if (r.tags !== undefined) set.push(['tags', literal(r.tags.join(','))]);
  if (r.owned_by !== undefined) set.push(['owned_by', literal(r.owned_by)]);
  if (r.notes !== undefined) set.push(['notes', literal(r.notes)]);
  const cols = [['file_id', literal(file.id)], ['title', literal(r.title ?? file.filename)], ...set.filter(([c]) => c !== 'title')];
  return (
    'INSERT INTO files(' + cols.map(([c]) => c).join(',') + ') VALUES (' + cols.map(([, v]) => v).join(',') + ')' +
    ' ON CONFLICT (file_id) DO UPDATE SET ' + set.map(([c]) => c + '=EXCLUDED.' + c).join(',')
  );
}

// Run a cheap probe in a savepoint; any failure (missing table, timeout) yields null instead of failing the request.
async function probe<T>(q: Query, name: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    await q('SAVEPOINT ' + name);
    try {
      const value = await fn();
      await q('RELEASE SAVEPOINT ' + name);
      return value;
    } catch (error) {
      await q('ROLLBACK TO SAVEPOINT ' + name).catch(() => undefined);
      await q('RELEASE SAVEPOINT ' + name).catch(() => undefined);
      throw error;
    }
  } catch {
    return null;
  }
}
export type StaleReason = 'no_v_stale_queue' | 'unavailable';
// stale_reason is present only when stale_count is null: no_v_stale_queue when the circle has no v_stale_queue view,
// unavailable when the view exists but counting it failed or timed out.
export type Freshness = { last_commit_at: string | null; stale_count: number | null; stale_reason?: StaleReason; unregistered_files_count: number | null };
// What is growing versus stale, in three numbers per circle. Each is null when it cannot be known cheaply:
// stale_count needs a v_stale_queue view, unregistered_files_count needs the built-in files table.
export async function freshness(q: Query, c: Circle, tables: { name: string; kind: string }[]): Promise<Freshness> {
  const schema = quote(c.schema_name);
  const has = (name: string, kind: string) => tables.some((t) => t.name === name && t.kind === kind);
  const last = c.head_commit_id
    ? await probe(q, 'fresh_commit', async () =>
        (await q<{ at: string | Date }>('SELECT created_at AS at FROM commits WHERE id=$1', [c.head_commit_id]))[0]?.at ?? null,
      )
    : null;
  const stale = has('v_stale_queue', 'view')
    ? await probe(q, 'fresh_stale', async () => {
        await q("SELECT set_config('statement_timeout','1500ms',true)");
        return Number((await q<{ n: number }>('SELECT count(*)::int AS n FROM ' + schema + '.v_stale_queue'))[0].n);
      })
    : null;
  const unregistered = has('files', 'table')
    ? await probe(q, 'fresh_files', async () =>
        Number(
          (
            await q<{ n: number }>(
              "SELECT count(*)::int AS n FROM files f WHERE f.circle_id=$1 AND f.status='ready' AND NOT EXISTS (SELECT 1 FROM " +
                schema + '.files r WHERE r.file_id::text=f.id::text)',
              [c.id],
            )
          )[0].n,
        ),
      )
    : null;
  const stale_reason: StaleReason | undefined = stale !== null ? undefined : has('v_stale_queue', 'view') ? 'unavailable' : 'no_v_stale_queue';
  return {
    last_commit_at: last ? new Date(last).toISOString() : null,
    stale_count: stale,
    ...(stale_reason ? { stale_reason } : {}),
    unregistered_files_count: unregistered,
  };
}
