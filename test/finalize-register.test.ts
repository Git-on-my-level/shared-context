import { test } from './runner.ts';
import assert from 'node:assert/strict';
import { appFixture, setupAgent, setup, file } from './fixture.ts';
import { openPglite } from '../dev/pglite.ts';
import type { Database, Query } from '../src/model.ts';

async function circles() {
  const s = await setup();
  const mk = async (slug: string, template: string) => {
    const { circle } = await s.a('/circles', 'POST', { name: slug, slug, template }, 201);
    const rw = await s.a('/tokens', 'POST', { label: 'RW ' + slug, scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }, 201);
    const ro = await s.a('/tokens', 'POST', { label: 'RO ' + slug, scopes: ['read'], allowed_circle_ids: [circle.id] }, 201);
    return { circle, rw, ro, run: (name: string, args: Record<string, unknown> = {}, status = 200) => s.call(rw.token, name, { circle: slug, ...args }, status) };
  };
  const text = new TextEncoder();
  // Request an upload and put bytes in the fake store; returns the file id and the stored key.
  const put = async (c: Awaited<ReturnType<typeof mk>>, name = 'plan.csv', body = 'a,b\n1,2\n') => {
    const bytes = text.encode(body);
    const up = await c.run('files', { action: 'request_upload', filename: name, mime_type: 'text/csv', size_bytes: bytes.byteLength });
    const key = up.upload_url.split('/put/')[1];
    s.objects.set(key, bytes.byteLength);
    s.contents.set(key, bytes);
    return { id: up.file_id as string, bytes };
  };
  // Older circles may have no files table. The guarded API protects it from drops.
  const withoutFiles = async () => {
    const circle = await mk('legacy', 'starter');
    const row = s.sql.prepare('SELECT schema_name FROM circles WHERE id=?').get(circle.circle.id);
    s.sql.exec(`DROP TABLE "${row!.schema_name}".files`);
    return circle;
  };
  return { ...s, mk, put, withoutFiles };
}
const sha = async (b: Uint8Array<ArrayBuffer>) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b)), (n) => n.toString(16).padStart(2, '0')).join('');

test('finalize_upload with register saves the files row and a commit in one call', async () => {
  const t = await circles();
  const docs = await t.mk('docs', 'starter');
  const { id } = await t.put(docs);
  const done = await docs.run('files', {
    action: 'finalize_upload', file_id: id,
    register: { title: "Ops; 'plan' \\ v1", tags: ['ops', 'runbook'], owned_by: 'ops-team', notes: "Line one;\nline 'two'" },
  });
  assert.equal(done.status, 'ready');
  assert.equal(done.registered, true);
  assert.match(done.commit_id, /^[0-9a-f-]{36}$/);
  const row = (await docs.run('query', { sql: 'SELECT * FROM files' })).rows;
  assert.equal(row.length, 1);
  assert.deepEqual(
    [row[0].file_id, row[0].title, row[0].mime_type, row[0].tags, row[0].owned_by, row[0].notes],
    [id, "Ops; 'plan' \\ v1", 'text/csv', 'ops,runbook', 'ops-team', "Line one;\nline 'two'"],
  );
  const log = await docs.run('history', { action: 'log', limit: 1 });
  assert.equal(log.commits[0].id, done.commit_id);
  assert.deepEqual(log.commits[0].tables_touched, ['files']);
  const list = await docs.run('files', { action: 'list' });
  assert.equal(list.files[0].registered, true);
  // Registering again (same id) is an upsert, not a duplicate; omitted fields keep their value.
  const again = await docs.run('files', { action: 'finalize_upload', file_id: id, register: { notes: 'second' } });
  assert.equal(again.registered, true);
  assert.equal(again.sha256, done.sha256);
  const rows = (await docs.run('query', { sql: 'SELECT title,notes FROM files' })).rows;
  assert.deepEqual(rows, [{ title: "Ops; 'plan' \\ v1", notes: 'second' }]);
  // Finalizing again without register is still an error.
  await docs.run('files', { action: 'finalize_upload', file_id: id }, 409);
});

