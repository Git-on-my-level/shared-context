import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { guardCommit } from '../src/sql-guard.ts';
import { templates } from '../src/templates.ts';
import { appFixture, json, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

const protect = (args: string) =>
  `CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON items FOR EACH ROW EXECUTE FUNCTION sc_tpl_protect(${args})`;

test('guard admits only complete single constraint clauses and fixed protection triggers', async () => {
  const add = 'ALTER TABLE items ADD CONSTRAINT valid ';
  const fk = 'FOREIGN KEY (key_a,key_b) REFERENCES parents (a,b)';
  for (const clause of [
    'CHECK (cardinality(token_ids) > 0) NOT VALID', "CHECK (length(trim(label)) > 0 AND label <> ');')",
    'UNIQUE (key_a,key_b)', fk, fk + ' NOT VALID',
  ]) assert.equal(guardCommit(add + clause)[0].refactor?.kind, 'add_constraint');
  for (const clause of [
    'CHECK ()', 'CHECK (true) NO INHERIT', 'CHECK (true) , ADD COLUMN other int',
    'CHECK ((true)', 'CHECK (true, false)', 'CHECK ((SELECT true))', 'CHECK (EXISTS (SELECT 1))',
    'CHECK (other.items.id > 0)', 'CHECK (public.foo(id))', 'CHECK (pg_sleep(1))',
    "CHECK (set_config('app.allow_protected','yes',true) = 'yes')", "CHECK (current_setting('app.commit_destructive') = 'yes')",
    'CHECK ("evil"(id))', 'CHECK (arbitrary(id))', 'CHECK ($1)', 'CHECK (true); SET ROLE root',
    'CHECK (true) /* open', 'CHECK (true) NOT VALID, DROP COLUMN id', 'PRIMARY KEY (id)',
    'UNIQUE (lower(label))', 'UNIQUE (id) NOT VALID', 'UNIQUE (a,)', 'UNIQUE (id) USING INDEX foo',
    fk + ' ON DELETE CASCADE', fk + ' ON UPDATE NO ACTION', fk + ' ON /*x*/ DELETE SET NULL',
    fk + ' DEFERRABLE', fk.replace('parents', 'other.parents'), fk.replace('parents', '"public"."parents"'),
    fk.replace('parents', 'c_111111111111.parents'), fk.replace('(a,b)', '(a,b) NOT VALID, ADD COLUMN n int'),
  ]) assert.throws(() => guardCommit(add + clause), { status: 400 }, clause);
  for (const sql of [
    'ALTER TABLE items DROP CONSTRAINT valid CASCADE', 'ALTER TABLE items VALIDATE CONSTRAINT x, ADD COLUMN a int',
    'ALTER TABLE items ALTER COLUMN label SET NOT NULL, ADD COLUMN a int',
    protect('id'), protect("'a','b',"), protect("'a.b'"), protect("'missing name'"), protect("'__sc_trash_x'"),
    protect(Array(21).fill("'x'").join(',')), protect('').replace('UPDATE OR DELETE', 'UPDATE'),
  ]) assert.throws(() => guardCommit(sql), { status: 400 }, sql);
  for (const count of [0, 1, 20]) assert.ok(guardCommit(protect(Array(count).fill("'id'").join(',')))[0].ddl);
});

test('constraint changes move the head, diff, validate and revert in row order', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const undo = (commit_id: string) => f.run('history', { action: 'revert', commit_id });
    const validated = async (name: string) => (await pg.query<{ convalidated: boolean }>(
      'SELECT convalidated FROM pg_constraint WHERE conname=$1', [name])).rows[0]?.convalidated;
    await f.commit(`CREATE TABLE agents (id int PRIMARY KEY);
      CREATE TABLE items (id int PRIMARY KEY, agent_id int, label text);
      INSERT INTO items VALUES (1,1,'')`);
    const harden = 'ALTER TABLE items ALTER COLUMN label SET NOT NULL';
    await f.a('/circles/family', 'PATCH', { allow_agent_ddl: false });
    await f.commit(harden, 'Locked', 403);
    await f.a('/circles/family', 'PATCH', { allow_agent_ddl: true });
    const required = await f.commit(harden);
    assert.equal((await f.commit(harden)).skipped, true);
    await f.commit('UPDATE items SET label=NULL', 'Null', 409);
    await undo(required.commit_id);
    await f.commit('UPDATE items SET label=NULL');
    await f.commit("UPDATE items SET label=''");
    const check = await f.commit('ALTER TABLE items ADD CONSTRAINT nonempty CHECK (length(label)>0) NOT VALID');
    const diff = await f.run('history', { action: 'diff', commit_id: check.commit_id });
    assert.deepEqual(diff.commit.schema_changes, [{ table: 'items', action: 'add_constraint', name: 'nonempty', at: 0 }]);
    const fk = await f.commit('ALTER TABLE items ADD CONSTRAINT known_agent FOREIGN KEY (agent_id) REFERENCES agents(id) NOT VALID');
    assert.equal(fk.head, check.head + 1);
    await f.commit('ALTER TABLE items VALIDATE CONSTRAINT nonempty', 'Legacy blank', 409);
    await f.commit('ALTER TABLE items VALIDATE CONSTRAINT known_agent', 'Legacy orphan', 409);
    await f.commit("UPDATE items SET label='ok'; INSERT INTO agents VALUES (1)");
    const fixed = await f.commit(`UPDATE items SET label='fixed';
      ALTER TABLE items VALIDATE CONSTRAINT nonempty; ALTER TABLE items VALIDATE CONSTRAINT known_agent`);
    assert.equal(await validated('nonempty'), true);
    assert.equal(await validated('known_agent'), true);
    assert.equal((await f.commit('ALTER TABLE items VALIDATE CONSTRAINT known_agent')).skipped, true);
    const unique = await f.commit('ALTER TABLE items ADD CONSTRAINT only_label UNIQUE (label)');
    await f.commit("INSERT INTO items VALUES (2,1,'fixed')", 'Duplicate', 409);
    await undo(unique.commit_id);
    const drop = await f.commit('ALTER TABLE items DROP CONSTRAINT known_agent');
    assert.equal(await validated('known_agent'), undefined);
    assert.equal((await f.commit('ALTER TABLE items DROP CONSTRAINT IF EXISTS known_agent')).skipped, true);
    await undo(drop.commit_id);
    assert.equal(await validated('known_agent'), true);
    await f.commit('ALTER TABLE items DROP CONSTRAINT IF EXISTS items_pkey', 'Required key', 400);
    // Reverting validation restores NOT VALID, which still checks new writes.
    const reversed = await undo(fixed.commit_id);
    assert.equal(await validated('nonempty'), false);
    assert.equal(await validated('known_agent'), false);
    await f.commit("INSERT INTO items VALUES (2,2,'ok')", 'Orphan', 409);
    await undo(reversed.commit_id);
    assert.equal(await validated('nonempty'), true);
    await f.run('history', { action: 'revert', commit_id: check.commit_id }, 409);
    const added = await f.commit('ALTER TABLE items ADD CONSTRAINT positive CHECK (id > 0) NOT VALID');
    const removed = await f.commit('ALTER TABLE items DROP CONSTRAINT positive');
    await undo(removed.commit_id);
    assert.equal(await validated('positive'), false);
    await undo(added.commit_id);
    assert.equal(await validated('positive'), undefined);
    await f.commit('ALTER TABLE items ADD CONSTRAINT valid_number CHECK (id + )', 'Invalid expression', 400);
  } finally {
    await pg.close();
  }
});

