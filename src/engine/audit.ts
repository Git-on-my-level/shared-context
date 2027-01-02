import { parseExact, takeWithin } from '../bounds.ts';
import { recordHead } from '../head-cache.ts';
import { found, type Principal, type Query } from '../model.ts';
import { assertNoSecrets } from '../secret-guard.ts';
import type { SchemaChange } from '../schema-refactor.ts';
import { boundRow, type Returned } from './rows.ts';

export type SchemaMetadata = { operations: SchemaChange[]; other_ddl: boolean };

const OVERWROTE_ROWS = 25;
const OVERWROTE_BYTES = 8192;
type Overwritten = {
  table: string;
  pk: Record<string, unknown>;
  op: 'UPDATE' | 'DELETE';
  columns: string[];
  columns_total?: number;
  last_author: string;
  last_commit_id: string;
};
type Overwrites = { overwrote?: Overwritten[]; overwrote_truncated?: true };

export type Written = Overwrites & {
  commit_id: string;
  head: number;
  parent_commit_id: string | null;
  tables_touched: string[];
  row_changes_count: number;
  truncated: boolean;
  reverts_commit_id: string | null;
  returning?: Returned[];
  schema_not_reverted?: true;
  note?: string;
  revertable?: false;
  warning?: string;
};

type CommitMetadata = {
  message: string;
  sqlText: string;
  tablesTouched: string[];
  reverts?: string | null;
  attribution?: string;
};

const AUTHOR_LABEL_MAX = 160;
function authorLabel(label: string, attribution = '') {
  const caller = attribution.slice(0, Math.max(0, AUTHOR_LABEL_MAX - label.length - 3)).trim();
  return caller ? label + ' (' + caller + ')' : label;
}

export async function insertCommit(q: Query, circleId: string, p: Principal, meta: CommitMetadata) {
  assertNoSecrets(p.agent?.label, meta.attribution);
  const id = crypto.randomUUID();
  // Keep history accounting local until the head lock, including per-row audit writes.
  await q("SELECT set_config('app.history_delta','0',true)");
  // A rolled-back preview can consume a temporary sequence value. advanceHead assigns the gap-free public head.
  // parent_commit_id and created_at are set when the head moves, so history order matches the chain.
  await q(
    `INSERT INTO commits(id,circle_id,parent_commit_id,author_user_id,author_email,author_agent_label,author_token_id,
    message,sql_text,reverts_commit_id,tables_touched,created_at,seq)
    VALUES($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp(),nextval('public.sc_commit_seq_tmp'))`,
    [
      id,
      circleId,
      p.user.id,
      p.user.email,
      p.agent ? authorLabel(p.agent.label, meta.attribution) : null,
      p.agent?.id ?? null,
      meta.message,
      meta.sqlText,
      meta.reverts ?? null,
      meta.tablesTouched,
    ],
  );
  return id;
}

