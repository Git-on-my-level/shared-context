import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { openPglite } from '../dev/pglite.ts';
import { listMigrations } from '../scripts/lib/migrations.mjs';
import { appFixture, file, json, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

const v2 = { filename: 'bill-2.pdf', mime_type: 'application/pdf', size_bytes: 30 };

async function versioned() {
  const { pg, database } = await openPglite();
  const f = await setupAgent(appFixture(database));
  const key = (up: { upload_url: string }) => up.upload_url.split('/put/')[1];
  const upload = async (input: Record<string, unknown> = file, put = true) => {
    const up = await f.run('files', { action: 'request_upload', ...input });
    if (put) f.objects.set(key(up), Number(input.size_bytes));
    return up;
  };
  const finalize = (file_id: string, more: Record<string, unknown> = {}, status = 200) =>
    f.run('files', { action: 'finalize_upload', file_id, ...more }, status);
  const download = (file_id: string, version?: number, status = 200) =>
    f.run('files', { action: 'get_download_url', file_id, version }, status);
  const versions = (file_id: string, more: Record<string, unknown> = {}) =>
    f.run('files', { action: 'versions', file_id, ...more });
  const stored = async (file_id: string) =>
    (await pg.query<{ v: string }>("SELECT version||':'||status AS v FROM file_versions WHERE file_id=$1 ORDER BY version", [file_id])).rows.map(r => r.v);
  return { ...f, pg, key, upload, finalize, download, versions, stored };
}

test('a new version replaces the file in place only when finalized, and history stays downloadable', async () => {
  const t = await versioned();
  try {
    const first = await t.upload();
    assert.equal(first.version, 1);
    assert.ok(!('replacing_version' in first));
    await t.run('files', { action: 'request_upload', ...v2, file_id: first.file_id }, 409);
    const one = await t.finalize(first.file_id, { register: { title: 'Bill' } });
    assert.equal(one.version, 1);
    assert.ok(!('previous_version' in one));

    const second = await t.upload({ ...v2, file_id: first.file_id });
    assert.deepEqual([second.file_id, second.version, second.replacing_version, second.status], [first.file_id, 2, 1, 'pending']);
    assert.notEqual(t.key(second), t.key(first));
    const live = await t.download(first.file_id);
    assert.deepEqual([live.version, live.filename, live.download_url.endsWith(t.key(first))], [1, 'bill.png', true]);
    await t.download(first.file_id, 2, 404);
    assert.equal((await t.versions(first.file_id)).total, 1);

    const two = await t.finalize(first.file_id, { register: {} });
    assert.deepEqual([two.file_id, two.version, two.previous_version, two.registered, two.filename],
      [first.file_id, 2, 1, true, 'bill-2.pdf']);
    const rows = (await t.run('query', { sql: 'SELECT file_id,title,mime_type FROM files' })).rows;
    assert.deepEqual(rows, [{ file_id: first.file_id, title: 'Bill', mime_type: 'application/pdf' }]);
    await t.finalize(first.file_id, {}, 409);
    await t.finalize(first.file_id, { version: 1 }, 409);
    await t.finalize(first.file_id, { version: 9 }, 404);

    assert.ok((await t.download(first.file_id)).download_url.endsWith(t.key(second)));
    const old = await t.download(first.file_id, 1);
    assert.deepEqual([old.version, old.size_bytes, old.download_url.endsWith(t.key(first))], [1, 12, true]);
    await t.download(first.file_id, 3, 404);

    const history = await t.versions(first.file_id);
    assert.deepEqual([history.current_version, history.total, history.truncated], [2, 2, false]);
    assert.deepEqual(history.versions.map((v: { version: number; current: boolean }) => [v.version, v.current]), [[2, true], [1, false]]);
    assert.deepEqual(Object.keys(history.versions[0]).sort(),
      ['created_at', 'current', 'filename', 'finalized_at', 'mime_type', 'sha256', 'size_bytes', 'uploaded_by', 'version']);
    assert.ok(history.versions[0].created_at > history.versions[1].created_at);
    const page = await t.versions(first.file_id, { limit: 1, offset: 1 });
    assert.deepEqual([page.versions.length, page.versions[0].version, page.total], [1, 1, 2]);
    const past = await t.versions(first.file_id, { offset: 5 });
    assert.deepEqual([past.versions, past.total, past.truncated], [[], 2, false]);
    const list = await t.run('files', { action: 'list' });
    assert.deepEqual([list.total, list.files[0].version, list.files[0].filename], [1, 2, 'bill-2.pdf']);

    // All ready versions count as storage; they are still one file.
    const usage = await t.a('/workspaces/' + t.circle.workspace_slug + '/usage');
    assert.equal(usage.s3_bytes, 42);
    assert.equal(usage.totals_30d.bytes_uploaded, 42);
    const radar = await t.a('/workspaces/' + t.circle.workspace_slug + '/radar');
    assert.deepEqual([radar.totals.files, radar.totals.s3_bytes], [1, 42]);
  } finally {
    await t.pg.close();
  }
});

test('concurrent replacements get separate versions and keys, and an older one cannot displace a newer head', async () => {
  const t = await versioned();
  try {
    const { file_id } = await t.upload();
    await t.finalize(file_id);
    const a = await t.upload({ ...file, file_id });
    const b = await t.upload({ ...file, file_id });
    assert.deepEqual([a.version, b.version], [2, 3]);
    assert.equal(new Set([a, b].map(t.key)).size, 2);
    // Another agent may replace the file, but cannot finalize someone else's upload.
    const other = await t.a('/tokens', 'POST', { label: 'Other', scopes: ['read', 'write'], allowed_circle_ids: [t.circle.id] }, 201);
    await t.call(other.token, 'files', { action: 'finalize_upload', file_id, version: 3 }, 403);
    assert.equal((await t.finalize(file_id)).version, 3);
    const late = await t.finalize(file_id, { version: 2 }, 409);
    assert.deepEqual([late.code, late.current_version], ['version_superseded', 3]);
    // The abandoned v2 does not get in the way of registering the current version.
    const registered = await t.finalize(file_id, { register: {} });
    assert.deepEqual([registered.version, registered.registered], [3, true]);

    const c = await t.call(other.token, 'files', { action: 'request_upload', ...file, file_id });
    assert.equal(c.version, 4);
    const ro = await t.a('/tokens', 'POST', { label: 'RO', scopes: ['read'], allowed_circle_ids: [t.circle.id] }, 201);
    await t.call(ro.token, 'files', { action: 'request_upload', ...file, file_id }, 403);
    assert.equal((await t.call(ro.token, 'files', { action: 'versions', file_id })).total, 2);
    assert.equal((await t.call(ro.token, 'files', { action: 'get_download_url', file_id, version: 1 })).version, 1);
    await t.run('files', { action: 'request_upload', ...file, file_id: crypto.randomUUID() }, 404);
    await t.run('files', { action: 'versions', file_id: crypto.randomUUID() }, 404);
  } finally {
    await t.pg.close();
  }
});

test('storage is verified with no open transaction, and the verified version stays the target', async () => {
  const t = await versioned();
  try {
    const { file_id } = await t.upload();
    await t.finalize(file_id);
    await t.upload({ ...v2, file_id });
    let open = 0;
    const { transaction } = t.db;
    t.db.transaction = async (fn, options) => {
      open++;
      try { return await transaction(fn, options); } finally { open--; }
    };
    const { verify } = t.s3;
    t.s3.verify = async (...args) => {
      assert.equal(open, 0);
      t.s3.verify = verify;
      await t.upload({ ...file, file_id });
      return verify(...args);
    };
    const done = await json(await t.request('/api/circles/family/files', {
      method: 'POST', headers: { authorization: 'Bearer ' + t.token.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'finalize_upload', file_id }),
    }));
    assert.deepEqual([done.version, done.previous_version], [2, 1]);
    assert.equal((await t.finalize(file_id)).version, 3);
  } finally {
    await t.pg.close();
  }
});

