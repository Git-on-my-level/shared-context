import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { json, setup } from './fixture.ts';
import { guardCommit, guardQuery } from '../src/sql-guard.ts';

test('guard accepts additive statements and literals, blocks control commands, catalog and schema escapes', async () => {
  const plan = guardCommit(`CREATE TABLE contacts (id uuid PRIMARY KEY, name text);
   ALTER TABLE contacts ADD COLUMN age int;
   CREATE INDEX by_name ON contacts(name);
   COMMENT ON COLUMN contacts.name IS 'Drop; -- literal';
   INSERT INTO contacts (id,name) VALUES (gen_random_uuid(),'A''b');
   UPDATE contacts SET age=43; DELETE FROM contacts WHERE age<0;
   CREATE VIEW people AS SELECT name FROM contacts;`);
  assert.equal(plan.length, 8);
  assert.deepEqual(
    plan.filter((s) => s.instrument).map((s) => s.table),
    ['contacts', 'contacts', 'people'],
  );
  for (const sql of [
    'DROP TABLE t CASCADE',
    'truncate t',
    'ALTER TABLE t DROP COLUMN x CASCADE',
    'GRANT SELECT ON t TO me',
    'REVOKE ALL ON t FROM me',
    'CREATE ROLE r',
    'ALTER ROLE r LOGIN',
    'SET ROLE r',
    'RESET ROLE',
    'SET search_path TO public',
    'COPY t FROM stdin',
    'CREATE FUNCTION f() RETURNS int SECURITY DEFINER',
    'DO $$ BEGIN END $$',
    'UPDATE public.users SET email=null',
    'DELETE FROM "public".users',
    'INSERT INTO other.t VALUES(1)',
    'CREATE VIEW v AS SELECT * FROM other.t',
    'CREATE TABLE x(id int) INHERITS (t)',
    'ALTER TABLE t ADD COLUMN n int, DISABLE TRIGGER ALL',
    'DELETE FROM t; BEGIN',
  ])
    assert.throws(() => guardCommit(sql), sql);
  for (const sql of [
    'SELECT 1; DELETE FROM x',
    'WITH a AS (DELETE FROM x) SELECT * FROM a',
    'SELECT * FROM "pg_catalog".pg_roles',
    'SELECT * FROM pg_class',
    'SELECT * FROM t FOR SHARE',
    'SELECT * FROM public/**/.users',
    'SELECT * FROM other.t',
    'SELECT * FROM t, other.t',
    'SELECT 1 INTO t',
    "SELECT set_config('role','a',true)",
    'SELECT "set_config"()',
    'SELECT * FROM information_schema.tables',
    'SELECT * FROM c_012345678901.t',
    "SELECT nextval('x')",
    'SELECT 1; SET ROLE r',
  ])
    assert.throws(() => guardQuery(sql), sql);
});
test('MCP discovery, handshake, query plan, statement boundaries and limits', async () => {
  const { run, token, rpc, calls, commit } = await setup();
  assert.equal(
    (await json(await rpc(token.token, 'initialize'))).result.serverInfo.name,
    'shared-context',
  );
  assert.deepEqual((await json(await rpc(token.token, 'ping'))).result, {});
  const list = (await json(await rpc(token.token, 'tools/list'))).result.tools;
  assert.deepEqual(
    list.map((t: { name: string }) => t.name),
    ['discover', 'query', 'search', 'commit', 'history', 'proposals', 'files', 'projections', 'changes', 'webhooks', 'admin'],
  );
  const result = await run('query', {
    sql: 'SELECT $1 AS x',
    params: ["a'; delete from contacts"],
  });
  assert.equal(result.rows[0].x, "a'; delete from contacts");
  assert.ok(result.untrusted_content);
  assert.ok(calls.includes('BEGIN TRANSACTION READ ONLY'));
  assert.ok(calls.includes("SET LOCAL statement_timeout = '2000ms'"));
  assert.ok(calls.some((s) => s.startsWith('SET LOCAL ROLE "role_c_')));
  assert.ok(calls.some((s) => s.startsWith('SET LOCAL search_path = "w_c_')));
  await run('query', { sql: 'DELETE FROM t' }, 400);
  const response = await rpc(token.token, 'tools/call', {
    name: 'query',
    arguments: { sql: 'SELECT $1 AS x', params: ['🌊'.repeat(12000)] },
  });
  assert.ok((await response.clone().arrayBuffer()).byteLength <= 32768);
  const oversized = (await json(response)).result.structuredContent;
  assert.equal(oversized.truncated, true);
  assert.deepEqual(oversized.rows, [{ x: { $truncated_bytes: 48002 } }]);
  await commit('CREATE TABLE contacts(id int primary key); INSERT INTO contacts VALUES (1)');
  const summary = (await run('discover')).circles[0];
  assert.equal((await run('discover')).detail, 'summary');
  assert.equal(summary.commits, undefined, 'summary leaves out recent commits');
  assert.equal(summary.tables[0].columns, undefined, 'summary leaves out column schemas');
  assert.deepEqual(summary.tables.map((t: { name: string }) => t.name).sort(), ['contacts', 'files']);
  assert.equal(summary.head_commit_id !== undefined, true);
  assert.equal(typeof summary.allow_agent_ddl, 'boolean');
  const circle = (await run('discover', { detail: 'full' })).circles[0];
  assert.equal(circle.tables[0].columns[0].pk, true);
  assert.equal(circle.commits.length, 2);
  assert.ok(!circle.role_name);
  const named = await run('discover', { circle: circle.slug });
  assert.equal(named.detail, 'full', 'naming a circle defaults to full');
  assert.equal(named.circles[0].tables[0].columns[0].pk, true);
  assert.equal((await run('discover', { circle: circle.slug, detail: 'summary' })).circles[0].commits, undefined);
  const bad = await rpc(token.token, 'tools/call', { name: 'discover', arguments: { detail: 'verbose' } });
  assert.equal((await json(bad)).error.code, -32602);
});
test('DDL and DML are atomic, PK required, stale expected_head reports the locked head', async () => {
  const { run, commit, calls, circle } = await setup();
  const failure = await commit('CREATE TABLE no_key(name text)', 'Missing key', 400);
  assert.match(failure.error, /PRIMARY KEY/);
  assert.equal(calls.at(-1), 'ROLLBACK');
  assert.deepEqual((await run('discover')).circles[0].tables.map((t: { name: string }) => t.name), ['files']);
  const first = await run('commit', {
    sql: 'CREATE TABLE t(id int primary key)',
    expected_head: circle.head_commit_id,
    message: 'Setup',
  });
  await run('history', { action: 'revert', commit_id: first.commit_id }, 409);
  const input = {
    sql: 'INSERT INTO t VALUES (1)',
    expected_head: first.commit_id,
    message: 'Record',
  };
  const second = await run('commit', input);
  assert.equal(second.parent_commit_id, first.commit_id);
  assert.equal((await run('commit', input, 409)).head_commit_id, second.commit_id);
  await commit('INSERT INTO t VALUES (2); INSERT INTO t VALUES (1)', 'Duplicate', 409);
  assert.deepEqual((await run('query', { sql: 'SELECT * FROM t' })).rows, [{ id: 1 }]);
  const history = await run('history', { action: 'log' });
  assert.equal(history.commits.length, 3);
  assert.equal(history.commits[0].id, second.commit_id);
});
test('column diffs, PK blame, author, reverse-order undo and conflicting edits', async () => {
  const { run, commit } = await setup();
  const first = await commit(
    "CREATE TABLE t(id int PRIMARY KEY, a text, b text); INSERT INTO t VALUES(1,'x','keep'),(2,'y','saved')",
  );
  assert.equal(first.row_changes_count, 2);
  const second = await commit(
    "UPDATE t SET a='z' WHERE id=1; UPDATE t SET a=a; DELETE FROM t WHERE id=2; INSERT INTO t VALUES (2,'new',null)",
    'Changes',
  );
  const { changes } = await run('history', { action: 'diff', commit_id: second.commit_id });
  assert.equal(second.row_changes_count, 3);
  assert.deepEqual(changes[0], {
    table_name: 't',
    op: 'UPDATE',
    pk: { id: 1 },
    before_diff: { a: 'x' },
    after_diff: { a: 'z' },
  });
  assert.deepEqual(changes[1].before_diff, { id: 2, a: 'y', b: 'saved' });
  assert.equal(changes[1].after_diff, null);
  assert.deepEqual(changes[2].after_diff, { id: 2, a: 'new', b: null });
  assert.equal(changes[2].before_diff, null);
  const blame = { action: 'blame', table: 't', pk: { id: 2 } };
  assert.deepEqual(
    (await run('history', blame)).commits.map((c: { id: string }) => c.id),
    [second.commit_id, first.commit_id],
  );
  assert.deepEqual((await run('history', { ...blame, author: 'nobody' })).commits, []);
  const undo = await run('history', { action: 'revert', commit_id: second.commit_id });
  assert.equal(undo.reverts_commit_id, second.commit_id);
  assert.equal(undo.row_changes_count, 3);
  assert.deepEqual((await run('query', { sql: 'SELECT * FROM t ORDER BY id' })).rows, [
    { id: 1, a: 'x', b: 'keep' },
    { id: 2, a: 'y', b: 'saved' },
  ]);
  await commit("UPDATE t SET a='later' WHERE id=1");
  const conflict = await run('history', { action: 'revert', commit_id: first.commit_id }, 409);
  assert.deepEqual([conflict.code, conflict.table, conflict.pk], ['revert_conflict', 't', { id: 1 }]);
  assert.equal((await run('query', { sql: 'SELECT * FROM t' })).rows.length, 2);
});

