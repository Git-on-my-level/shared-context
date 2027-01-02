// The file-versioning state machine: request_upload -> PUT -> finalize_upload, plus list, versions, download and delete.
import type { z } from 'zod';
import { jsonBytes, LIST_BYTES, takeWithin } from '../bounds.ts';
import { write } from '../engine.ts';
import {
  deleteAfterCommit, fileObjects, filesColumns, recordHead, registeredIds, registerSql, sweepExpiredPendingFiles,
  type VerifiedUpload,
} from '../files.ts';
import {
  check, found, lockActiveCircle, Problem, savepoint,
  type Circle, type ExpectedHead, type FileAction, type fileList, type FileRow, type Principal, type Query, type Register, type Store,
} from '../model.ts';
import { getPlan } from '../plans.ts';
import { fileKey, ttl, type Storage } from '../s3.ts';
import { lockSchema } from '../schema-refactor.ts';
import { assertNoSecrets } from '../secret-guard.ts';
import { checkFreeStorage, type Activity } from '../usage.ts';
import { provenance } from './discover.ts';

type FileListRow = {
  file_id: string;
  version: number;
  filename: string;
  mime_type: string;
  size_bytes: number;
  status: string;
  uploaded_by: string;
  created_at: string | Date;
  finalized_at: string | Date | null;
  sha256: string | null;
};
const iso = (v: string | Date) => new Date(v).toISOString();
const uploadFields = 'circle_id,version,s3_key,filename,mime_type,size_bytes::int,status,uploaded_by,sha256';
const fileFields = 'id,' + uploadFields;

type FileVersionRow = Omit<FileListRow, 'file_id' | 'status'>;
// The head comes from files, which is authoritative; older versions come from file_versions.
async function listVersions(q: Query, c: Circle, file: FileRow, { limit, offset }: { limit: number; offset: number }) {
  const page = await q<(FileVersionRow | { version: null }) & { total: number }>(
    `WITH matching AS (
       SELECT f.version,f.filename,f.mime_type,f.size_bytes::int,f.sha256,f.uploaded_by,
         coalesce(v.created_at,f.created_at) AS created_at,f.finalized_at
       FROM files f LEFT JOIN file_versions v ON v.file_id=f.id AND v.version=f.version
       WHERE f.id=$1 AND f.status='ready'
       UNION ALL
       SELECT v.version,v.filename,v.mime_type,v.size_bytes::int,v.sha256,v.uploaded_by,v.created_at,v.finalized_at
       FROM file_versions v JOIN files f ON f.id=v.file_id
       WHERE v.file_id=$1 AND v.status='ready' AND v.version<>f.version
     ), page AS (SELECT * FROM matching ORDER BY version DESC LIMIT $2 OFFSET $3)
     SELECT page.*,counts.total FROM (SELECT count(*)::int AS total FROM matching) counts
     LEFT JOIN page ON true ORDER BY version DESC`,
    [file.id, limit, offset],
  );
  const [{ total }] = page;
  const info = { ...provenance(c), file_id: file.id, current_version: file.version, total };
  const { kept, truncated } = takeWithin(page.filter(row => row.version !== null).map(({ total: _, ...row }) => ({
    ...row,
    created_at: iso(row.created_at),
    finalized_at: row.finalized_at === null ? null : iso(row.finalized_at),
    current: row.version === file.version,
  })), LIST_BYTES - jsonBytes({ ...info, versions: [], truncated: true }));
  return { ...info, versions: kept, truncated: truncated || offset + kept.length < total };
}

export async function listFiles(db: Store, s3: Storage, c: Circle, input: z.output<typeof fileList>) {
  const q = db.query;
  if (!c.archived_at) await sweepExpiredPendingFiles(db, s3, c.id);
  const statuses = input.status === 'all' ? ['ready', 'pending'] : [input.status];
  const page = await q<(FileListRow | { file_id: null }) & { total: number }>(
    `WITH matching AS NOT MATERIALIZED (
       SELECT id AS file_id,version,filename,mime_type,size_bytes::int,status,uploaded_by,sha256,created_at,finalized_at
       FROM files WHERE circle_id=$1 AND status=ANY($2::text[])
     ), page AS (SELECT * FROM matching ORDER BY created_at DESC,file_id LIMIT $3 OFFSET $4)
     SELECT page.*,counts.total FROM (SELECT count(*)::int AS total FROM matching) counts
     LEFT JOIN page ON true ORDER BY created_at DESC,file_id`,
    [c.id, statuses, input.limit, input.offset],
  );
  const [{ total }] = page;
  const rows = page.filter(row => row.file_id !== null);
  const registered = await registeredIds(q, c.schema_name, rows.map(row => row.file_id));
  const info = { ...provenance(c), status_filter: input.status, total };
  const { kept, truncated } = takeWithin(rows.map(({ total: _, ...row }) => ({
    ...row,
    created_at: iso(row.created_at),
    finalized_at: row.finalized_at === null ? null : iso(row.finalized_at),
    registered: registered ? registered.has(row.file_id) : null,
  })), LIST_BYTES - jsonBytes({ ...info, files: [], truncated: true }));
  return { ...info, files: kept, truncated: truncated || input.offset + kept.length < total };
}