test('register {} uses the filename as title; omitting register keeps the old response', async () => {
  const t = await circles();
  const docs = await t.mk('docs', 'starter');
  const a = await t.put(docs, 'one.csv');
  const b = await t.put(docs, 'two.csv');
  const plain = await docs.run('files', { action: 'finalize_upload', file_id: a.id });
  assert.equal(plain.registered, false);
  assert.equal('commit_id' in plain, false);
  const reg = await docs.run('files', { action: 'finalize_upload', file_id: b.id, register: {} });
  assert.equal(reg.registered, true, JSON.stringify(reg));
  const rows = (await docs.run('query', { sql: 'SELECT title,tags FROM files' })).rows;
  assert.deepEqual(rows, [{ title: 'two.csv', tags: null }]);
});

test('a failed registration still finalizes the upload and says why', async () => {
  const t = await circles();
  const blank = await t.withoutFiles();
  const { id } = await t.put(blank);
  const done = await blank.run('files', { action: 'finalize_upload', file_id: id, register: { title: 'x' } });
  assert.equal(done.status, 'ready');
  assert.equal(done.registered, false);
  assert.equal(done.register_code, 'files_table_incompatible');
  assert.match(done.register_error, /missing column file_id; missing column title/);
  assert.equal('commit_id' in done, false);
  assert.equal((await blank.run('files', { action: 'list' })).files[0].status, 'ready');
});

test('register respects write access', async () => {
  const t = await circles();
  const docs = await t.mk('docs', 'starter');
  const { id } = await t.put(docs);
  await t.call(docs.ro.token, 'files', { circle: 'docs', action: 'finalize_upload', file_id: id, register: {} }, 403);
  assert.equal((await docs.run('files', { action: 'list', status: 'pending' })).total, 1);
});

test('register input is validated', async () => {
  const t = await circles();
  const docs = await t.mk('docs', 'starter');
  const { id } = await t.put(docs);
  for (const bad of [{ register: { nope: 1 } }, { register: { tags: new Array(21).fill('a') } }, { register: { title: '' } }, { sha256: 'abc' }]) {
    const body = await (await t.rpc(docs.rw.token, 'tools/call', { name: 'files', arguments: { circle: 'docs', action: 'finalize_upload', file_id: id, ...bad } })).json();
    assert.equal(body.error?.code, -32602, JSON.stringify(bad));
  }
  // Not valid on other actions.
  const body = await (await t.rpc(docs.rw.token, 'tools/call', { name: 'files', arguments: { circle: 'docs', action: 'get_download_url', file_id: id, register: {} } })).json();
  assert.equal(body.error?.code, -32602);
});

test('finalize_upload stores and lists a verified sha256 and rejects a wrong one', async () => {
  const t = await circles();
  const docs = await t.mk('docs', 'starter');
  const { id, bytes } = await t.put(docs);
  const good = await sha(bytes);
  const wrong = await docs.run('files', { action: 'finalize_upload', file_id: id, sha256: '0'.repeat(64) }, 409);
  assert.match(JSON.stringify(wrong), /sha256_mismatch/);
  assert.match(JSON.stringify(wrong), new RegExp(good));
  assert.equal((await docs.run('files', { action: 'list', status: 'pending' })).total, 1);
  const done = await docs.run('files', { action: 'finalize_upload', file_id: id, sha256: good.toUpperCase() });
  assert.equal(done.sha256, good);
  const list = await docs.run('files', { action: 'list' });
  assert.equal(list.files[0].sha256, good);
  // Without a client hash the stored bytes are still hashed.
  const other = await t.put(docs, 'two.csv', 'x');
  assert.equal((await docs.run('files', { action: 'finalize_upload', file_id: other.id })).sha256, await sha(other.bytes));
});