test('revert requires the human author or circle owner and a target can be reverted once', async () => {
  const { a, call, login, api, circle, run, commit } = await setup();
  const seed = await commit('CREATE TABLE t(id int PRIMARY KEY); INSERT INTO t VALUES(1)');
  await a('/circles/family/members', 'POST', { email: 'bob@example.test', role: 'editor' }, 201);
  const bob = api(await login('bob@example.test'));
  const bobToken = async (label: string) =>
    (await bob('/tokens', 'POST', { label, scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }, 201)).token;
  const editor = await bobToken('Writer');
  const otherToken = await bobToken('Undo');
  const revert = (commit_id: string) => ({ action: 'revert', commit_id });
  await call(editor, 'history', revert(seed.commit_id), 403);
  assert.deepEqual((await run('query', { sql: 'SELECT id FROM t' })).rows, [{ id: 1 }]);

  const edit = await call(editor, 'commit', { message: 'Insert', sql: 'INSERT INTO t VALUES(2)' });
  const authorUndo = await call(otherToken, 'history', revert(edit.commit_id));
  assert.equal(authorUndo.reverts_commit_id, edit.commit_id);
  const repeat = await call(editor, 'history', revert(edit.commit_id), 409);
  assert.equal(repeat.code, 'already_reverted');
  assert.equal((await run('discover')).circles[0].head, authorUndo.head);
  const secondEdit = await call(editor, 'commit', { message: 'Another insert', sql: 'INSERT INTO t VALUES(3)' });
  await run('history', revert(secondEdit.commit_id), 403);
  const admin = await a('/tokens', 'POST',
    { label: 'Admin', scopes: ['read', 'write', 'admin'], allowed_circle_ids: [circle.id] }, 201);
  const undone = await call(admin.token, 'history', revert(secondEdit.commit_id));
  assert.equal(undone.reverts_commit_id, secondEdit.commit_id);
  assert.deepEqual((await run('query', { sql: 'SELECT id FROM t ORDER BY id' })).rows, [{ id: 1 }]);
});

