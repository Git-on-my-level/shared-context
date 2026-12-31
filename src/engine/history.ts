import { clipText, jsonBytes, LIST_BYTES, parseExact, takeWithin } from '../bounds.ts';
import {
  canWriteCircle,
  check,
  found,
  id as uuid,
  lockActiveCircle,
  type Circle,
  type Principal,
  type Query,
  type history,
} from '../model.ts';
import { historyRenames, lockSchema } from '../schema-refactor.ts';
import type { z } from 'zod';
import { readTimeout } from './session.ts';
import { RETURNING_ROWS, RETURNING_BYTES, isMarker, boundedColumn, boundedObject, boundRow } from './rows.ts';
import { type Gate, gateSql } from './gate.ts';
import type { SchemaMetadata } from './audit.ts';

const summary =
  'id,parent_commit_id,author_email,author_agent_label,author_token_id,message,tables_touched,row_changes_count,truncated,reverts_commit_id,created_at';

type History = z.infer<typeof history>;
export const compactedReason = 'History compacted past workspace plan retention window';
function revertability<T extends { truncated: boolean; compacted_at?: Date | string | null; redacted_at?: Date | string | null }>(commit: T) {
  if (commit.redacted_at)
    return { ...commit, ...(commit.compacted_at && { compacted: true }), redacted: true, revertable: false as const, warning: 'History redacted' };
  if (commit.compacted_at)
    return { ...commit, compacted: true, revertable: false as const, warning: compactedReason };
  return commit.truncated
    ? { ...commit, revertable: false as const, warning: 'Row changes exceeded the 500-row capture limit. This commit cannot be reverted.' }
    : commit;
}

// Build disjoint intervals over (head, delta id) in reverse chronological order.
// Both blame and erasure must use the same exact key, including large numerics.
async function rowPredicate(q: Query, c: Pick<Circle, 'id' | 'schema_name'>, input: History, params: unknown[]) {
  let { table, pk } = input;
  check(table && pk !== undefined && pk !== null && !Array.isArray(pk), 400, 'Supply table and pk');
  const cols = await q<{ name: string; type: string; is_pk: boolean }>(
    `SELECT a.attname AS name, format_type(a.atttypid, NULL) AS type,
      EXISTS (
        SELECT 1 FROM pg_constraint p
        WHERE p.conrelid=t.oid AND p.contype='p' AND a.attnum=ANY(p.conkey)
      ) AS is_pk
     FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
     JOIN pg_attribute a ON a.attrelid=t.oid
     WHERE n.nspname=$1 AND t.relname=$2 AND a.attnum > 0 AND NOT a.attisdropped`,
    [c.schema_name, table],
  );
  if (typeof pk !== 'object') {
    const keys = cols.filter((col) => col.is_pk);
    check(keys.length === 1, 400, 'Scalar pk requires a table with a single-column primary key. Supply pk as a record.');
    pk = { [keys[0].name]: pk };
  }
  check(Object.keys(pk).length, 400, 'Supply table and pk');
  const types = new Map(cols.map(col => [col.name, col.type]));
  const keys = Object.entries(pk).map(([name, value]) => {
    const type = types.get(name);
    const numeric = typeof value === 'string' && (type !== undefined
      ? ['bigint', 'integer', 'smallint', 'numeric'].includes(type) && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)
      : /^-?[1-9]\d{15,}$/.test(value));
    return { name, value, literal: numeric ? value : JSON.stringify(value) };
  });
  const spans = [];
  let upper = ['9223372036854775807', '9223372036854775807'];
  function span(lower: string[]) {
    const original = JSON.stringify(Object.fromEntries(keys.map(k => [k.name, k.value])));
    const numeric = '{' + keys.map(k => JSON.stringify(k.name) + ':' + k.literal).join(',') + '}';
    return { name: table, original, numeric, lo: lower[0], first_id: lower[1], hi: upper[0], last_id: upper[1] };
  }
  let reused = false;
  for (const r of (await historyRenames(q, c.id)).reverse()) {
    const boundary = [r.seq, r.boundary];
    if (!r.column_name && r.prior === table) {
      // A later table reused the vacated name. Earlier rows belong to another relation.
      spans.push(span(boundary));
      reused = true;
      break;
    }
    if (r.table_name !== table) continue;
    const key = keys.find(k => k.name === r.column_name);
    if (r.column_name && !key) continue;
    spans.push(span(boundary));
    upper = boundary;
    if (key) key.name = r.prior;
    else table = r.prior;
  }
  if (!reused && !spans.length) {
    const key = span(['0', '0']);
    const n = params.push(table, key.original, key.numeric);
    return `d.table_name=$${n - 2} AND (d.pk=$${n - 1}::jsonb OR d.pk=$${n}::jsonb)`;
  }
  if (!reused) spans.push(span(['0', '0']));
  const n = params.push(JSON.stringify(spans));
  return `EXISTS (SELECT FROM jsonb_to_recordset($${n}::jsonb)
    AS s(name text,original text,numeric text,lo bigint,first_id bigint,hi bigint,last_id bigint)
    WHERE d.table_name=s.name AND (d.pk=s.original::jsonb OR d.pk=s.numeric::jsonb)
      AND (h.seq,d.id)>(s.lo,s.first_id) AND (h.seq,d.id)<=(s.hi,s.last_id))`;
}

