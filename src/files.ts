import { reviewCounts, type ReviewTable } from './review.ts';
import { check, Problem, type FileRow, type Store, savepoint, timedProbe, type Circle, type Query, type Register } from './model.ts';
import { clipText } from './bounds.ts';
import { identifier as quote } from './schema-refactor.ts';
import { gone, HASH_MAX_BYTES, type Storage } from './s3.ts';

export type VerifiedUpload = { file: FileRow; sha256: string | null };

// Called only after releasing the read transaction, including for the optional full-object hash.
export async function verifyUpload(s3: Storage, f: FileRow, expectedHash?: string): Promise<VerifiedUpload> {
  const seen = await s3.verify(f.s3_key, f);
  if (!seen.ok)
    throw new Problem(409, 'Upload missing or metadata mismatch', {
      reason: seen.reason,
      expected_size: seen.expected_size,
      actual_size: seen.actual_size,
      expected_mime: seen.expected_mime,
      actual_mime: seen.actual_mime,
      storage_status: seen.status,
    });
  check(
    !expectedHash || f.size_bytes <= HASH_MAX_BYTES,
    400,
    'sha256 can only be verified for files up to ' + HASH_MAX_BYTES / 1024 / 1024 + ' MiB; omit it for larger files',
  );
  // Files up to the cap are hashed from storage, so a stored sha256 is always verified, never just declared.
  let sha256: string | null = null;
  if (f.size_bytes <= HASH_MAX_BYTES) {
    sha256 = await s3.sha256(f.s3_key);
    if (expectedHash) {
      check(sha256, 502, 'Could not read the upload to verify sha256; retry finalize_upload');
      if (sha256 !== expectedHash)
        throw new Problem(409, 'sha256 does not match the uploaded bytes', {
          code: 'sha256_mismatch',
          expected_sha256: expectedHash,
          actual_sha256: sha256,
        });
    }
  }
  return { file: f, sha256 };
}

// Presigned PUT URLs last minutes, so a row still pending after this long was abandoned.
export const PENDING_TTL_MS = 2 * 60 * 60 * 1000;
const SWEEP_LIMIT = 25;

// Hidden rows hold their keys until S3 confirms deletion. A failed cleanup or
// lost response is safe to retry because every key includes the immutable file UUID.
// The files row goes last, once no version of it is left to clean up.
export function deleteAfterCommit(db: Pick<Store, 'afterCommit'>, s3: Storage, objects: { id: string; s3_key: string }[], explicit = false) {
  if (!objects.length) return;
  db.afterCommit(async database => {
    const removed: string[] = [];
    let failed: { id: string; status: number } | undefined;
    for (let i = 0; i < objects.length; i += 6) {
      await Promise.all(objects.slice(i, i + 6).map(async ({ id, s3_key }) => {
        const status = await s3.delete(s3_key).catch(() => 0);
        if (gone(status)) removed.push(s3_key);
        else failed ??= { id, status };
      }));
    }
    if (removed.length) await database.transaction(async store => {
      await store.query("DELETE FROM file_versions WHERE status='deleted' AND s3_key=ANY($1::text[])", [removed]);
      await store.query(`DELETE FROM files WHERE status='deleted' AND s3_key=ANY($1::text[])
        AND NOT EXISTS (SELECT 1 FROM file_versions v WHERE v.file_id=files.id)`, [removed]);
    }).catch(() => {}); // A later sweep can confirm the missing objects again.
    if (failed && explicit) throw new Problem(502,
      'Storage delete failed' + (failed.status ? ' (HTTP ' + failed.status + ')' : '') + '. Database deletion committed. Retry delete with the same file_id.',
      { code: 'storage_delete_pending', file_id: failed.id, retryable: true });
  });
}

// Every object of one file, including pending replacements.
export const fileObjects = (q: Query, id: string) => q<{ id: string; s3_key: string }>(
  `SELECT id,s3_key FROM files WHERE id=$1
   UNION SELECT file_id AS id,s3_key FROM file_versions WHERE file_id=$1`, [id]);

// Copy the files head into its file_versions row. The head is authoritative: a Worker older than
// migration 034 may have written it without touching file_versions. Caller holds the files row lock.
export const recordHead = (q: Query, id: string) => q(
  `INSERT INTO file_versions(file_id,circle_id,version,s3_key,filename,mime_type,size_bytes,sha256,status,uploaded_by,created_at,finalized_at)
   SELECT id,circle_id,version,s3_key,filename,mime_type,size_bytes,sha256,status,uploaded_by,created_at,finalized_at FROM files WHERE id=$1
   ON CONFLICT (file_id,version) DO UPDATE SET status=EXCLUDED.status,sha256=EXCLUDED.sha256,finalized_at=EXCLUDED.finalized_at`, [id]);