test('sha256 is not accepted for files above the hashing cap', async () => {
  const t = await circles();
  const docs = await t.mk('docs', 'starter');
  t.sql.exec("UPDATE workspaces SET plan='pro'");
  const up = await docs.run('files', { action: 'request_upload', filename: 'big.csv', mime_type: 'text/csv', size_bytes: 11 * 1024 * 1024 });
  t.objects.set(up.upload_url.split('/put/')[1], 11 * 1024 * 1024);
  const res = await docs.run('files', { action: 'finalize_upload', file_id: up.file_id, sha256: 'a'.repeat(64) }, 400);
  assert.match(JSON.stringify(res), /10 MiB/);
  const ok = await docs.run('files', { action: 'finalize_upload', file_id: up.file_id });
  assert.equal(ok.sha256, null);
});

test('discover reports freshness per circle in structuredContent and the text index', async () => {
  const t = await circles();
  const docs = await t.mk('docs', 'starter');
  const blank = await t.withoutFiles();
  const { id } = await t.put(docs);
  await docs.run('files', { action: 'finalize_upload', file_id: id });
  const first = (await docs.run('discover')).circles[0];
  assert.equal(first.freshness.stale_count, null);
  assert.equal(first.freshness.stale_reason, 'no_v_stale_queue');
  assert.equal(first.freshness.unregistered_files_count, 1);
  assert.match(first.freshness.last_commit_at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  const missing = (await blank.run('discover')).circles[0].freshness;
  assert.ok(missing.last_commit_at);
  assert.equal(missing.stale_count, null);
  assert.equal(missing.stale_reason, 'no_v_stale_queue');
  assert.equal(missing.unregistered_files_count, null);
  const head = first.head_commit_id;
  await t.a('/circles/' + docs.circle.id, 'PATCH', { allow_agent_ddl: true });
  await docs.run('commit', {
    message: 'stale view', expected_head: head,
    sql: "CREATE TABLE items(id text PRIMARY KEY, review_by timestamptz); CREATE VIEW v_stale_queue AS SELECT id FROM items WHERE review_by < now(); INSERT INTO items VALUES ('a','2020-01-01'),('b','2999-01-01'),('c','2020-01-02'); INSERT INTO files(file_id,title) VALUES ('" + id + "','Reg')",
  });
  const after = (await docs.run('discover', { detail: 'full' })).circles[0];
  assert.equal(after.freshness.stale_count, 2);
  assert.equal('stale_reason' in after.freshness, false);
  assert.equal(after.freshness.unregistered_files_count, 0);
  const rpc = await (await t.rpc(docs.rw.token, 'tools/call', { name: 'discover', arguments: {} })).json();
  assert.match(rpc.result.content[0].text, /\n {2}freshness: last_commit=\d{4}-\d\d-\d\dT\d\d:\d\dZ stale=2 unregistered_files=0\n/);
  const text = (await (await t.rpc(blank.rw.token, 'tools/call', { name: 'discover', arguments: {} })).json()).result.content[0].text;
  assert.match(text, /freshness: last_commit=\S+ stale=n\/a \(no v_stale_queue\) unregistered_files=n\/a/);
  const withView = (await (await t.rpc(docs.rw.token, 'tools/call', { name: 'discover', arguments: {} })).json()).result.content[0].text;
  assert.doesNotMatch(withView, /no v_stale_queue/);
});

test('register honors expected_head and agent_label like commit, and a head conflict can be retried', async () => {
  const t = await circles();
  const docs = await t.mk('docs', 'starter');
  const a = await t.put(docs, 'a.csv');
  const head = (await docs.run('discover')).circles[0].head;
  const ok = await docs.run('files', {
    action: 'finalize_upload', file_id: a.id, register: {}, expected_head: head, agent_label: 'astra-bot',
  });
  assert.equal(ok.registered, true);
  const log = await docs.run('history', { action: 'log', limit: 1 });
  assert.match(log.commits[0].author_agent_label, /\(astra-bot\)$/);
  // A stale head: the upload stays finalized, registration reports the conflict, and a retry with the new head works.
  const b = await t.put(docs, 'b.csv');
  const stale = await docs.run('files', { action: 'finalize_upload', file_id: b.id, register: {}, expected_head: head });
  assert.equal(stale.status, 'ready');
  assert.equal(stale.registered, false);
  assert.equal(stale.register_code, 'head_conflict');
  assert.equal(stale.head_commit_id, ok.commit_id);
  assert.equal(stale.head, ok.head);
  assert.equal(stale.commits_since, 1);
  assert.equal((await docs.run('query', { sql: 'SELECT count(*) AS n FROM files' })).rows[0].n, 1);
  const retry = await docs.run('files', { action: 'finalize_upload', file_id: b.id, register: {}, expected_head: stale.head });
  assert.equal(retry.registered, true);
  assert.equal((await docs.run('query', { sql: 'SELECT count(*) AS n FROM files' })).rows[0].n, 2);
});

test('legacy finalize reports whether the file is already registered; bad arguments name the field', async () => {
  const t = await circles();
  const docs = await t.mk('docs', 'starter');
  const blank = await t.withoutFiles();
  const a = await t.put(docs);
  assert.equal((await docs.run('files', { action: 'finalize_upload', file_id: a.id })).registered, false);
  const b = await t.put(blank);
  assert.equal((await blank.run('files', { action: 'finalize_upload', file_id: b.id })).registered, null);
  const body = await (await t.rpc(docs.rw.token, 'tools/call', { name: 'files', arguments: { circle: 'docs', action: 'list', bogus_field: 1 } })).json();
  assert.equal(body.error.code, -32602);
  assert.match(body.error.message, /^Invalid arguments: .*bogus_field/);
  const wrongType = await (await t.rpc(docs.rw.token, 'tools/call', { name: 'files', arguments: { circle: 'docs', action: 'list', limit: 'many' } })).json();
  assert.match(wrongType.error.message, /limit/);
});

test('registration adapts to hand-made files tables and reports all preflight problems', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const removeFiles = async (id: string) => {
      const [row] = (await pg.query<{ schema_name: string }>('SELECT schema_name FROM circles WHERE id=$1', [id])).rows;
      await pg.exec(`DROP TABLE "${row.schema_name}".files CASCADE`);
    };
    const custom = async (slug: string, sql: string) => {
      const { circle } = await f.a('/circles', 'POST', { name: slug, slug, template: 'starter' }, 201);
      const token = await f.a('/tokens', 'POST', {
        label: 'Files', scopes: ['read', 'write'], allowed_circle_ids: [circle.id],
      }, 201);
      const run = (name: string, args: object) => f.call(token.token, name, args);
      await removeFiles(circle.id);
      await run('commit', { sql, message: 'Create files table' });
      return run;
    };
    const upload = async (run: Awaited<ReturnType<typeof custom>>, register: object) => {
      const up = await run('files', { action: 'request_upload', ...file });
      f.objects.set(up.upload_url.split('/put/')[1], file.size_bytes);
      return run('files', { action: 'finalize_upload', file_id: up.file_id, register });
    };
    await removeFiles(f.circle.id);
    await f.commit('CREATE TABLE files(file_id uuid PRIMARY KEY, title text, tags text[])');
    const tags = ["ops,runbook", "owner's notes"];
    const array = await upload(f.run, { tags });
    assert.equal(array.registered, true);
    const empty = await upload(f.run, { tags: [] });
    assert.equal(empty.registered, true);
    const rows = (await f.run('query', { sql: 'SELECT file_id, tags FROM files' })).rows;
    assert.deepEqual(rows.find((r: { file_id: string }) => r.file_id === array.file_id).tags, tags);
    assert.deepEqual(rows.find((r: { file_id: string }) => r.file_id === empty.file_id).tags, []);

    const minimal = await custom('minimal', 'CREATE TABLE files(file_id text PRIMARY KEY, title text)');
    const noTags = await upload(minimal, { tags });
    assert.equal(noTags.registered, true);
    assert.match(noTags.register_note, /no tags column/);

    const generated = await custom('generated-columns', 'CREATE TABLE files(file_id uuid PRIMARY KEY, title text)');
    const [{ schema_name }] = (await pg.query<{ schema_name: string }>(
      "SELECT schema_name FROM circles WHERE slug='generated-columns'",
    )).rows;
    await pg.exec(`ALTER TABLE "${schema_name}".files
      ADD COLUMN mime_type text GENERATED ALWAYS AS ('text/plain'::text) STORED NOT NULL,
      ADD COLUMN notes text GENERATED ALWAYS AS (upper(title)) STORED NOT NULL,
      ADD COLUMN title_length int GENERATED ALWAYS AS (length(title)) STORED NOT NULL`);
    assert.equal((await generated('discover', { detail: 'summary' })).circles[0].freshness.files_table_issue, undefined);
    const computed = await upload(generated, { title: 'Plan', notes: 'ignored' });
    assert.equal(computed.registered, true);
    const patch = await generated('files', { action: 'finalize_upload', file_id: computed.file_id, register: { title: 'Revised', notes: 'ignored' } });
    assert.equal(patch.registered, true);
    assert.deepEqual((await generated('query', { sql: 'SELECT title, mime_type, notes, title_length FROM files' })).rows,
      [{ title: 'Revised', mime_type: 'text/plain', notes: 'REVISED', title_length: 7 }]);

    const strict = await custom('strict',
      'CREATE TABLE files(file_id uuid PRIMARY KEY, title int, kind text NOT NULL, category text NOT NULL)');
    const discovery = await strict('discover', { detail: 'summary' });
    assert.match(discovery.circles[0].freshness.files_table_issue, /kind is NOT NULL without a default/);
    const incompatible = await upload(strict, { notes: 'Missing column' });
    assert.equal(incompatible.status, 'ready');
    assert.equal(incompatible.registered, false);
    assert.equal(incompatible.register_code, 'files_table_incompatible');
    for (const problem of ['missing column notes', 'title has incompatible type integer',
      'kind is NOT NULL without a default', 'category is NOT NULL without a default'])
      assert.ok(incompatible.register_error.includes(problem), incompatible.register_error);
    assert.deepEqual((await strict('query', { sql: 'SELECT file_id FROM files' })).rows, []);
  } finally {
    await pg.close();
  }
});

