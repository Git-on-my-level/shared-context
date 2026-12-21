import type { Query } from './model.ts';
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