// Opportunistic cleanup of abandoned uploads in one circle. Never throws: a failure here must not break the request
// that triggered it. A savepoint keeps a failed statement from aborting the surrounding transaction.
export async function sweepExpiredPendingFiles(db: Pick<Store, 'query' | 'afterCommit'>, s3: Storage, circleId: string): Promise<number> {
  const q = db.query;
  const swept = await probe(q, 'sweep_pending', async () => {
    const args = [circleId, new Date(Date.now() - PENDING_TTL_MS).toISOString()];
    const heads = await q<{ id: string; s3_key: string }>(
      `UPDATE files SET status='deleted' WHERE id IN (
        SELECT id FROM files WHERE circle_id=$1 AND status IN ('pending','deleted') AND created_at < $2
        ORDER BY created_at,id LIMIT ${SWEEP_LIMIT} FOR UPDATE SKIP LOCKED) RETURNING id,s3_key`, args);
    if (heads.length)
      await q("UPDATE file_versions SET status='deleted' WHERE s3_key=ANY($1::text[])", [heads.map(head => head.s3_key)]);
    // Abandoned replacements. Never the head version, whose object the live files row may still serve.
    const versions = await q<{ id: string; s3_key: string }>(
      `UPDATE file_versions SET status='deleted' WHERE s3_key IN (
        SELECT v.s3_key FROM file_versions v WHERE v.circle_id=$1 AND v.status IN ('pending','deleted') AND v.created_at < $2
          AND NOT EXISTS (SELECT 1 FROM files f WHERE f.id=v.file_id AND f.version=v.version)
        ORDER BY v.created_at,v.s3_key LIMIT ${SWEEP_LIMIT} FOR UPDATE SKIP LOCKED) RETURNING file_id AS id,s3_key`, args);
    return [...heads, ...versions];
  });
  if (!swept) return 0;
  // A client may have PUT bytes without finalizing; remove them too, best effort.
  deleteAfterCommit(db, s3, swept);
  return swept.length;
}

// Which of these file ids appear in the circle's own files table. null means the circle has no usable files table.
export async function registeredIds(q: Query, schema: string, ids: string[]): Promise<Set<string> | null> {
  if (!ids.length) return new Set();
  return timedProbe(q, 'registered_files', async () => {
    const rows = await q<{ id: string }>(
      'SELECT file_id::text AS id FROM ' + quote(schema) + '.files WHERE file_id::text=ANY($1::text[])',
      [ids],
    );
    return new Set(rows.map((r) => r.id));
  });
}

const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'";
type FileColumn = { name: string; type: string; required: boolean; unique_key: boolean; generated: boolean };
export async function filesColumns(q: Query, schema: string) {
  return (await filesColumnsBySchema(q, [schema])).get(schema) ?? [];
}

export async function filesColumnsBySchema(q: Query, schemas: string[]) {
  const grouped = new Map<string, FileColumn[]>();
  if (!schemas.length) return grouped;
  const rows = await q<FileColumn & { schema_name: string }>(
    `SELECT a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,n.nspname AS schema_name,
      a.attnotnull AND NOT a.atthasdef AND a.attidentity='' AND a.attgenerated='' AS required,
      a.attgenerated<>'' OR a.attidentity='a' AS generated,
      EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid=t.oid AND i.indisunique
        AND i.indisvalid AND i.indimmediate AND i.indpred IS NULL
        AND i.indnkeyatts=1 AND i.indkey[0]=a.attnum) AS unique_key
    FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid
    WHERE n.nspname=ANY($1::text[]) AND t.relname='files' AND t.relkind='r' AND a.attnum>0 AND NOT a.attisdropped
      AND left(lower(a.attname),11)<>'__sc_trash_'
    ORDER BY n.nspname,a.attnum`,
    [schemas],
  );
  for (const { schema_name, ...column } of rows) {
    if (!grouped.has(schema_name)) grouped.set(schema_name, []);
    grouped.get(schema_name)!.push(column);
  }
  return grouped;
}

function registrationProblems(columns: FileColumn[], supplied: Set<string>) {
  const problems = [...supplied].filter((name) => !columns.some((col) => col.name === name))
    .map((name) => 'missing column ' + name);
  for (const { name, type, required, unique_key, generated } of columns) {
    if (!supplied.has(name)) {
      if (required) problems.push(name + ' is NOT NULL without a default');
      continue;
    }
    const textType = /^(?:text|character(?: varying)?(?:\(\d+\))?)$/;
    const compatible = textType.test(type) || (name === 'file_id' && type === 'uuid') ||
      (name === 'tags' && type.endsWith('[]') && textType.test(type.slice(0, -2)));
    if (!compatible) problems.push(name + ' has incompatible type ' + type);
    if (generated) problems.push(name + ' is generated');
    if (name === 'file_id' && !unique_key) problems.push('file_id needs a non-deferrable unique key');
  }
  return problems;
}