test('a failed registration savepoint release leaves the upload ready without commit side effects', async () => {
  const { pg, database } = await openPglite();
  try {
    let failRelease = false;
    let webhookLookups = 0;
    const controlled: Database = {
      transaction(fn, readOnly) {
        return database.transaction((db) => {
          const query: Query = async (sql, ...args) => {
            if (sql.startsWith('SELECT DISTINCT circle_id FROM circle_webhooks')) webhookLookups++;
            if (failRelease && sql === 'RELEASE SAVEPOINT register_file') {
              failRelease = false;
              return db.query('SELECT 1 / 0');
            }
            return db.query(sql, ...args);
          };
          return fn({ ...db, query });
        }, readOnly);
      },
    };
    const f = await setupAgent(appFixture(controlled));
    const initial = (await f.run('discover')).circles[0];
    await f.run('webhooks', { action: 'create', url: 'https://receiver.example.com/register', ignore_self: false });
    const up = await f.run('files', { action: 'request_upload', ...file });
    f.objects.set(up.upload_url.split('/put/')[1], file.size_bytes);
    const commitUsage = async () => (await pg.query<{ n: string }>(
      'SELECT sum(commits)::bigint AS n FROM usage_daily WHERE token_id=$1', [f.token.id],
    )).rows[0].n;
    const before = await commitUsage();
    const lookups = webhookLookups;
    const input = { action: 'finalize_upload', file_id: up.file_id, register: {} };
    failRelease = true;
    const failed = await f.run('files', input);
    assert.equal(failed.status, 'ready');
    assert.equal(failed.registered, false);
    assert.match(failed.register_error, /division by zero/);
    assert.equal(webhookLookups, lookups);
    assert.equal(await commitUsage(), before);
    assert.equal(f.deliveries.length, 0);
    assert.deepEqual((await f.run('query', { sql: 'SELECT file_id FROM files' })).rows, []);
    assert.equal((await f.run('discover')).circles[0].head, initial.head);

    const retried = await f.run('files', input);
    assert.equal(retried.registered, true);
    assert.equal(retried.head, initial.head + 1);
    assert.equal(webhookLookups, lookups + 1);
    assert.equal(Number(await commitUsage()), Number(before) + 1);
    assert.equal(f.deliveries.length, 1);
    assert.equal(JSON.parse(f.deliveries[0].body).commit_id, retried.commit_id);
  } finally {
    await pg.close();
  }
});

