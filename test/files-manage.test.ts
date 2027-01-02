import { test } from './runner.ts';
import assert from 'node:assert/strict';
import { setup, file, json } from './fixture.ts';
import { sweepExpiredPendingFiles, PENDING_TTL_MS } from '../src/files.ts';

// A starter circle has the built-in files table, so list can report registered true or false.
async function starter() {
  const s = await setup();
  const { circle } = await s.a('/circles', 'POST', { name: 'Docs', slug: 'docs', template: 'starter' }, 201);
  const rw = await s.a('/tokens', 'POST', { label: 'RW', scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }, 201);
  const ro = await s.a('/tokens', 'POST', { label: 'RO', scopes: ['read'], allowed_circle_ids: [circle.id] }, 201);
  const run = (name: string, args: Record<string, unknown> = {}, status = 200) =>
    s.call(rw.token, name, { circle: 'docs', ...args }, status);
  const upload = async (name = 'a.png', finalize = true) => {
    const up = await run('files', { action: 'request_upload', ...file, filename: name });
    if (finalize) {
      s.objects.set(up.upload_url.split('/put/')[1], file.size_bytes);
      await run('files', { action: 'finalize_upload', file_id: up.file_id });
    }
    return up.file_id as string;
  };
  const age = (id: string, ms: number) =>
    s.sql.prepare('UPDATE files SET created_at=? WHERE id=?').run(new Date(Date.now() - ms).toISOString(), id);
  return { ...s, circle, rw, ro, run, upload, age };
}
const HOUR = 3600_000;

test('files list reports registered true/false, filters by status and limits', async () => {
  const t = await starter();
  const ready = await t.upload('ready.png');
  const registered = await t.upload('registered.png');
  const pending = await t.upload('pending.png', false);
  const head = (await t.run('discover')).circles[0].head_commit_id;
  await t.run('commit', {
    message: 'register', expected_head: head,
    sql: "INSERT INTO files(file_id,title) VALUES ('" + registered + "','Registered')",
  });
  const list = await t.run('files', { action: 'list' });
  assert.equal(list.circle.slug, 'docs');
  assert.equal(list.total, 2);
  assert.deepEqual(
    Object.fromEntries(list.files.map((f: { file_id: string; registered: boolean }) => [f.file_id, f.registered])),
    { [ready]: false, [registered]: true },
  );
  const first = list.files[0];
  assert.deepEqual(Object.keys(first).sort(), ['created_at', 'file_id', 'filename', 'finalized_at', 'mime_type', 'registered', 'sha256', 'size_bytes', 'status', 'uploaded_by', 'version']);
  assert.equal(first.size_bytes, 12);
  assert.equal(first.status, 'ready');
  assert.match(first.created_at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  const pend = await t.run('files', { action: 'list', status: 'pending' });
  assert.deepEqual(pend.files.map((f: { file_id: string }) => f.file_id), [pending]);
  assert.equal(pend.files[0].finalized_at, null);
  assert.equal((await t.run('files', { action: 'list', status: 'all' })).total, 3);
  const one = await t.run('files', { action: 'list', status: 'all', limit: 1 });
  assert.equal(one.files.length, 1);
  assert.equal(one.total, 3);
  // Read-only tokens may list.
  assert.equal((await t.call(t.ro.token, 'files', { circle: 'docs', action: 'list' })).total, 2);
  for (const bad of [{ limit: 0 }, { limit: 201 }, { status: 'deleted' }, { file_id: crypto.randomUUID() }]) {
    const body = await (await t.rpc(t.rw.token, 'tools/call', { name: 'files', arguments: { circle: 'docs', action: 'list', ...bad } })).json();
    assert.equal(body.error?.code, -32602, JSON.stringify(bad));
  }
});

test('REST and MCP page byte-bounded file lists past 200 matching uploads', async () => {
  const t = await starter();
  const insert = t.sql.prepare(`INSERT INTO files(id,circle_id,s3_key,filename,mime_type,size_bytes,status,uploaded_by,created_at)
    VALUES(?,?,?,?,?,?,'pending',?,?)`);
  const ids = Array.from({ length: 230 }, () => crypto.randomUUID()).sort();
  const created = new Date().toISOString();
  for (const id of ids)
    insert.run(id, t.circle.id, 'test/' + id, '界'.repeat(150) + '.png', file.mime_type, file.size_bytes, 'agent:' + t.rw.id, created);
  await t.upload('ready.png');

  const path = '/circles/docs/files?status=pending&limit=200';
  const bearerList = async (offset: number) => json(await t.request('/api' + path + '&offset=' + offset, {
    headers: { Authorization: 'Bearer ' + t.ro.token },
  }));
  for (const fetchPage of [
    (offset: number) => t.a(path + '&offset=' + offset),
    (offset: number) => t.call(t.ro.token, 'files', { action: 'list', circle: 'docs', status: 'pending', limit: 200, offset }),
  ]) {
    const first = await fetchPage(0);
    assert.ok(first.files.length > 0 && first.files.length < 200);
    const seen: string[] = [];
    for (let offset = 0; offset < ids.length;) {
      const page = offset ? await fetchPage(offset) : first;
      assert.equal(page.total, 230);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 32768);
      assert.ok(page.files.length > 0);
      seen.push(...page.files.map((row: { file_id: string }) => row.file_id));
      offset += page.files.length;
      assert.equal(page.truncated, offset < ids.length);
    }
    assert.deepEqual(seen, ids);
    const pastCap = await fetchPage(200);
    assert.deepEqual(pastCap.files.map((row: { file_id: string }) => row.file_id), ids.slice(200));
    const empty = await fetchPage(250);
    assert.deepEqual([empty.files, empty.total, empty.truncated], [[], 230, false]);
  }
  assert.equal((await bearerList(200)).total, 230);
  for (const offset of [-1, 1.5]) {
    const rest = await t.a(path + '&offset=' + offset, 'GET', undefined, 400);
    assert.deepEqual(rest.fields, ['offset']);
    const rpc = await json(await t.rpc(t.ro.token, 'tools/call', {
      name: 'files', arguments: { action: 'list', circle: 'docs', offset },
    }));
    assert.equal(rpc.error.code, -32602);
    assert.match(rpc.error.message, /offset/);
  }
});