// Fields left out of register keep their stored value.
export function registerSql(columns: FileColumn[], file: { id: string; filename: string; mime_type: string }, r: Register) {
  const generated = new Set(columns.filter((col) => col.generated).map((col) => col.name));
  const supplied: [string, string][] = [];
  if (columns.some((col) => col.name === 'mime_type')) supplied.push(['mime_type', literal(file.mime_type)]);
  if (r.title !== undefined) supplied.push(['title', literal(r.title)]);
  const tags = columns.find((col) => col.name === 'tags' && !col.generated);
  if (r.tags !== undefined && tags) supplied.push(['tags', tags.type.endsWith('[]')
    ? 'ARRAY[' + r.tags.map(literal).join(',') + ']::text[]'
    : literal(r.tags.join(','))]);
  if (r.owned_by !== undefined) supplied.push(['owned_by', literal(r.owned_by)]);
  if (r.notes !== undefined) supplied.push(['notes', literal(r.notes)]);
  const set = supplied.filter(([name]) => !generated.has(name));
  const cols = [['file_id', literal(file.id)]];
  if (!generated.has('title')) cols.push(['title', literal(r.title ?? file.filename)]);
  cols.push(...set.filter(([name]) => name !== 'title'));
  const problems = registrationProblems(columns, new Set(cols.map(([name]) => name)));
  if (problems.length)
    throw new Problem(400, 'Incompatible files table: ' + problems.join('; '), { code: 'files_table_incompatible' });
  return {
    sql: 'INSERT INTO files(' + cols.map(([c]) => c).join(',') + ') VALUES (' + cols.map(([, v]) => v).join(',') + ')' +
      ' ON CONFLICT (file_id) DO ' + (set.length ? 'UPDATE SET ' + set.map(([c]) => c + '=EXCLUDED.' + c).join(',') : 'NOTHING'),
    ...(r.tags !== undefined && !tags ? { register_note: generated.has('tags')
      ? 'Skipped tags because the files table generates them.'
      : 'Skipped tags because the files table has no tags column.' } : {}),
  };
}

// Run a cheap probe in a savepoint; any failure (missing table, timeout) yields null instead of failing the request.
const probe = <T>(q: Query, name: string, fn: () => Promise<T>): Promise<T | null> =>
  savepoint(q, name, fn).catch(() => null);
type StaleReason = 'no_v_stale_queue' | 'unavailable';
// stale_reason is present only when stale_count is null: no_v_stale_queue when the circle has no v_stale_queue view,
// unavailable when the view exists but counting it failed or timed out.
type Freshness = {
  last_commit_at: string | null;
  stale_count: number | null;
  stale_reason?: StaleReason;
  review_due: { total: number; by_table: Record<string, number> } | null;
  unregistered_files_count: number | null;
  files_table_issue?: string;
};
// What is growing versus stale, per circle. Each is null when it cannot be known cheaply:
// stale_count needs a v_stale_queue view, unregistered_files_count needs a files table.
export async function freshness(
  q: Query, c: Circle, tables: ReviewTable[], columns?: FileColumn[] | null, run = timedProbe,
): Promise<Freshness> {
  const schema = quote(c.schema_name);
  const has = (name: string, kind: string) => tables.some((t) => t.name === name && t.kind === kind);
  const last = c.head_created_at !== undefined ? c.head_created_at : c.head_commit_id
    ? await probe(q, 'fresh_commit', async () =>
        (await q<{ at: string | Date }>('SELECT created_at AS at FROM commits WHERE id=$1', [c.head_commit_id]))[0]?.at ?? null,
      )
    : null;
  const stale = has('v_stale_queue', 'view')
    ? await run(q, 'fresh_stale', async () =>
        Number((await q<{ n: number }>('SELECT count(*)::int AS n FROM ' + schema + '.v_stale_queue'))[0].n),
      )
    : null;
  const reviewed = tables.filter(t => t.kind === 'table' && t.has_review_by);
  const due = reviewed.length ? await run(q, 'fresh_review', () =>
    q<{ i: number; stale: number }>(reviewCounts(c.schema_name, reviewed))) : [];
  const review_due = due && {
    total: due.reduce((sum, row) => sum + Number(row.stale), 0),
    by_table: Object.fromEntries(due.filter(row => row.stale > 0).map(row => [reviewed[row.i].name, Number(row.stale)])),
  };
  const unregistered = has('files', 'table')
    ? await run(q, 'fresh_files', async () =>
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
  if (columns === undefined && has('files', 'table'))
    columns = await probe(q, 'fresh_files_columns', () => filesColumns(q, c.schema_name));
  let problems: string[] = [];
  if (columns) {
    const supplied = new Set(['file_id']);
    if (!columns.some((col) => col.name === 'title' && col.generated)) supplied.add('title');
    for (const col of columns)
      if (!col.generated && (col.name === 'mime_type' || (col.required && ['tags', 'owned_by', 'notes'].includes(col.name))))
        supplied.add(col.name);
    problems = registrationProblems(columns, supplied);
  }
  return {
    last_commit_at: last ? new Date(last).toISOString() : null,
    stale_count: stale,
    review_due,
    ...(stale_reason ? { stale_reason } : {}),
    unregistered_files_count: unregistered,
    ...(problems.length ? { files_table_issue: clipText(problems.join('; '), 160) } : {}),
  };
}