test('reverting a delete reports the primary key if it has been reused', async () => {
  const { run, commit } = await setup();
  await commit("CREATE TABLE t(id int PRIMARY KEY, name text); INSERT INTO t VALUES(1,'original')");
  const removed = await commit('DELETE FROM t WHERE id=1');
  const replacement = await commit("INSERT INTO t VALUES(1,'replacement')");
  const conflict = await run('history', { action: 'revert', commit_id: removed.commit_id }, 409);
  assert.deepEqual([conflict.code, conflict.table, conflict.pk], ['revert_conflict', 't', { id: 1 }]);
  assert.equal((await run('discover')).circles[0].head, replacement.head);
  assert.deepEqual((await run('query', { sql: 'SELECT * FROM t' })).rows, [{ id: 1, name: 'replacement' }]);
});
test('bulk history retains 500 rows and counts the rest; queries truncate; incomplete undo refused', async () => {
  const { run, commit } = await setup();
  const batch = await commit(
    'CREATE TABLE t(id int primary key); INSERT INTO t VALUES ' +
      Array.from({ length: 510 }, (_, i) => '(' + i + ')').join(','),
  );
  assert.equal(batch.row_changes_count, 510);
  assert.equal(batch.truncated, true);
  const result = await run('query', { sql: 'SELECT * FROM t' });
  assert.equal(result.rows.length, 500);
  assert.ok(result.truncated);
  const diff = await run('history', { action: 'diff', commit_id: batch.commit_id });
  assert.equal(diff.truncated, true);
  assert.ok(diff.changes.length > 0 && diff.changes.length < 500);
  await run('history', { action: 'revert', commit_id: batch.commit_id }, 409);
});
test('multi-circle joins require all memberships and token grants, writes stay single-circle', async () => {
  const { a, run, commit, call, circle, calls } = await setup();
  const other = (await a('/circles', 'POST', { name: 'Japan Trip', template: 'starter' }, 201)).circle;
  const { token } = await a(
    '/tokens',
    'POST',
    { label: 'Both', allowed_circle_ids: [circle.id, other.id], scopes: ['read', 'write'] },
    201,
  );
  await commit(
    "CREATE TABLE contacts(id int primary key, name text); INSERT INTO contacts VALUES(1,'Alice')",
  );
  await call(token, 'commit', {
    circle: 'japan-trip',
    sql: "CREATE TABLE guests(id int primary key, flight text); INSERT INTO guests VALUES (1,'Tokyo')",
    message: 'Flights',
  });
  const input = {
    circles: ['family', 'japan-trip'],
    sql: 'SELECT c.name, g.flight FROM family.contacts c JOIN japan_trip.guests g ON c.id=g.id',
  };
  assert.equal((await run('query', input, 403)).code, 'token_not_scoped');
  assert.equal((await run('query', { circle: 'japan-trip', sql: 'SELECT 1' }, 403)).code, 'token_not_scoped');
  assert.equal((await run('commit', { circle: other.id, message: 'no', sql: 'DELETE FROM guests' }, 403)).code, 'token_not_scoped');
  await call(token, 'query', { sql: 'SELECT 1' }, 400);
  await call(token, 'query', { ...input, circles: ['family'] }, 400);
  await call(
    token,
    'commit',
    { circle: 'family', message: 'no', sql: 'DELETE FROM japan_trip.guests' },
    400,
  );
  const result = await call(token, 'query', input);
  assert.equal(result.sources.length, 2);
  assert.deepEqual(result.rows, [{ name: 'Alice', flight: 'Tokyo' }]);
  await call(token, 'commit', {
    circle: 'japan-trip', message: 'Duplicate table name',
    sql: 'CREATE TABLE contacts (id int PRIMARY KEY)',
  });
  const ambiguous = await call(token, 'query', {
    circles: input.circles, sql: 'SELECT * FROM contacts',
  }, 400);
  assert.match(ambiguous.error, /Table "contacts" exists in circles family and japan_trip/);
  assert.ok(calls.includes('SET LOCAL ROLE "shared_context_sql_exec"'));
});