test('files list gives registered null when the circle has no files table', async () => {
  const t = await setup();
  const row = t.sql.prepare('SELECT schema_name FROM circles WHERE id=?').get(t.circle.id);
  t.sql.exec(`DROP TABLE "${row!.schema_name}".files`);
  await t.run('files', { action: 'request_upload', ...file });
  const list = await t.run('files', { action: 'list', status: 'all' });
  assert.equal(list.total, 1);
  assert.equal(list.files[0].registered, null);
});

test('files delete needs write access and ownership, removes the object and the row, and warns when still registered', async () => {
  const t = await starter();
  const id = await t.upload('gone.png');
  const registered = await t.upload('kept-row.png');
  const head = (await t.run('discover')).circles[0].head_commit_id;
  await t.run('commit', {
    message: 'register', expected_head: head,
    sql: "INSERT INTO files(file_id,title) VALUES ('" + registered + "','Row')",
  });
  // Read-only token cannot delete; nothing happens.
  await t.call(t.ro.token, 'files', { circle: 'docs', action: 'delete', file_id: id }, 403);
  assert.equal(t.deleted.length, 0);
  const plain = await t.run('files', { action: 'delete', file_id: id });
  assert.deepEqual(
    { deleted: plain.deleted, file_id: plain.file_id, filename: plain.filename, status_was: plain.status_was, warning: plain.warning },
    { deleted: true, file_id: id, filename: 'gone.png', status_was: 'ready', warning: undefined },
  );
  assert.equal(t.deleted.length, 1);
  assert.ok(t.deleted[0].endsWith('/' + id + '/gone.png'));
  await t.run('files', { action: 'get_download_url', file_id: id }, 404);
  await t.run('files', { action: 'delete', file_id: id }, 404);
  const warned = await t.run('files', { action: 'delete', file_id: registered });
  assert.match(warned.warning, /may still exist in the circle's files table/);
  // The circle's own table is never touched by delete.
  const rows = await t.run('query', { sql: 'SELECT file_id FROM files' });
  assert.deepEqual(rows.rows, [{ file_id: registered }]);
  assert.equal((await t.run('files', { action: 'list', status: 'all' })).total, 0);
});

test('files delete accepts pending and missing objects, fails on a storage error, and stays inside the circle', async () => {
  const t = await starter();
  const pending = await t.upload('p.png', false);
  t.deleteStatus.value = 404;
  assert.equal((await t.run('files', { action: 'delete', file_id: pending })).status_was, 'pending');
  const again = await t.upload('x.png');
  t.deleteStatus.value = 500;
  await t.run('files', { action: 'delete', file_id: again }, 502);
  assert.equal((await t.run('files', { action: 'list' })).total, 0, 'failed cleanup never exposes a possibly missing object');
  t.deleteStatus.value = 204;
  // Another user's circle cannot reach this file.
  const b = t.api(await t.login('bob@example.test'));
  const { circle: other } = await b('/circles', 'POST', { name: 'Other' }, 201);
  const bob = await b('/tokens', 'POST', { label: 'Bob', allowed_circle_ids: [other.id], scopes: ['read', 'write'] }, 201);
  await t.call(bob.token, 'files', { action: 'delete', file_id: again }, 404);
  await t.call(bob.token, 'files', { action: 'list' }, 200);
  assert.equal((await t.call(bob.token, 'files', { action: 'list' })).total, 0);
  await t.run('files', { action: 'delete', file_id: again });
});

test('sweepExpiredPendingFiles removes old pending rows only, and request_upload and list sweep opportunistically', async () => {
  const t = await starter();
  const oldPending = await t.upload('old.png', false);
  const recentPending = await t.upload('recent.png', false);
  const oldReady = await t.upload('ready.png');
  t.age(oldPending, 3 * HOUR);
  t.age(recentPending, HOUR);
  t.age(oldReady, 30 * HOUR);
  const ids = () => (t.sql.prepare('SELECT id FROM files WHERE circle_id=? ORDER BY filename').all(t.circle.id) as { id: string }[]).map((r) => r.id);
  assert.equal(ids().length, 3);
  await assert.rejects(t.db.transaction(async db => {
    assert.equal(await sweepExpiredPendingFiles(db, t.s3, t.circle.id), 1);
    throw Error('abort sweep');
  }), /abort sweep/);
  assert.equal(t.deleted.length, 0);
  assert.equal(ids().length, 3);
  // list sweeps the 3h-old pending row (and its store object) but keeps the rest.
  const list = await t.run('files', { action: 'list', status: 'all' });
  assert.deepEqual(list.files.map((f: { file_id: string }) => f.file_id).sort(), [oldReady, recentPending].sort());
  assert.equal(t.deleted.length, 1);
  assert.ok(t.deleted[0].includes(oldPending));
  assert.equal(PENDING_TTL_MS, 2 * HOUR);
  // A failed sweep leaves a durable cleanup key and retries it on the next list.
  assert.equal(ids().includes(oldPending), false);
  const abandoned = await t.upload('abandoned.png', false);
  t.age(abandoned, 3 * HOUR);
  t.deleteStatus.value = 503;
  await t.run('files', { action: 'list' });
  assert.ok(ids().includes(abandoned));
  t.deleteStatus.value = 204;
  await t.run('files', { action: 'list' });
  assert.ok(!ids().includes(abandoned));
  // request_upload sweeps too.
  t.age(recentPending, 2 * HOUR + 60_000);
  const fresh = await t.run('files', { action: 'request_upload', ...file, filename: 'new.png' });
  assert.deepEqual(ids().sort(), [oldReady, fresh.file_id].sort());
  // Direct helper: nothing left to sweep; a broken query never throws.
  const s3 = { delete: async () => 204 } as never;
  assert.equal(await sweepExpiredPendingFiles({ query: async () => { throw Error('boom'); }, afterCommit: () => assert.fail() }, s3, t.circle.id), 0);
});

test('discover puts a compact index in content[0].text and the full structure in structuredContent', async () => {
  const t = await starter();
  await t.a('/circles/' + t.circle.id, 'PATCH', { allow_agent_ddl: true });
  const stmts = ['CREATE TABLE items (id text PRIMARY KEY, title text, status text, review_by text, notes text)'];
  for (let i = 0; i < 6; i++) stmts.push('CREATE TABLE t' + i + ' (id text PRIMARY KEY, a text, b text, c text, d text)');
  stmts.push('CREATE VIEW v_stale AS SELECT id FROM items');
  const shaped = await t.run('commit', { message: 'shape', sql: stmts.join(';\n') });
  const raw = async (args: Record<string, unknown>) =>
    (await (await t.rpc(t.rw.token, 'tools/call', { name: 'discover', arguments: args })).json()).result;
  const full = await raw({ circle: 'docs', detail: 'full' });
  const text: string = full.content[0].text;
  assert.match(text, /^discover \(full\)/);
  assert.match(text, /[\w-]+\/docs role=owner write=true allow_agent_ddl=true head=2\n/);
  assert.equal(full.structuredContent.circles[0].head, shaped.head);
  assert.equal(full.structuredContent.circles[0].head_commit_id, shaped.commit_id);
  assert.match(text, /items(\(0\))?\[id\*,title,status,review_by,notes\]/);
  assert.match(text, /structuredContent/);
  const structured = JSON.stringify(full.structuredContent);
  assert.ok(text.length < structured.length * 0.25, text.length + ' vs ' + structured.length);
  assert.ok(text.length < 1500, String(text.length));
  const tables = full.structuredContent.circles[0].tables;
  assert.equal(tables.find((x: { name: string }) => x.name === 'items').columns[0].pk, true);
  assert.equal(full.structuredContent.circles[0].commits.length > 0, true);
  const summary = await raw({});
  assert.match(summary.content[0].text, /^discover \(summary\): 1 circle/);
  assert.ok(summary.content[0].text.length < 1000, String(summary.content[0].text.length));
  assert.equal(summary.structuredContent.detail, 'summary');
  // Text-only clients can opt in to the whole JSON.
  const asJson = await raw({ circle: 'docs', detail: 'full', format: 'json' });
  assert.deepEqual(JSON.parse(asJson.content[0].text), asJson.structuredContent);
  assert.deepEqual(asJson.structuredContent.circles[0].tables, tables);
});