export async function redact(q: Query, c: Pick<Circle, 'id' | 'schema_name' | 'workspace_id'>, p: Principal, input: History) {
  check(!p.agent || canWriteCircle(p.agent, c), 403, 'Write scope required');
  await q("SET LOCAL statement_timeout = '5000ms'");
  await lockSchema(q, c.id);
  await lockActiveCircle(q, c.id);
  const access = found((await q<Gate>(gateSql, [c.id, p.user.id]))[0]);
  check((access.role === 'owner' || access.admin) && (!p.agent || access.role), 403, 'Circle owner or workspace admin required');
  check(input.commit_id || input.table, 400, 'Supply commit_id or table and pk');
  const params: unknown[] = [c.id, input.commit_id ?? null, !!input.redact_pk, p.agent ? 'agent:' + p.agent.id : 'user:' + p.user.id];
  const match = input.table ? await rowPredicate(q, c, input, params) : 'true';
  // Lock the parents before touching deltas, just like revert and compaction.
  // A partial erase disables undo of the entire batch and clears its shared text.
  const [result] = await q<{ commits: number; changes: number; redacted_at: Date; redacted_by: string }>(
    `WITH targets AS MATERIALIZED (
       SELECT h.id,h.seq FROM commits h WHERE h.circle_id=$1 AND ($2::uuid IS NULL OR h.id=$2)
       ${input.table ? `AND EXISTS (SELECT FROM commit_changes d WHERE d.circle_id=$1 AND d.commit_id=h.id AND ${match})` : ''}
       ORDER BY h.seq FOR NO KEY UPDATE
     ), erased AS (
       UPDATE commit_changes d SET before_diff=NULL,after_diff=NULL,redacted_at=now(),
         pk=CASE WHEN $3 THEN '{"$redacted":true}'::jsonb ELSE d.pk END
       FROM targets h WHERE d.circle_id=$1 AND d.commit_id=h.id AND ${match} RETURNING d.id
     ), marked AS (
       UPDATE commits c SET sql_text='',message='[redacted]',redacted_at=now(),redacted_by=$4,
         schema_changes=CASE WHEN schema_changes IS NOT NULL THEN jsonb_set(schema_changes,'{operations}',
           coalesce((SELECT jsonb_agg(op ORDER BY ord)
             FROM jsonb_array_elements(schema_changes->'operations') WITH ORDINALITY a(op,ord)
             WHERE op->'undo'->>'kind' IN ('rename_table','rename_column')), '[]')) END
       FROM targets h WHERE c.id=h.id RETURNING c.id
     ) SELECT count(*)::int AS commits,(SELECT count(*)::int FROM erased) AS changes,
         now() AS redacted_at,$4::text AS redacted_by FROM marked`, params,
  );
  check(result.commits > 0, 404, 'No matching history');
  return { ...result, redacted: true, revertable: false, commit_id: input.commit_id };
}

export async function log(q: Query, c: Circle, input: History, metadata: Record<string, unknown> = {}) {
  const blame = input.action === 'blame';
  check(input.token_id === undefined || uuid.safeParse(input.token_id).success, 400, 'Invalid token_id UUID');
  const params: unknown[] = [c.id, input.author ?? null, input.limit ?? (blame ? null : 30), input.agent ?? null, input.token_id ?? null];
  // Match the stored label first. A token's literal label can itself end in parentheses.
  const agentFilter = `AND (
    $4::text IS NULL OR lower(author_agent_label)=lower($4) OR (
      NOT EXISTS (SELECT 1 FROM agent_tokens t WHERE t.id=h.author_token_id AND lower(t.label)=lower(h.author_agent_label))
      AND lower($4) IN (lower(regexp_replace(author_agent_label,' \\([^()]+\\)$','')),
        lower(regexp_replace(author_agent_label,'^.* \\(([^()]+)\\)$','\\1')))
    )
  )`;
  if (blame || input.agent !== undefined) await q(readTimeout);
  try {
    const match = blame ? await rowPredicate(q, c, input, params) : '';
    const offset = params.push(input.offset ?? 0);
    const commits = await q<Record<string, unknown> & { truncated: boolean; head: number | string }>(
      `SELECT seq AS head,compacted_at,redacted_at,redacted_by,${summary} FROM commits h WHERE circle_id=$1 AND ($2::text IS NULL OR author_email=$2 OR lower(author_agent_label)=lower($2))
      ${agentFilter}
      AND ($5::uuid IS NULL OR author_token_id=$5)
      ${blame ? `AND EXISTS (SELECT 1 FROM commit_changes d WHERE d.circle_id=$1 AND d.commit_id=h.id AND ${match})` : ''}
      ORDER BY seq DESC LIMIT $3 OFFSET $${offset}`,
      params,
    );
    let clipped = false;
    const budget = LIST_BYTES - jsonBytes({ ...metadata, commits: [], truncated: true });
    const rows = commits.map((commit) => {
      const message = typeof commit.message === 'string' ? clipText(commit.message, 2048) : commit.message;
      clipped ||= message !== commit.message;
      return revertability({ ...commit, head: Number(commit.head), message });
    });
    if (rows.length && jsonBytes(rows[0]) > budget) {
      boundRow(rows[0], budget);
      clipped = true;
    }
    const { kept, truncated } = takeWithin(rows, budget);
    const labels = input.agent !== undefined && !commits.length
      ? await q<{ label: string }>(
          `SELECT author_agent_label AS label FROM commits WHERE circle_id=$1 AND author_agent_label IS NOT NULL
           GROUP BY author_agent_label ORDER BY max(seq) DESC LIMIT 10`,
          [c.id],
        )
      : undefined;
    return { commits: kept, ...(labels ? { known_agent_labels: labels.map(({ label }) => label) } : {}),
      ...(truncated || clipped ? { truncated: true } : {}) };
  } finally {
    if (blame || input.agent !== undefined) await q('RESET statement_timeout').catch(() => {});
  }
}
type DiffChange = { payload: string | null };