test('the sweep removes abandoned replacements without touching the live file', async () => {
  const t = await versioned();
  try {
    const first = await t.upload();
    const { file_id } = first;
    await t.finalize(file_id);
    const abandoned = await t.upload({ ...v2, file_id });
    // An older Worker can leave the head's version row pending. The files row still protects its object.
    await t.pg.query("UPDATE file_versions SET created_at=now()-interval '3 hours'");
    await t.pg.query("UPDATE file_versions SET status='pending' WHERE version=1");
    t.deleteStatus.value = 503;
    await t.run('files', { action: 'list' });
    assert.deepEqual(await t.stored(file_id), ['1:pending', '2:deleted']);
    await t.finalize(file_id, { version: 2 }, 404);
    t.deleteStatus.value = 204;
    await t.run('files', { action: 'list' });
    assert.deepEqual(t.deleted, [t.key(abandoned), t.key(abandoned)]);
    assert.deepEqual(await t.stored(file_id), ['1:pending']);
    assert.equal((await t.download(file_id)).version, 1);
    assert.equal((await t.versions(file_id)).total, 1);
    // The next request repairs the head's version row and cannot reuse the abandoned key.
    const next = await t.upload({ ...v2, file_id });
    assert.equal(next.version, 2);
    assert.notEqual(t.key(next), t.key(abandoned));
    assert.deepEqual(await t.stored(file_id), ['1:ready', '2:pending']);
  } finally {
    await t.pg.close();
  }
});