type Written = Awaited<ReturnType<typeof write>>;
/** What the file actions need from the hub that authorized the call. */
type FileScope = {
  db: Store;
  p: Principal;
  s3: Storage;
  usage: Activity;
  actor: string;
  circles: Circle[];
  select: (key?: string, edit?: boolean) => Circle;
  attribution: (raw?: string | null) => string;
  committed: (c: Circle, done: Written) => Promise<Written>;
  labelHeader?: string | null;
  verifiedUpload?: VerifiedUpload;
  irreversibleGuard?: Parameters<typeof write>[5];
  enforceFreeStorage?: boolean;
};

export function fileActions({
  db, p, s3, usage, actor, circles, select, attribution, committed, labelHeader, verifiedUpload, irreversibleGuard, enforceFreeStorage,
}: FileScope) {
  const q = db.query;
  // Caller holds lockSchema(q, c.id) -> lockActiveCircle(q, c.id) in canonical lock order.
  async function probeRegister(
    c: Circle,
    file: { id: string; filename: string; mime_type: string },
    r: Register,
    commitControls: { expected_head?: ExpectedHead; agent_label?: string } = {},
  ) {
    let registration: { done: Awaited<ReturnType<typeof write>>; register_note?: string };
    try {
      registration = await savepoint(q, 'register_file', async () => {
        const { sql, ...notes } = registerSql(await filesColumns(q, c.schema_name), file, r);
        const done = await write(q, c, p, { circle: c.id, message: 'Register file ' + file.filename, sql, expected_head: commitControls.expected_head },
          commitControls.agent_label, irreversibleGuard,
        );
        return { done, ...notes };
      });
    } catch (error) {
      const code = error instanceof Problem ? error.details.code : undefined;
      const { head, head_commit_id, commits_since } = error instanceof Problem ? error.details : {};
      const why = error instanceof Problem
        ? error.message
        : 'the circle files table rejected the row: ' + (error instanceof Error ? error.message : 'unknown error');
      return {
        registered: false as const,
        register_error: code === 'files_table_incompatible' ? why : why.slice(0, 300),
        ...(typeof code === 'string' ? { register_code: code } : {}),
        ...(typeof head_commit_id === 'string' || head_commit_id === null ? { head_commit_id } : {}),
        ...(typeof head === 'number' ? { head, commits_since } : {}),
      };
    }
    const { done, ...notes } = registration;
    await committed(c, done);
    return { registered: true as const, commit_id: done.commit_id, head: done.head, ...notes };
  }
  async function checkUploadSize(c: Circle, size: number) {
    const [workspace] = await q<{ plan: string }>('SELECT plan FROM workspaces WHERE id=$1', [c.workspace_id]);
    const plan = getPlan(workspace.plan);
    if (size > plan.max_upload_bytes)
      throw new Problem(413, `File size exceeds the ${plan.max_upload_bytes / 1048576} MiB per-file upload limit on the ${plan.name} plan`,
        { code: 'file_too_large' });
  }

  async function findFile(input: { action: FileAction['action']; circle?: string; file_id: string }) {
    const ids = input.circle ? [select(input.circle).id] : circles.map((c) => c.id);
    const [row] = await q<FileRow>(
      `SELECT ${fileFields} FROM files WHERE id=$1 AND circle_id=ANY($2::uuid[])${input.action === 'delete' ? '' : " AND status<>'deleted'"}`,
      [input.file_id, ids],
    );
    const file = found(row);
    return { c: select(file.circle_id, input.action !== 'get_download_url' && input.action !== 'versions'), file };
  }

  async function fileVersion(head: FileRow, version: number, lock = false) {
    if (version === head.version) return head;
    const [row] = await q<FileRow>(
      `SELECT file_id AS id,${uploadFields} FROM file_versions WHERE file_id=$1 AND version=$2 AND status<>'deleted'${lock ? ' FOR UPDATE' : ''}`,
      [head.id, version],
    );
    return found(row);
  }

  // Without a version, finalize the newest pending replacement, else the head itself.
  async function finalizeTarget(head: FileRow, version?: number, lock = false) {
    if (version === undefined && head.status === 'ready') {
      const [row] = await q<{ version: number | null }>(
        "SELECT max(version) AS version FROM file_versions WHERE file_id=$1 AND status='pending' AND version>$2", [head.id, head.version]);
      version = row.version ?? undefined;
    }
    const target = await fileVersion(head, version ?? head.version, lock);
    if (target.status === 'pending' && target.version < head.version)
      throw new Problem(409, 'A newer version is already current. Request a new upload to replace it',
        { code: 'version_superseded', version: target.version, current_version: head.version });
    return target;
  }

  type Finalize = Extract<FileAction, { action: 'finalize_upload' }>;
  function finalizeControls(input: Finalize, f: FileRow) {
    check(f.uploaded_by === actor, 403, 'Only the uploader can finalize');
    const controls = {
      expected_head: input.expected_head,
      agent_label: attribution(input.agent_label ?? (input.register ? labelHeader : undefined)),
    };
    // Registration copies the stored filename into the row title and commit message.
    if (input.register) assertNoSecrets(input.register, f.filename);
    return controls;
  }

  async function pendingUpload(input: Finalize) {
    const { c, file: head } = await findFile(input);
    const file = await finalizeTarget(head, input.version);
    finalizeControls(input, file);
    if (file === head && file.status === 'ready' && input.register) return;
    check(file.status === 'pending', 409, 'Already finalized');
    await checkUploadSize(c, file.size_bytes);
    return file;
  }

  async function files(input: FileAction) {
    if (input.action === 'request_upload') {
      const c = input.file_id ? (await findFile({ ...input, file_id: input.file_id })).c : select(input.circle, true);
      assertNoSecrets(input.filename);
      await checkUploadSize(c, input.size_bytes);
      if (enforceFreeStorage) await checkFreeStorage(db, c.workspace_id);
      await lockActiveCircle(q, c.id);
      const id = input.file_id ?? crypto.randomUUID();
      const { filename, mime_type, size_bytes } = input;
      let key = fileKey(c.id, id, filename);
      let version = 1;
      let replacing: number | undefined;
      if (input.file_id) {
        const head = found((await q<Omit<FileRow, 'status'> & { status: string }>(
          `SELECT ${fileFields} FROM files WHERE id=$1 AND circle_id=$2 FOR UPDATE`, [id, c.id],
        ))[0]);
        check(head.status !== 'deleted', 404, 'File not found');
        check(head.status === 'ready', 409, 'Finalize the first upload before uploading a new version');
        replacing = head.version;
      }
      await sweepExpiredPendingFiles(db, s3, c.id);
      if (replacing === undefined) {
        await q(
          'INSERT INTO files(id,circle_id,s3_key,filename,mime_type,size_bytes,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [id, c.id, key, filename, mime_type, size_bytes, actor],
        );
        await recordHead(q, id);
      } else {
        await recordHead(q, id);
        [{ version }] = await q<{ version: number }>('SELECT max(version)+1 AS version FROM file_versions WHERE file_id=$1', [id]);
        // A swept version number can be reused, so the key also needs a random part.
        key = fileKey(c.id, `${id}/v${version}-${crypto.randomUUID().slice(0, 8)}`, filename);
        // The live files row changes only when this version is finalized.
        await q(
          'INSERT INTO file_versions(file_id,circle_id,version,s3_key,filename,mime_type,size_bytes,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
          [id, c.id, version, key, filename, mime_type, size_bytes, actor],
        );
      }
      return {
        ...provenance(c, actor),
        file_id: id,
        version,
        ...(replacing === undefined ? {} : { replacing_version: replacing }),
        filename,
        mime_type,
        size_bytes,
        status: 'pending',
        upload_url: await s3.put(key, input),
        headers: { 'Content-Type': mime_type },
        expires_in: ttl,
      };
    }
    if (input.action === 'list') return listFiles(db, s3, select(input.circle), input);
    const { c, file } = await findFile(input);
    if (input.action === 'versions') return listVersions(q, c, file, input);
    let f = file;
    if (input.action !== 'get_download_url') {
      // Canonical lock order across the hub: lockSchema -> lockActiveCircle -> row locks.
      if ((input.action === 'delete' && input.unregister) || (input.action === 'finalize_upload' && input.register))
        await lockSchema(q, c.id);
      await lockActiveCircle(q, c.id);
      // Serialize finalization, registration retries and deletion for this upload.
      const locked = found((await q<Omit<FileRow, 'status'> & { status: FileRow['status'] | 'deleted'; finalized_at: unknown }>(
        `SELECT ${fileFields},finalized_at FROM files WHERE id=$1 AND circle_id=$2 FOR UPDATE`,
        [f.id, c.id],
      ))[0]);
      const { status, finalized_at, ...fields } = locked;
      if (status === 'deleted') {
        check(input.action === 'delete', 404, 'File not found');
        deleteAfterCommit(db, s3, await fileObjects(q, locked.id), true);
        return { ...provenance(c, actor), deleted: true, file_id: locked.id, filename: locked.filename,
          status_was: finalized_at ? 'ready' : 'pending', cleanup_retry: true };
      }
      f = { ...fields, status };
    }
    const head = f;
    // The version checked outside the transaction stays the target even if another upload was requested meanwhile.
    if (input.action === 'finalize_upload') f = await finalizeTarget(head, input.version ?? verifiedUpload?.file.version, true);
    else if (input.action === 'get_download_url' && input.version !== undefined) {
      f = await fileVersion(head, input.version);
      check(f.status === 'ready', 404, 'File version not found');
    }
    const { s3_key, id, ...info } = f;
    if (input.action === 'delete') {
      let removal: Awaited<ReturnType<typeof write>> | undefined;
      if (input.unregister) {
        // The unregister commit records the stored filename and the label.
        const label = attribution(labelHeader);
        assertNoSecrets(f.filename);
        const columns = await filesColumns(q, c.schema_name);
        if (columns.some((col) => col.name === 'file_id')) {
          removal = await write(q, c, p, {
            message: 'Unregister file ' + f.filename,
            sql: "DELETE FROM files WHERE file_id::text='" + id + "'",
          }, label, irreversibleGuard);
        }
      }
      await q("UPDATE files SET status='deleted' WHERE id=$1 AND circle_id=$2", [id, c.id]);
      await q("UPDATE file_versions SET status='deleted' WHERE file_id=$1", [id]);
      const registered = input.unregister ? null : await registeredIds(q, c.schema_name, [id]);
      deleteAfterCommit(db, s3, await fileObjects(q, id), true);
      if (removal) await committed(c, removal);
      return {
        ...provenance(c, actor),
        deleted: true,
        file_id: id,
        filename: f.filename,
        status_was: f.status,
        ...(input.unregister ? { unregistered: !!removal?.commit_id, commit_id: removal?.commit_id ?? null } : {}),
        ...(registered?.has(id)
          ? {
              warning:
                "Row with this file_id may still exist in the circle's files table; update its status or notes via commit if needed.",
            }
          : {}),
      };
    }
    const tagged = { ...info, file_id: id, ...provenance(c, f.uploaded_by) };
    if (input.action === 'get_download_url') {
      check(f.status === 'ready', 409, 'File is not ready');
      return { ...tagged, download_url: await s3.get(s3_key), expires_in: ttl };
    }
    const controls = finalizeControls(input, f);
    if (f === head && f.status === 'ready' && input.register) {
      // A retry after a failed registration (for example a head conflict): the bytes are already verified, so only register.
      const again = await probeRegister(c, { id, filename: f.filename, mime_type: f.mime_type }, input.register, controls);
      return { ...tagged, status: 'ready', sha256: f.sha256, ...again };
    }
    check(f.status === 'pending', 409, 'Already finalized');
    await checkUploadSize(c, f.size_bytes);
    // The locked row must still describe exactly the object checked outside the transaction.
    const checked = verifiedUpload?.file;
    check(verifiedUpload && checked && checked.id === id && checked.circle_id === c.id && checked.version === f.version && checked.s3_key === s3_key &&
      checked.size_bytes === f.size_bytes && checked.mime_type === f.mime_type,
      409, 'Upload missing or metadata mismatch');
    const { sha256 } = verifiedUpload;
    await q(
      `UPDATE files SET status='ready',finalized_at=now(),sha256=$2,version=$3,s3_key=$4,filename=$5,mime_type=$6,size_bytes=$7,uploaded_by=$8
       WHERE id=$1`,
      [id, sha256, f.version, s3_key, f.filename, f.mime_type, f.size_bytes, f.uploaded_by],
    );
    await recordHead(q, id);
    usage.bytes_uploaded = f.size_bytes;
    const done = { ...tagged, ...(f === head ? {} : { previous_version: head.version }), status: 'ready', sha256 };
    if (!input.register) return { ...done, registered: (await registeredIds(q, c.schema_name, [id]))?.has(id) ?? null };
    // The upload stays finalized even if registering fails (for example the circle has no files table),
    // so the caller can fix the table and register with a normal commit.
    const registered = await probeRegister(c, { id, filename: f.filename, mime_type: f.mime_type }, input.register, controls);
    return { ...done, ...registered };
  }
  return { files, pendingUpload };
}
