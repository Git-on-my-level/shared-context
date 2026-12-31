import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { compactExpiredHistory } from '../src/compaction.ts';
import { guardCommit } from '../src/sql-guard.ts';
import { appFixture, json, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

test('history views, log pages and exact replay follow chained and mixed renames', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const rows = async (sql: string) => (await f.run('query', { sql })).rows;
    const insert = await f.commit(`CREATE TABLE notes(id bigint PRIMARY KEY, body text, n bigint);
      INSERT INTO notes VALUES (9007199254740993,'first',9007199254740995),(2,'other',3)`);
    const mixed = await f.commit(`UPDATE notes SET body='before' WHERE id=9007199254740993;
      ALTER TABLE notes RENAME COLUMN id TO entry_id; ALTER TABLE notes RENAME TO entries;
      UPDATE entries SET body='after',n=1 WHERE entry_id=9007199254740993`);
    const rename = await f.commit(`ALTER TABLE entries RENAME COLUMN body TO note;
      ALTER TABLE entries RENAME COLUMN entry_id TO k; ALTER TABLE entries RENAME TO items`);
    await f.commit("CREATE TABLE notes(id bigint PRIMARY KEY); INSERT INTO notes VALUES (9007199254740993)");
    const blame = async (table: string) => (await f.run('history', { action: 'blame', table, pk: '9007199254740993' }))
      .commits.map((h: { id: string }) => h.id);
    assert.deepEqual(await blame('items'), [mixed.commit_id, insert.commit_id]);
    assert.equal((await blame('notes')).length, 1);
    assert.equal((await f.run('history', { action: 'log', offset: 1, limit: 1 })).commits[0].id, rename.commit_id);
    const diff = await f.run('history', { action: 'diff', commit_id: insert.commit_id, limit: 1, offset: 1 });
    assert.deepEqual(diff.changes.map((d: { pk: object }) => d.pk), [{ id: 2 }]);
    assert.deepEqual(await rows("SELECT table_name FROM _changes WHERE table_name='entries'"), [{ table_name: 'entries' }]);
    assert.equal((await rows('SELECT head,author_token_id,redacted_at FROM _commits ORDER BY head DESC LIMIT 1'))[0].redacted_at, null);
    for (const sql of ['DROP VIEW _changes', 'UPDATE _changes SET pk=NULL', 'DELETE FROM _changes', 'CREATE VIEW _changes AS SELECT 1'])
      assert.throws(() => guardCommit(sql));
    await f.commit('DROP TABLE notes');
    await f.run('history', { action: 'revert', commit_id: mixed.commit_id });
    assert.deepEqual(await rows('SELECT note,n FROM notes WHERE id=9007199254740993'),
      [{ note: 'first', n: '9007199254740995' }]);
  } finally {
    await pg.close();
  }
});