test('delete with unregister audits once and retries only cleanup if storage fails', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const up = await f.run('files', { action: 'request_upload', ...file });
    f.objects.set(up.upload_url.split('/put/')[1], file.size_bytes);
    const registered = await f.run('files', { action: 'finalize_upload', file_id: up.file_id, register: {} });
    const input = { action: 'delete', file_id: up.file_id, unregister: true };
    f.deleteStatus.value = 502;
    const failed = await f.run('files', input, 502);
    assert.equal(failed.code, 'storage_delete_pending');
    assert.deepEqual((await f.run('query', { sql: 'SELECT file_id FROM files' })).rows, []);
    assert.equal((await f.run('discover')).circles[0].head, registered.head + 1);
    const audit = (await f.run('history', { action: 'log' })).commits[0];

    f.deleteStatus.value = 204;
    const removed = await f.run('files', input);
    assert.equal(removed.cleanup_retry, true);
    assert.equal(removed.warning, undefined);
    assert.deepEqual((await f.run('query', { sql: 'SELECT * FROM files' })).rows, []);
    const log = await f.run('history', { action: 'log' });
    assert.equal(log.commits[0].id, audit.id);
    assert.equal(log.commits[0].row_changes_count, 1);
    assert.equal(log.commits[0].head, registered.head + 1);

    const unregistered = await f.run('files', { action: 'request_upload', ...file });
    const pending = await f.run('files', { ...input, file_id: unregistered.file_id });
    assert.equal(pending.unregistered, false);
    assert.equal(pending.commit_id, null);
    assert.equal((await f.run('discover')).circles[0].head, log.commits[0].head);
  } finally {
    await pg.close();
  }
});