test('delete removes every version and a retry finishes only the failed objects', async () => {
  const t = await versioned();
  try {
    const first = await t.upload();
    const { file_id } = first;
    await t.finalize(file_id);
    const second = await t.upload({ ...v2, file_id });
    await t.finalize(file_id);
    const pending = await t.upload({ ...file, file_id });
    const remove = t.s3.delete;
    t.s3.delete = async key => key === t.key(first) ? 500 : remove(key);
    const failed = await t.run('files', { action: 'delete', file_id }, 502);
    assert.deepEqual([failed.code, failed.file_id], ['storage_delete_pending', file_id]);
    assert.deepEqual(await t.stored(file_id), ['1:deleted']);
    for (const action of ['versions', 'get_download_url']) await t.run('files', { action, file_id }, 404);
    await t.run('files', { action: 'request_upload', ...file, file_id }, 404);
    t.s3.delete = remove;
    assert.equal((await t.run('files', { action: 'delete', file_id })).cleanup_retry, true);
    assert.equal(t.objects.size, 0);
    for (const up of [first, second, pending]) assert.ok(t.deleted.includes(t.key(up)));
    assert.deepEqual((await t.pg.query('SELECT 1 FROM files UNION ALL SELECT 1 FROM file_versions')).rows, []);
  } finally {
    await t.pg.close();
  }
});

test('deleting an archived circle deletes the objects of every version', async () => {
  const t = await versioned();
  try {
    const { file_id } = await t.upload();
    await t.finalize(file_id);
    await t.upload({ ...v2, file_id });
    await t.finalize(file_id);
    await t.upload({ ...file, file_id });
    assert.equal(t.objects.size, 3);
    await t.a('/circles/family/archive', 'POST', {});
    await t.a('/circles/' + t.circle.id, 'DELETE', {});
    assert.equal(t.objects.size, 0);
    assert.deepEqual((await t.pg.query('SELECT 1 FROM file_versions')).rows, []);
  } finally {
    await t.pg.close();
  }
});

test('migration 034 backfills existing files and is private to the runtime role', async () => {
  const pg = new PGlite();
  try {
    const all = listMigrations();
    for (const m of all) if (m.number !== 15 && m.number < 34) await pg.exec('BEGIN;' + m.sql + ';COMMIT;');
    await pg.exec(`INSERT INTO workspaces(id,slug,name) VALUES ('00000000-0000-4000-8000-000000000009','w','W');
      INSERT INTO circles(id,slug,name,schema_name,role_name,workspace_id) VALUES
        ('00000000-0000-4000-8000-000000000001','one','One','c_111111111111','role_c_111111111111','00000000-0000-4000-8000-000000000009');
      INSERT INTO files(circle_id,s3_key,filename,mime_type,size_bytes,status,uploaded_by,sha256) VALUES
        ('00000000-0000-4000-8000-000000000001','k1','a','text/plain',1,'ready','agent:x','aa'),
        ('00000000-0000-4000-8000-000000000001','k2','b','text/plain',2,'pending','agent:x',NULL)`);
    const migration = all.find(m => m.number === 34)!.sql;
    for (let i = 0; i < 2; i++) await pg.exec('BEGIN;' + migration + ';COMMIT;');
    const { rows } = await pg.query('SELECT version,s3_key,status,sha256 FROM file_versions ORDER BY s3_key');
    assert.deepEqual(rows, [{ version: 1, s3_key: 'k1', status: 'ready', sha256: 'aa' }, { version: 1, s3_key: 'k2', status: 'pending', sha256: null }]);
    const access = await pg.query(`SELECT bool_and(has_table_privilege('shared_context_app','file_versions',p)) AS app,
      bool_or(has_table_privilege('shared_context_sql_exec','file_versions',p)) AS executor FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p`);
    assert.deepEqual(access.rows, [{ app: true, executor: false }]);
  } finally {
    await pg.close();
  }
});