test('row and commit erasure retain tombstones, protect adjacent rows and reject undo', async () => {
  const { database, pg } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const first = await f.commit("CREATE TABLE notes(id int PRIMARY KEY, body text); INSERT INTO notes VALUES (1,'secret'),(2,'safe')", 'secret');
    const second = await f.commit("UPDATE notes SET body='secret two' WHERE id=1");
    await f.commit('ALTER TABLE notes RENAME TO items; ALTER TABLE items RENAME COLUMN id TO k');
    const target = { action: 'redact', table: 'items', pk: 1 };
    const read = await f.a('/tokens', 'POST', { label: 'Reader', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
    await f.call(read.token, 'history', target, 403);
    for (const args of [{ table: 'items', commit_id: first.commit_id }, {}, { commit_id: first.commit_id, limit: 1 }])
      assert.equal((await json(await f.rpc(f.token.token, 'tools/call', { name: 'history', arguments: { action: 'redact', ...args } }))).error.code, -32602);
    const bob = f.api(await f.login('bob@example.test'));
    await f.a('/circles/family/members', 'POST', { email: 'bob@example.test', role: 'editor' }, 201);
    await bob('/circles/family/history/redact', 'POST', { commit_id: first.commit_id }, 403);
    const result = await f.run('history', target);
    assert.equal(result.changes, 2);
    assert.equal(result.commits, 2);
    const blame = await f.run('history', { ...target, action: 'blame' });
    assert.equal(blame.commits.length, 2);
    for (const h of blame.commits) {
      assert.equal(h.redacted, true);
      assert.equal(h.message, '[redacted]');
      assert.equal(h.revertable, false);
      assert.ok(h.redacted_at && h.redacted_by.startsWith('agent:'));
      assert.equal((await f.run('history', { action: 'revert', commit_id: h.id }, 409)).code, 'history_redacted');
    }
    const diff = await f.a('/circles/family/history/' + first.commit_id);
    assert.equal(diff.commit.sql_text, '');
    assert.equal(diff.changes[0].after_diff, null);
    assert.equal(diff.changes[1].after_diff.body, 'safe');
    const page = await f.a('/circles/family/history/' + first.commit_id + '?offset=1&limit=1');
    assert.deepEqual(page.changes, [diff.changes[1]]);
    const feed = await f.run('changes');
    assert.equal(feed.commits.find((h: { commit_id: string }) => h.commit_id === first.commit_id).redacted, true);
    await f.run('history', { ...target, commit_id: second.commit_id, pk: 2 }, 404);
    const path = '/api/circles/family/history/redact';
    await json(await f.request(path, { method: 'POST',
      headers: { authorization: 'Bearer ' + f.token.token, 'content-type': 'application/json' },
      body: JSON.stringify({ commit_id: second.commit_id, redact_pk: true }) }));
    assert.equal((await f.run('history', { ...target, action: 'blame' })).commits.length, 1);
    await f.a('/circles/family/history/redact', 'POST', { commit_id: first.commit_id, redact_pk: true });
    const changes = (await f.run('query', { sql: "SELECT pk,after_diff,redacted_at FROM _changes WHERE table_name='notes'" })).rows;
    assert.equal(changes.length, 3);
    for (const change of changes) {
      assert.deepEqual(change.pk, { $redacted: true });
      assert.equal(change.after_diff, null);
      assert.ok(change.redacted_at);
    }
    const bytes = async () => (await pg.query('SELECT history_bytes FROM circles')).rows;
    const before = await bytes();
    await pg.exec('SELECT sc_recount_history_bytes()');
    assert.deepEqual(await bytes(), before);
    await f.a('/circles/family/archive', 'POST');
    await f.run('history', { ...target, circle: f.circle.id }, 409);
  } finally {
    await pg.close();
  }
});

test('revert uses current names through compacted renames, even with a reused table name', async () => {
  const { database, pg } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const original = await f.commit("CREATE TABLE a(id int PRIMARY KEY, note text); INSERT INTO a VALUES (1,'old')");
    const update = await f.commit("UPDATE a SET note='new'");
    const rename = await f.commit('ALTER TABLE a RENAME COLUMN id TO k; ALTER TABLE a RENAME COLUMN note TO body; ALTER TABLE a RENAME TO b');
    await f.commit("CREATE TABLE a(id int PRIMARY KEY,note text); INSERT INTO a VALUES(1,'new')");
    await pg.query("UPDATE commits SET created_at=now()-interval '60 days' WHERE id=ANY($1)", [[rename.commit_id, original.commit_id]]);
    assert.equal((await compactExpiredHistory(database)).compacted, 2);
    const blame = await f.run('history', { action: 'blame', table: 'b', pk: 1 });
    assert.equal(blame.commits[1].compacted, true);
    await f.run('history', { action: 'revert', commit_id: update.commit_id });
    assert.deepEqual((await f.run('query', { sql: 'SELECT b.body,a.note FROM b CROSS JOIN a' })).rows, [{ body: 'old', note: 'new' }]);
  } finally {
    await pg.close();
  }
});