test('protection guards upserts, schema dependencies and direct audited inverses', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const issue = (a: typeof f.a, scopes: string[]) => a('/tokens', 'POST',
      { label: 'Writer', scopes, allowed_circle_ids: [f.circle.id] }, 201);
    const admin = await issue(f.a, ['read', 'write', 'admin']);
    const bob = f.api(await f.login('bob@example.test'));
    await f.a('/circles/family/members', 'POST', { email: 'bob@example.test', role: 'editor' }, 201);
    const editor = await issue(bob, ['read', 'write']);
    const write = (sql: string, allow_protected = false, status = 200, token = admin.token) =>
      f.call(token, 'commit', { sql, allow_protected, message: 'Edit' }, status);
    const undo = (commit_id: string) => f.run('history', { action: 'revert', commit_id });
    await f.commit('CREATE TABLE items (id int PRIMARY KEY, label text, note text)');
    await f.commit(protect("'missing'"), 'Missing column', 400);
    const guarded = await f.commit(protect("'id','label'"));
    const insert = await f.commit("INSERT INTO items VALUES (1,NULL,'a')");
    const upsert = (label: string) => `INSERT INTO items VALUES (1,${label},'b')
      ON CONFLICT (id) DO UPDATE SET id=excluded.id,label=excluded.label,note=excluded.note`;
    const note = await f.commit(upsert('NULL'));
    assert.equal(note.row_changes_count, 1);
    const denied = await write(upsert("'changed'"), false, 409);
    assert.equal(denied.sqlstate, '23514');
    assert.match(denied.error, /label.*allow_protected: true/);
    await write('DELETE FROM items', true, 409, editor.token);
    await write('DELETE FROM items', true, 409, f.token.token);
    for (const sql of ['DROP TABLE items', 'ALTER TABLE items RENAME COLUMN label TO title', 'ALTER TABLE items DROP COLUMN label'])
      await f.commit(sql, 'Dependency', 409);
    await f.commit('DROP TRIGGER guard ON items', 'Admin required', 403);
    await f.run('history', { action: 'revert', commit_id: guarded.commit_id }, 403);
    const edited = await write(upsert("'changed'"), true);
    await write('DELETE FROM items', false, 409);
    const deleted = await json(await f.request('/api/circles/family/commit', {
      method: 'POST', headers: { authorization: 'Bearer ' + admin.token, 'content-type': 'application/json' },
      body: JSON.stringify({ sql: 'DELETE FROM items', message: 'Deliberate deletion', allow_protected: true }),
    }));
    const protectedUndo = async (commit_id: string) => {
      const args = { action: 'revert', commit_id };
      const denied = await f.run('history', args, 403);
      assert.match(denied.error, /admin token scope/);
      await f.call(admin.token, 'history', args);
    };
    await protectedUndo(deleted.commit_id);
    await protectedUndo(edited.commit_id);
    await undo(note.commit_id); // Only the unprotected column changed.
    await protectedUndo(insert.commit_id);
    assert.deepEqual((await f.run('query', { sql: 'SELECT * FROM items' })).rows, []);
    const dropped = await write('DROP TRIGGER guard ON items');
    await undo(dropped.commit_id);
    await f.commit("INSERT INTO items VALUES (1,'a','b')");
    await f.commit('DELETE FROM items', 'Restored guard', 409);
    const { circle } = await f.a('/circles', 'POST', { name: 'Rules', template: 'ledger' }, 201);
    const ledger = await f.a('/tokens', 'POST', { label: 'Ledger', scopes: ['read','write'], allowed_circle_ids: [circle.id] }, 201);
    const entry = await write("INSERT INTO entries (slug,kind,title,body) VALUES ('one','rule','Title','Body')", false, 200, ledger.token);
    for (const sql of ['UPDATE entries SET body=body', 'DELETE FROM entries'])
      assert.match((await write(sql, false, 409, ledger.token)).error, /append-only/);
    const active = async () => (await f.call(ledger.token, 'query', { sql: 'SELECT slug FROM v_active_entries' })).rows;
    const event = (id: number, status: string) => write(
      `INSERT INTO entry_events (event_id,entry_slug,status) VALUES ('${id}','one','${status}')`, false, 200, ledger.token);
    await event(1, 'verified');
    assert.deepEqual(await active(), [{ slug: 'one' }]);
    await event(2, 'revoked');
    await event(3, 'verified');
    assert.deepEqual(await active(), []);
    await f.call(ledger.token, 'history', { action: 'revert', commit_id: entry.commit_id }, 403);
  } finally {
    await pg.close();
  }
});