test('constrained login uses transaction-local grants for writes and filtered views for reads', async () => {
  const { sql, run, commit, calls } = await setup();
  sql.exec('UPDATE circles SET shared_executor=true');
  await commit('CREATE TABLE t (id int PRIMARY KEY); INSERT INTO t VALUES(1)');
  const grant = calls.findIndex((s) => s.startsWith('GRANT USAGE,CREATE ON SCHEMA'));
  const revoke = calls.findIndex((s) => s.startsWith('REVOKE ALL ON SCHEMA'));
  assert.ok(grant > 0 && grant < revoke);
  assert.ok(calls.slice(grant, revoke).includes('SET LOCAL ROLE "shared_context_sql_exec"'));
  assert.ok(calls.slice(revoke).includes('COMMIT'));
  calls.length = 0;
  const data = await run('query', { sql: 'SELECT * FROM t' });
  assert.deepEqual(data.rows, [{ id: 1 }]);
  assert.ok(calls.includes('BEGIN TRANSACTION READ ONLY'));
  assert.ok(calls.some((s) => s.startsWith("SELECT set_config('app.read_ids'")));
  assert.ok(calls.some((s) => s.startsWith('SET LOCAL search_path = "r_c_')));
  assert.ok(!calls.some((s) => s.startsWith('GRANT ')));
});

test('composite PK, null and unrelated later edits survive a selective undo', async () => {
  const { run, commit } = await setup();
  await commit(
    "CREATE TABLE seat(flight int, num int, guest text, meal text, PRIMARY KEY(flight,num)); INSERT INTO seat VALUES (4,2,null,'A')",
  );
  const edit = await commit("UPDATE seat SET guest='B' WHERE flight=4 AND num=2");
  await commit("UPDATE seat SET meal='C'");
  const delta = (await run('history', { action: 'diff', commit_id: edit.commit_id })).changes[0];
  assert.deepEqual(delta.pk, { flight: 4, num: 2 });
  assert.deepEqual(delta.before_diff, { guest: null });
  await run('history', { action: 'revert', commit_id: edit.commit_id });
  assert.deepEqual((await run('query', { sql: 'SELECT * FROM seat' })).rows, [
    { flight: 4, num: 2, guest: null, meal: 'C' },
  ]);
});

test('repeatableRead read-only transactions emit REPEATABLE READ isolation', async () => {
  const { db, calls } = await setup();
  calls.length = 0;
  await db.transaction(async (s) => {
    await s.query('SELECT 1');
  }, { readOnly: true, repeatableRead: true });
  assert.ok(calls.includes('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'));
});