test('deletion needs an archived circle and human owner, prunes grants and cleans up pending objects', async () => {
  const { database, pg } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const path = '/circles/family';
    await f.a(path, 'DELETE', undefined, 409);
    const other = (await f.a('/circles', 'POST', { name: 'Other', slug: 'other' }, 201)).circle;
    const both = await f.a('/tokens', 'POST', { label: 'Both', scopes: ['read','write'], allowed_circle_ids: [f.circle.id, other.id] }, 201);
    const bob = f.api(await f.login('bob@example.test'));
    await f.a(path + '/members', 'POST', { email: 'bob@example.test', role: 'editor' }, 201);
    const upload = await f.run('files', { action: 'request_upload', filename: 'test.png', mime_type: 'image/png', size_bytes: 2 });
    await f.commit('CREATE TABLE x(id int PRIMARY KEY, secret text); ALTER TABLE x DROP COLUMN secret');
    await f.commit('INSERT INTO x(id) VALUES (1)');
    assert.deepEqual((await f.run('query', { sql: "SELECT after_diff FROM _changes WHERE table_name='x'" })).rows, [{ after_diff: { id: 1 } }]);
    await f.call(both.token, 'projections', { action: 'create', source_circle: 'family', target_circle: 'other',
      view_name: 'shared_x', select_sql: 'SELECT id FROM x' });
    const third = (await f.a('/circles', 'POST', { name: 'Third', slug: 'third' }, 201)).circle;
    const [workspace] = (await f.a('/workspaces')).workspaces;
    const restricted = await f.a('/tokens', 'POST', {
      label: 'Restricted', scopes: ['read','write'], workspace_id: workspace.id, write_circle_ids: [f.circle.id],
    }, 201);
    const downstream = await f.a('/tokens', 'POST', { label: 'Downstream', scopes: ['read','write'],
      allowed_circle_ids: [other.id, third.id] }, 201);
    await f.call(downstream.token, 'projections', { action: 'create', source_circle: 'other', target_circle: 'third',
      view_name: 'downstream_x', select_sql: 'SELECT id FROM shared_x' });
    await f.run('webhooks', { action: 'create', url: 'https://receiver.example.com/events' });
    const [{ schema_name, role_name }] = (await pg.query<{ schema_name: string; role_name: string }>(
      'SELECT schema_name,role_name FROM circles WHERE id=$1', [f.circle.id])).rows;
    await f.a(path + '/archive', 'POST');
    await bob(path, 'DELETE', undefined, 403);
    await json(await f.request('/api' + path, { method: 'DELETE', headers: { authorization: 'Bearer ' + f.token.token } }), 403);
    f.deleteStatus.value = 503;
    assert.equal((await f.a(path, 'DELETE')).object_deletes_failed, 1);
    assert.ok(f.deleted[0].includes(upload.file_id));
    const remaining = await f.call(restricted.token, 'discover');
    assert.deepEqual(remaining.caller.write_circle_ids, []);
    assert.ok(remaining.circles.every((c: { permissions: { write: boolean } }) => !c.permissions.write));
    const audit = (await f.a('/workspaces/' + workspace.slug + '/audit-log?action=projection.revoked')).events;
    assert.equal(audit.length, 2);
    assert.deepEqual((await pg.query('SELECT 1 FROM circle_webhooks UNION ALL SELECT 1 FROM circle_projections')).rows, []);
    assert.deepEqual((await pg.query("SELECT 1 FROM pg_class WHERE relname IN ('shared_x','downstream_x')")).rows, []);
    assert.deepEqual((await pg.query('SELECT 1 FROM pg_namespace WHERE nspname=ANY($1)', [[schema_name, 'w_' + schema_name, 'r_' + schema_name]])).rows, []);
    assert.deepEqual((await pg.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role_name])).rows, []);
    assert.deepEqual((await pg.query('SELECT allowed_circle_ids FROM agent_tokens WHERE label=$1', ['Both'])).rows, [{ allowed_circle_ids: [other.id] }]);
    await f.run('discover', {}, 401);
    assert.equal((await f.call(both.token, 'discover')).circles[0].id, other.id);
  } finally {
    await pg.close();
  }
});