test('warn and enforce use actual audit operations, including upserts and mutations beyond capture', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    await f.commit('CREATE TABLE items (id int PRIMARY KEY, n int)');
    const load = 'INSERT INTO items SELECT i,0 FROM generate_series(1,501) i';
    const bulk = await f.commit(load);
    assert.equal(bulk.warning, undefined);
    assert.equal(bulk.revertable, false);
    const upsert = load + ' ON CONFLICT (id) DO UPDATE SET n=items.n+1';
    const defaultRejected = await f.run('commit', { sql: upsert, dry_run: true, message: 'Default enforce' }, 409);
    assert.equal(defaultRejected.code, 'irreversible_commit');
    assert.equal(defaultRejected.row_changes_count, 501);
    assert.equal(defaultRejected.capture_limit, 500);
    f.env.IRREVERSIBLE_COMMIT_GUARD = 'warn';
    const preview = await f.run('commit', { sql: upsert, dry_run: true, message: 'Preview' });
    assert.match(preview.warning, /501.*500-row.*allow_irreversible: true/);
    assert.equal(preview.head, bulk.head);
    const warned = await f.commit(upsert);
    assert.match(warned.warning, /cannot be reverted.*allow_irreversible/);
    f.env.IRREVERSIBLE_COMMIT_GUARD = 'enforce';
    for (const dry_run of [true, false]) {
      const rejected = await f.run('commit', { sql: 'DELETE FROM items', dry_run, message: 'Too large' }, 409);
      assert.equal(rejected.code, 'irreversible_commit');
      assert.equal(rejected.row_changes_count, 501);
      assert.equal(rejected.capture_limit, 500);
    }
    const rest = (allow_irreversible: boolean, status: number) => f.request('/api/circles/family/commit', {
      method: 'POST', headers: { authorization: 'Bearer ' + f.token.token, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Bulk', sql: upsert, allow_irreversible }),
    }).then(r => json(r, status));
    assert.equal((await rest(false, 409)).code, 'irreversible_commit');
    assert.equal((await f.run('discover')).circles[0].head, warned.head);
    assert.deepEqual((await f.run('query', { sql: 'SELECT count(*) AS n FROM items WHERE n=1' })).rows, [{ n: 501 }]);
    const late = 'INSERT INTO items SELECT i,0 FROM generate_series(502,1001) i; DELETE FROM items WHERE id=1';
    assert.equal((await f.commit(late, 'Last mutation', 409)).code, 'irreversible_commit');
    assert.equal((await f.run('commit', { sql: late, message: 'Preview', dry_run: true, allow_irreversible: true })).warning, undefined);
    assert.equal((await rest(true, 200)).warning, undefined);
    assert.equal((await f.run('commit', { sql: 'DELETE FROM items', message: 'Clear', allow_irreversible: true })).revertable, false);
    assert.equal((await f.commit(load)).warning, undefined);
    const exact = await f.commit('DELETE FROM items WHERE id <= 500');
    assert.equal(exact.truncated, false);
    assert.equal(exact.warning, undefined);
  } finally {
    await pg.close();
  }
});