export async function diff(q: Query, c: Circle, id: string, provenance: Record<string, unknown> = {}, byteBudget = RETURNING_BYTES, page: Pick<History, 'offset' | 'limit'> = {}) {
  const commit = found(
    (await q<Record<string, unknown> & { truncated: boolean; head: number | string }>(
      `SELECT seq AS head,compacted_at,redacted_at,redacted_by,${summary.replace('tables_touched', boundedColumn('to_json(tables_touched)') + ' AS tables_touched')},
        ${boundedColumn('to_json(sql_text)')} AS sql_text,
        ${boundedColumn('to_json(schema_changes)')} AS schema_changes
       FROM commits WHERE circle_id=$1 AND id=$2`,
      [c.id, id],
    ))[0],
  );
  // Expose actions, never internal undo SQL, object IDs or hidden schema names.
  const metadata = commit.schema_changes as SchemaMetadata | null;
  if (metadata && !isMarker(metadata)) {
    commit.schema_changes = metadata.operations.map(({ table, action, undo, at }) => ({
      table, action, at, ...('name' in undo && { name: undo.name }), ...('column' in undo && { column: undo.column }),
    }));
  } else if (!metadata) delete commit.schema_changes;
  const images = ['pk', 'before_diff', 'after_diff'] as const;
  const changes = await q<DiffChange>(
    `WITH bounded_diff AS (SELECT id,table_name,op,${images.map((key) =>
      `CASE WHEN ${key} IS NOT NULL THEN ${boundedObject(key + '::json', true)} END AS ${key}`).join(',')}
     FROM commit_changes WHERE circle_id=$1 AND commit_id=$2 ORDER BY id LIMIT $3 OFFSET $4)
     SELECT CASE WHEN seq=1 OR used <= ${RETURNING_BYTES} THEN payload::text END AS payload
     FROM (SELECT row_number() OVER (ORDER BY id) AS seq,
       sum(octet_length(payload::text)) OVER (ORDER BY id) AS used, payload
       FROM (SELECT id,row_to_json(bounded_diff) AS payload FROM bounded_diff) p) b ORDER BY seq`,
    [c.id, id, page.limit ?? RETURNING_ROWS, page.offset ?? 0],
  );
  const result = { ...provenance, commit: revertability({ ...commit, head: Number(commit.head) }), changes: [] as Record<string, unknown>[],
    truncated: commit.truncated || isMarker(commit.schema_changes) || isMarker(commit.sql_text) || isMarker(commit.tables_touched) };
  let remaining = byteBudget - jsonBytes({ ...result, truncated: false });
  for (const { payload } of changes) {
    if (!payload) {
      result.truncated = true;
      break;
    }
    const { id: _id, ...change }: Record<string, unknown> = parseExact(payload);
    const keys = images.filter((key) => change[key] != null);
    const overhead = jsonBytes({ ...change, ...Object.fromEntries(keys.map((key) => [key, null])) })
      - keys.length * 4 + Number(result.changes.length > 0);
    // Keep both row images available when the first change alone exceeds the response budget.
    const ceiling = Math.floor((remaining - overhead) / Math.max(1, keys.length));
    if (ceiling < 2) {
      result.truncated = true;
      break;
    }
    let clipped = false;
    for (const key of keys) {
      const row = change[key] as Record<string, unknown>;
      const bounded = boundRow(row, result.changes.length ? RETURNING_BYTES : ceiling);
      change[key] = bounded.row;
      clipped ||= bounded.truncated;
    }
    const cost = jsonBytes(change) + Number(result.changes.length > 0);
    if (cost > remaining) {
      result.truncated = true;
      break;
    }
    result.changes.push(change);
    remaining -= cost;
    result.truncated ||= clipped;
  }
  return result;
}
