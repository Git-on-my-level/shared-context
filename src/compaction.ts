import type { Database } from './model.ts';
import { historyRetentionDays } from './plans.ts';
import { hasSchemaStatements } from './sql-guard.ts';

// Unknown and unlimited plans have no cutoff. Always protect the full trash window.
const retention = Object.fromEntries(Object.entries(historyRetentionDays).map(([id, days]) =>
  [id, days === null ? null : Math.max(30, days)],
));

type Options = { now?: Date; maxCommits?: number; dryRun?: boolean };
type Candidate = {
  id: string;
  circle_id: string;
  sql_text: string;
  has_schema_changes: boolean;
  sql_bytes: number;
  change_bytes: string;
};

export async function compactExpiredHistory(db: Database, { now, maxCommits = 100, dryRun = false }: Options = {}) {
  if (!Number.isInteger(maxCommits) || maxCommits < 1 || maxCommits > 1000)
    throw new RangeError('maxCommits must be an integer from 1 to 1000');
  return db.transaction(async ({ query }) => {
    // Lock the plan against concurrent upgrades and the commit against reverts. The preview
    // is read-only, so it can also report eligible rows currently locked by another writer.
    const batch = await query<Candidate>(
      `SELECT h.id,h.circle_id,h.sql_text,h.schema_changes IS NOT NULL AS has_schema_changes,
         pg_column_size(h.sql_text) AS sql_bytes,
         (SELECT coalesce(sum(pg_column_size(d)),0) FROM commit_changes d
          WHERE d.circle_id=h.circle_id AND d.commit_id=h.id) AS change_bytes
       FROM commits h JOIN circles c ON c.id=h.circle_id JOIN workspaces w ON w.id=c.workspace_id
       WHERE h.compacted_at IS NULL
         AND h.created_at < coalesce($1::timestamptz,now()) - ($2::jsonb->>w.plan)::int * interval '24 hours'
         AND NOT EXISTS (SELECT FROM circle_trash t WHERE t.commit_id=h.id AND t.restored_at IS NULL
           AND t.purged_at IS NULL AND t.expires_at > coalesce($1::timestamptz,now()))
       ORDER BY h.created_at,h.id LIMIT $3
       ${dryRun ? '' : 'FOR UPDATE OF h SKIP LOCKED FOR SHARE OF w SKIP LOCKED'}`,
      [now ?? null, JSON.stringify(retention), maxCommits],
    );
    const clearSql = batch.filter(row => !row.has_schema_changes && !hasSchemaStatements(row.sql_text));
    const estimatedBytesFreed = batch.reduce((n, row) => n + Number(row.change_bytes), 0)
      + clearSql.reduce((n, row) => n + row.sql_bytes, 0);
    if (!dryRun && batch.length) {
      const ids = batch.map(row => row.id);
      await query(
        `DELETE FROM commit_changes d USING unnest($1::uuid[], $2::uuid[]) AS b(circle_id,id)
         WHERE d.circle_id=b.circle_id AND d.commit_id=b.id`,
        [batch.map(row => row.circle_id), ids],
      );
      await query(
        `UPDATE commits SET compacted_at=coalesce($1::timestamptz,now()),
           sql_text=CASE WHEN id=ANY($2::uuid[]) THEN '' ELSE sql_text END
         WHERE id=ANY($3::uuid[])`,
        [now ?? null, clearSql.map(row => row.id), ids],
      );
    }
    return { dryRun, eligible: batch.length, compacted: dryRun ? 0 : batch.length, estimatedBytesFreed };
  }, dryRun);
}