test('only direct inverses bypass protection, and audit overflow during replay stays exempt', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    f.env.IRREVERSIBLE_COMMIT_GUARD = 'enforce';
    await f.commit(`CREATE TABLE items(id int PRIMARY KEY); ${protect('')}; INSERT INTO items VALUES (2)`);
    const inserted = await f.commit('INSERT INTO items VALUES (1)');
    const admin = await f.a('/tokens', 'POST',
      { label: 'Admin', scopes: ['read', 'write', 'admin'], allowed_circle_ids: [f.circle.id] }, 201);
    const revert = { action: 'revert', commit_id: inserted.commit_id };
    const [{ schema_name }] = (await pg.query<{ schema_name: string }>(
      'SELECT schema_name FROM circles WHERE id=$1', [f.circle.id])).rows;
    // Simulate a database-side effect on the same table, outside the agent SQL dialect.
    await pg.exec(`
      CREATE FUNCTION public.on_inverse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN DELETE FROM ${schema_name}.items WHERE id=2; RETURN NULL; END $$;
      CREATE TRIGGER nested AFTER DELETE ON ${schema_name}.items FOR EACH ROW EXECUTE FUNCTION public.on_inverse()`);
    const blocked = await f.call(admin.token, 'history', revert, 409);
    assert.equal(blocked.sqlstate, '23514');
    await pg.exec(`
      CREATE OR REPLACE FUNCTION public.on_inverse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO ${schema_name}.items SELECT generate_series(3,502); RETURN NULL; END $$`);
    const undone = await f.call(admin.token, 'history', revert);
    assert.equal(undone.row_changes_count, 501);
    assert.equal(undone.revertable, false);
    assert.equal(undone.warning, undefined);
  } finally {
    await pg.close();
  }
});

