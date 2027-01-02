import type { Database } from './model.ts';
import { historyRetentionDays } from './plans.ts';
import { hasSchemaStatements } from './sql-guard.ts';

// Unknown and unlimited plans have no cutoff. Always protect the full trash window.
const retention = JSON.stringify(Object.fromEntries(Object.entries(historyRetentionDays).map(([id, days]) =>
  [id, days === null ? null : Math.max(30, days)],
)));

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
    const circles = await query<{ id: string }>(
      `SELECT c.id FROM circles c JOIN workspaces w ON w.id=c.workspace_id
       WHERE $1::jsonb->>w.plan IS NOT NULL`,
      [retention],
    );
    if (!circles.length) return { dryRun, eligible: 0, compacted: 0, estimatedBytesFreed: 0 };

    // Seek by circle and cutoff before merging the candidates in age order. Lock only in the
    // outer query so SKIP LOCKED can fill the batch without locking each circle's entire backlog.
    // Recheck the plan under its share lock. Previews take neither lock.
    const batch = await query<Candidate>(
      `SELECT h.id,h.circle_id,h.sql_text,h.schema_changes IS NOT NULL AS has_schema_changes,
         CASE WHEN h.sql_text='' THEN 0 ELSE pg_column_size(h.sql_text) END AS sql_bytes,
         (SELECT coalesce(sum(coalesce(pg_column_size(d.before_diff),0) + coalesce(pg_column_size(d.after_diff),0)),0) FROM commit_changes d
          WHERE d.circle_id=h.circle_id AND d.commit_id=h.id) AS change_bytes
       FROM (
         SELECT x.id,x.created_at,c.workspace_id,w.plan
         FROM circles c JOIN workspaces w ON w.id=c.workspace_id
         CROSS JOIN LATERAL (
           SELECT id,created_at FROM commits
           WHERE circle_id=c.id AND compacted_at IS NULL
             AND created_at < coalesce($1::timestamptz,now()) - ($2::jsonb->>w.plan)::int * interval '24 hours'
           ORDER BY created_at,id
         ) x
         WHERE c.id=ANY($4::uuid[])
           AND NOT EXISTS (SELECT FROM circle_trash t WHERE t.commit_id=x.id AND t.restored_at IS NULL
             AND t.purged_at IS NULL AND t.expires_at > coalesce($1::timestamptz,now()))
         ORDER BY x.created_at,x.id
       ) candidate
       JOIN commits h ON h.id=candidate.id
       JOIN workspaces w ON w.id=candidate.workspace_id AND w.plan=candidate.plan
       WHERE h.compacted_at IS NULL
       ORDER BY candidate.created_at,candidate.id LIMIT $3
       ${dryRun ? '' : 'FOR UPDATE OF h SKIP LOCKED FOR SHARE OF w SKIP LOCKED'}`,
      [now ?? null, retention, maxCommits, circles.map(c => c.id)],
    );
    const clearSql = batch.filter(row => !row.has_schema_changes && !hasSchemaStatements(row.sql_text));
    const estimatedBytesFreed = batch.reduce((n, row) => n + Number(row.change_bytes), 0)
      + clearSql.reduce((n, row) => n + row.sql_bytes, 0);
    if (!dryRun && batch.length) {
      const ids = batch.map(row => row.id);
      await query(
        `UPDATE commit_changes d SET before_diff=NULL,after_diff=NULL FROM unnest($1::uuid[], $2::uuid[]) AS b(circle_id,id)
         WHERE d.circle_id=b.circle_id AND d.commit_id=b.id AND (d.before_diff IS NOT NULL OR d.after_diff IS NOT NULL)`,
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

/** Compact in batches until the backlog drains or the budget is spent. A started batch always finishes. */
export async function compactBacklog(db: Database, { budgetMs = 20_000, maxCommits = 250, now }:
  { budgetMs?: number; maxCommits?: number; now?: Date } = {}) {
  const deadline = Date.now() + budgetMs;
  let compacted = 0;
  for (;;) {
    const batch = await compactExpiredHistory(db, { now, maxCommits });
    compacted += batch.compacted;
    if (batch.compacted < maxCommits) return { compacted, backlog: false };
    if (Date.now() >= deadline) return { compacted, backlog: true };
  }
}
