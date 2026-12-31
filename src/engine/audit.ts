import { recordHead } from '../head-cache.ts';
import { found, type Principal, type Query } from '../model.ts';
import { assertNoSecrets } from '../secret-guard.ts';
import type { SchemaChange } from '../schema-refactor.ts';
import type { Returned } from './rows.ts';

export type SchemaMetadata = { operations: SchemaChange[]; other_ddl: boolean };

export type Written = {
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
      p.agent ? p.agent.label + (meta.attribution ? ' (' + meta.attribution + ')' : '') : null,
      p.agent?.id ?? null,
      meta.message,
      meta.sqlText,
      meta.reverts ?? null,
      meta.tablesTouched,
    ],
  );
  return id;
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