test('revert drops new NOT VALID constraints before restoring legacy rows, refreshes append-only children, and ignores no-op upserts', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    f.env.IRREVERSIBLE_COMMIT_GUARD = 'enforce';
    // 1. NOT VALID CHECK + repair in the same commit reverts cleanly.
    await f.commit("CREATE TABLE labels(id int PRIMARY KEY, label text NOT NULL); INSERT INTO labels VALUES (1, '')");
    const tighten = await f.commit(
      "ALTER TABLE labels ADD CONSTRAINT non_empty CHECK (length(label) > 0) NOT VALID; UPDATE labels SET label = 'ok' WHERE id = 1",
    );
    await f.run('history', { action: 'revert', commit_id: tighten.commit_id });
    assert.deepEqual((await f.run('query', { sql: 'SELECT id, label FROM labels' })).rows, [{ id: 1, label: '' }]);

    // 2. Append-only sc_tpl_protect() on message-board messages still allows reverting an insert with sibling refresh.
    await f.commit(templates['message-board'].statements.slice(1).join(';\n'));
    const admin = await f.a('/tokens', 'POST',
      { label: 'Admin', scopes: ['read', 'write', 'admin'], allowed_circle_ids: [f.circle.id] }, 201);
    await f.commit(`INSERT INTO threads(thread_id,topic,from_agent,subject,ref_keys,last_message_by) VALUES ('t1','ops','a','Hi','[]','a');
      INSERT INTO messages(message_id,thread_id,author_agent,kind,body,created_at) VALUES ('m1','t1','a','question','first','2026-01-01T00:00:00Z')`);
    const second = await f.commit(`INSERT INTO messages(message_id,thread_id,author_agent,kind,body,created_at) VALUES ('m2','t1','b','answer','second','2026-01-01T00:01:00Z')`);
    assert.deepEqual((await f.run('query', { sql: "SELECT last_message_by FROM threads WHERE thread_id='t1'" })).rows, [{ last_message_by: 'b' }]);
    await f.call(admin.token, 'history', { action: 'revert', commit_id: second.commit_id });
    assert.deepEqual((await f.run('query', { sql: "SELECT last_message_by FROM threads WHERE thread_id='t1'" })).rows, [{ last_message_by: 'a' }]);

    // 3. No-op ON CONFLICT DO UPDATE rows during a >500-row insert do not trigger the irreversible destructive guard.
    await f.commit('CREATE TABLE bulk(id int PRIMARY KEY, v int NOT NULL); INSERT INTO bulk VALUES (1, 10)');
    const upsertNoop = await f.commit(
      'INSERT INTO bulk SELECT i, CASE WHEN i=1 THEN 10 ELSE i END FROM generate_series(1,502) i ON CONFLICT(id) DO UPDATE SET v=EXCLUDED.v',
    );
    assert.equal(upsertNoop.truncated, true);
    assert.equal(upsertNoop.warning, undefined);
  } finally {
    await pg.close();
  }
});