test('slow S3 deletion starts after commit and cannot time out the unregister audit', async () => {
  const { database, pg } = await openPglite();
  try {
    let deleting = false;
    const f = await setupAgent(appFixture({
      transaction(fn, options) {
        return database.transaction(fn, deleting ? { deadlineMs: 250 } : options);
      },
    }));
    const up = await f.run('files', { action: 'request_upload', ...file });
    f.objects.set(up.upload_url.split('/put/')[1], file.size_bytes);
    const registered = await f.run('files', { action: 'finalize_upload', file_id: up.file_id, register: {} });
    const remove = f.s3.delete;
    f.s3.delete = async key => {
      await new Promise(resolve => setTimeout(resolve, 300));
      const rows = await database.transaction(db => db.query('SELECT status FROM files WHERE id=$1', [up.file_id]), true);
      assert.deepEqual(rows, [{ status: 'deleted' }]);
      return remove(key);
    };
    deleting = true;
    const result = await f.run('files', { action: 'delete', file_id: up.file_id, unregister: true });
    deleting = false;
    assert.equal(result.unregistered, true);
    assert.equal(f.objects.size, 0);
    assert.equal((await f.run('discover')).circles[0].head, registered.head + 1);
    assert.deepEqual((await pg.query('SELECT id FROM files WHERE id=$1', [up.file_id])).rows, []);
  } finally {
    await pg.close();
  }
});