// Rows this commit changed whose latest earlier change came from someone else. Call before taking the
// head lock: this commit already holds the row locks, so no other author can change them meanwhile.
export async function findOverwrites(q: Query, circleId: string, id: string, p: Principal): Promise<Overwrites> {
  const rows = await q<Omit<Overwritten, 'pk'> & { pk: string }>(
    `WITH mine AS MATERIALIZED (
       SELECT d.id,d.table_name,d.pk,d.op,coalesce(d.after_diff,d.before_diff) AS diff,
         -- A key change is audited under the new key. Look up history under the old one.
         CASE d.op WHEN 'UPDATE' THEN (SELECT jsonb_object_agg(k,coalesce(d.before_diff->k,d.pk->k))
           FROM jsonb_object_keys(d.pk) k) ELSE d.pk END AS key
       FROM commit_changes d WHERE d.circle_id=$1 AND d.commit_id=$2
     ), touched AS (
       SELECT table_name,key,min(id) AS id,(array_agg(pk ORDER BY id DESC))[1] AS pk,
         (array_agg(op ORDER BY id DESC))[1] AS op
       FROM mine GROUP BY table_name,key HAVING (array_agg(op ORDER BY id))[1]<>'INSERT'
     ), overwritten AS (
       SELECT t.*,prior.last_author,prior.last_commit_id FROM touched t CROSS JOIN LATERAL (
         SELECT h.id AS last_commit_id,coalesce(h.author_agent_label,h.author_email) AS last_author,
           h.author_token_id,h.author_user_id
         FROM commit_changes d JOIN commits h ON h.id=d.commit_id
         WHERE d.circle_id=$1 AND d.table_name=t.table_name AND d.pk=t.key AND d.commit_id<>$2
         ORDER BY d.id DESC LIMIT 1
       ) prior
       WHERE CASE WHEN $3::uuid IS NOT NULL THEN prior.author_token_id IS DISTINCT FROM $3::uuid
         ELSE prior.author_token_id IS NOT NULL OR prior.author_user_id IS DISTINCT FROM $4::uuid END
       ORDER BY t.id LIMIT ${OVERWROTE_ROWS + 1}
     )
     SELECT o.table_name AS "table",o.pk::text AS pk,o.op,o.last_author,o.last_commit_id,
       ARRAY(SELECT DISTINCT k COLLATE "C" FROM mine m,jsonb_object_keys(m.diff) k
         WHERE m.table_name=o.table_name AND m.key=o.key AND left(lower(k),11)<>'__sc_trash_' ORDER BY 1) AS columns
     FROM overwritten o ORDER BY o.id`,
    [circleId, id, p.agent?.id ?? null, p.user.id],
  );
  if (!rows.length) return {};
  // Long keys and very wide rows must not crowd out the rest of the commit response.
  const entries = rows.slice(0, OVERWROTE_ROWS).map(({ table, pk, op, columns, last_author, last_commit_id }) => ({
    table, pk: boundRow(parseExact(pk), 1024).row, op, columns: columns.slice(0, 50),
    ...(columns.length > 50 ? { columns_total: columns.length } : {}), last_author, last_commit_id,
  }));
  const { kept, truncated } = takeWithin(entries, OVERWROTE_BYTES);
  return { overwrote: kept, ...(truncated || rows.length > OVERWROTE_ROWS ? { overwrote_truncated: true } : {}) };
}

// The caller holds FOR NO KEY UPDATE on the circle and has read its current head under that lock.
export async function advanceHead(q: Query, circleId: string, id: string, head_commit_id: string | null): Promise<Written> {
  const done = found(
    (
      await q<Omit<Written, 'head'> & { head: number | string }>(
        `UPDATE commits SET parent_commit_id=$2,created_at=clock_timestamp(),
          seq=(SELECT CASE WHEN coalesce(max(seq),0) > 0 THEN max(seq) + 1 ELSE 1 END FROM commits WHERE circle_id=$3)
        WHERE id=$1
        RETURNING id AS commit_id,parent_commit_id,seq AS head,tables_touched,row_changes_count,truncated,reverts_commit_id`,
        [id, head_commit_id, circleId],
      )
    )[0],
  );
  await q(`UPDATE circles SET head_commit_id=$1,
    history_bytes=history_bytes+current_setting('app.history_delta')::bigint WHERE id=$2`, [id, circleId]);
  await q("SELECT set_config('app.history_delta','',true)");
  recordHead(q, circleId, { head: Number(done.head), head_commit_id: id, tables_touched: done.tables_touched });
  return { ...done, head: Number(done.head), ...(done.truncated && { revertable: false as const }) };
}

// Call in circle ID order when recording an operation in multiple circles.
export async function recordMetaCommit(q: Query, circleId: string, p: Principal, meta: CommitMetadata) {
  await q('SELECT id FROM circles WHERE id=$1 FOR NO KEY UPDATE', [circleId]);
  const { head_commit_id } = found((await q<{ head_commit_id: string | null }>(
    'SELECT head_commit_id FROM circles WHERE id=$1', [circleId],
  ))[0]);
  const id = await insertCommit(q, circleId, p, meta);
  return advanceHead(q, circleId, id, head_commit_id);
}
