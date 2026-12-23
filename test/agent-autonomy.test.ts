import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { guardCommit, guardQuery } from '../src/sql-guard.ts';
import { appFixture, json, origin, setup, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

test('the guard accepts supported refactors and protects trash and system relations', async () => {
  for (const sql of [
    'CREATE OR REPLACE VIEW live AS SELECT id FROM notes',
    'DROP VIEW IF EXISTS live', 'ALTER TABLE notes RENAME TO entries',
    'ALTER TABLE notes RENAME COLUMN title TO heading', 'ALTER TABLE notes DROP COLUMN IF EXISTS body',
    'DROP TABLE IF EXISTS notes', 'ALTER TABLE notes ALTER COLUMN body DROP NOT NULL',
  ]) {
    const [step] = guardCommit(sql);
    assert.ok(step.ddl && step.refactor, sql);
  }
  for (const sql of [
    'DROP TABLE notes, other', 'DROP TABLE notes CASCADE', 'DROP VIEW live CASCADE',
    'DROP VIEW "_commits"', 'DROP TABLE _commits', 'ALTER TABLE _files RENAME TO files_old',
    'ALTER TABLE files RENAME TO files_old', 'ALTER TABLE notes RENAME TO _commits',
    'ALTER TABLE notes DROP COLUMN "__sc_trash_hidden"', 'DROP TABLE "__SC_TRASH_hidden"',
    'CREATE TABLE "__sc_trash_new" (id integer PRIMARY KEY)',
    'ALTER TABLE notes DROP COLUMN body, ADD COLUMN reflected text',
  ]) assert.throws(() => guardCommit(sql), sql);
  for (const sql of [
    'SELECT * FROM "__sc_trash_hidden"', 'SELECT "__SC_TRASH_hidden" FROM notes',
    'SELECT n."__sc_trash_hidden" FROM notes n',
  ]) assert.throws(() => guardQuery(sql), /Restricted SQL identifier/);
});

async function exerciseProposals(f: Awaited<ReturnType<typeof setupAgent>>) {
  const { workspaces: [home] } = await f.a('/workspaces');
  const bob = f.api(await f.login('bob@example.test'));
  await f.a('/workspaces/' + home.slug + '/members', 'POST', { email: 'bob@example.test', role: 'member' }, 201);
  await f.a('/circles/family/members', 'POST', { email: 'bob@example.test', role: 'reader' }, 201);
  const { workspace: other } = await f.a('/workspaces', 'POST', { name: 'Other workspace' }, 201);
  const { circle: otherCircle } = await f.a('/workspaces/' + other.slug + '/circles', 'POST', { name: 'Other notes' }, 201);
  const readonly = await f.a('/tokens', 'POST', { label: 'Read only', scopes: ['read'], workspace_id: home.id }, 201);
  const propose = (args: Record<string, unknown>, status = 200) => f.run('proposals', args, status);
  await propose({ action: 'propose_circle', workspace: other.slug, name: 'Blocked', description: 'Out of bounds' }, 403);
  assert.equal((await propose({ action: 'propose_description', circle: otherCircle.id, description: 'Blocked' }, 403)).code, 'token_not_scoped');
  await f.call(readonly.token, 'proposals', { action: 'propose_circle', name: 'Blocked', description: '' }, 403);
  await propose({ action: 'propose_circle', name: 'Unsafe', description: '', seed_sql: 'DROP TABLE notes CASCADE' }, 400);
  const { proposal: seeded } = await propose({
    action: 'propose_circle', name: 'Café Notes', description: '<b>Research</b>',
    seed_sql: "CREATE TABLE notes (id int PRIMARY KEY, title text); INSERT INTO notes VALUES (1, 'Seeded')",
  });
  assert.equal(seeded.slug, 'cafe-notes');
  const { proposal: plain } = await propose({ action: 'propose_circle', name: 'Plain', description: '' });
  const { proposal: edit } = await propose({ action: 'propose_description', circle: f.circle.id, description: 'New purpose' });
  const { proposal: declined } = await propose({ action: 'propose_circle', name: 'Decline me', description: 'No' });
  assert.equal((await propose({ action: 'list' })).proposals.length, 4);
  await propose({ action: 'list', workspace: other.slug }, 403);
  const list = '/workspaces/' + home.slug + '/proposals';
  const decision = (id: string, action: string) => '/proposals/' + id + '/' + action;
  await bob(list, 'GET', undefined, 403);
  await bob(decision(seeded.id, 'approve'), 'POST', {}, 403);
  await bob(decision(declined.id, 'decline'), 'POST', {}, 403);
  const { proposals } = await f.a(list);
  assert.equal(proposals.find((p: { id: string }) => p.id === seeded.id).proposed_by_label, 'Agent');
  assert.equal(proposals.find((p: { id: string }) => p.id === seeded.id).has_seed_sql, true);
  assert.equal(proposals.find((p: { id: string }) => p.id === seeded.id).description, '<b>Research</b>');
  const bearer = { authorization: 'Bearer ' + f.token.token, 'content-type': 'application/json' };
  for (const action of ['approve', 'decline'])
    await json(await f.request('/api' + decision(seeded.id, action), { method: 'POST', headers: bearer, body: '{}' }), 403);
  const accepted = await f.a(decision(seeded.id, 'approve'), 'POST', {});
  assert.equal(accepted.proposal.status, 'approved');
  assert.equal(accepted.proposal.decided_by_user_id, f.user.id);
  await f.a(decision(seeded.id, 'approve'), 'POST', {}, 409);
  const { circle: approved } = await f.a('/circles/' + accepted.proposal.created_circle_id);
  assert.equal(approved.allow_agent_ddl, false);
  assert.equal(approved.description, '<b>Research</b>');
  const workspaceToken = await f.a('/tokens', 'POST', { label: 'Workspace', scopes: ['read', 'write'], workspace_id: home.id }, 201);
  const found = await f.call(workspaceToken.token, 'query', { circle: approved.id, sql: 'SELECT * FROM notes' });
  assert.deepEqual(found.rows, [{ id: 1, title: 'Seeded' }]);
  await f.call(workspaceToken.token, 'commit', { circle: approved.id, message: 'DDL blocked', sql: 'DROP TABLE notes' }, 403);
  const { proposal: acceptedPlain } = await f.a(decision(plain.id, 'approve'), 'POST', {});
  assert.equal((await f.a('/circles/' + acceptedPlain.created_circle_id)).circle.allow_agent_ddl, false);

  await f.a('/workspaces/' + home.slug + '/members/bob@example.test', 'PATCH', { role: 'admin' });
  await bob(decision(edit.id, 'approve'), 'POST', {});
  assert.equal((await f.a('/circles/family')).circle.description, 'New purpose');
  assert.equal((await bob(decision(declined.id, 'decline'), 'POST', {})).proposal.status, 'declined');
  assert.deepEqual((await f.a(list)).proposals, []);
  assert.equal((await propose({ action: 'list', status: 'declined' })).proposals[0].id, declined.id);
}

async function exerciseRefactors(f: Awaited<ReturnType<typeof setupAgent>>, postgres: boolean) {
  const undo = (commit: { commit_id: string }, status = 200) => f.run('history', { action: 'revert', commit_id: commit.commit_id }, status);
  const trash = () => f.run('history', { action: 'trash' });
  const rows = async (sql: string) => (await f.run('query', { sql })).rows;
  const discover = async () => (await f.run('discover', { circle: 'family' })).circles[0].tables;
  await f.commit("CREATE TABLE notes (id int PRIMARY KEY, hidden text NOT NULL, title text NOT NULL); INSERT INTO notes VALUES (1,'Keep me','Original')");
  await f.a('/circles/family', 'PATCH', { allow_agent_ddl: false });
  for (const sql of [
    'DROP TABLE notes', 'DROP VIEW IF EXISTS unread', 'ALTER TABLE notes DROP COLUMN hidden',
    'ALTER TABLE notes RENAME TO records', 'ALTER TABLE notes RENAME COLUMN title TO name',
    'ALTER TABLE notes ALTER COLUMN title DROP NOT NULL',
    'CREATE OR REPLACE VIEW unread AS SELECT id FROM notes',
  ]) await f.commit(sql, 'Locked schema', 403);
  await f.a('/circles/family', 'PATCH', { allow_agent_ddl: true });
  await f.commit('DROP VIEW _commits', 'Protected', 400);
  await f.commit('ALTER TABLE _commits RENAME TO x', 'Protected', 400);
  assert.equal((await f.commit('DROP TABLE IF EXISTS absent')).skipped, true);
  const preview = await f.run('commit', { sql: 'DROP TABLE notes', message: 'Preview', dry_run: true });
  assert.equal(preview.would_commit, true);
  assert.deepEqual((await trash()).trash, []);

  const dropTable = await f.commit('DROP TABLE notes');
  const listed = (await trash()).trash[0];
  assert.equal(listed.kind, 'table');
  assert.equal(listed.original_table, 'notes');
  assert.equal(listed.commit_id, dropTable.commit_id);
  assert.equal(+new Date(listed.expires_at) - +new Date(listed.dropped_at), 30 * 86400_000);
  assert.equal((await discover()).some((t: { name: string }) => t.name.includes('notes') || t.name.includes('__sc_trash_')), false);
  await f.run('query', { sql: 'SELECT * FROM notes' }, 400);
  const [physical] = await f.db.transaction(db => db.query<{ trash_name: string }>('SELECT trash_name FROM circle_trash WHERE id=$1', [listed.id]));
  await f.run('query', { sql: `SELECT * FROM "${physical.trash_name}"` }, 400);
  await undo(dropTable);
  assert.deepEqual(await rows('SELECT * FROM notes'), [{ id: 1, hidden: 'Keep me', title: 'Original' }]);
  assert.deepEqual((await trash()).trash, []);

  const dropColumn = await f.commit('ALTER TABLE notes DROP COLUMN IF EXISTS hidden');
  const hidden = (await trash()).trash[0];
  assert.equal(hidden.original_column, 'hidden');
  assert.equal(hidden.commit_id, dropColumn.commit_id);
  const tables = await discover();
  assert.deepEqual(tables.find((t: { name: string }) => t.name === 'notes').columns.map((c: { name: string }) => c.name), ['id', 'title']);
  assert.deepEqual(await rows('SELECT * FROM notes'), [{ id: 1, title: 'Original' }]);
  if (postgres) {
    assert.deepEqual(await rows('SELECT to_jsonb(n) AS row FROM notes AS n'), [{ row: { id: 1, title: 'Original' } }]);
    const mirrored = await f.run('query', { circles: ['family'], sql: 'SELECT n.* FROM family.notes n' });
    assert.deepEqual(mirrored.rows, [{ id: 1, title: 'Original' }]);
  }
  const inserted = await f.commit("INSERT INTO notes VALUES (2,'New') RETURNING *");
  assert.deepEqual(inserted.returning[0].rows, [{ id: 2, title: 'New' }]);
  await undo(dropColumn, 409);
  await undo(inserted);
  const deleted = await f.commit('DELETE FROM notes WHERE id=1 RETURNING *');
  assert.deepEqual(deleted.returning[0].rows, [{ id: 1, title: 'Original' }]);
  const diff = await f.run('history', { action: 'diff', commit_id: deleted.commit_id });
  assert.doesNotMatch(JSON.stringify(diff), /__sc_trash_|Keep me/);
  await undo(deleted);
  await undo(dropColumn);
  assert.deepEqual(await rows('SELECT * FROM notes'), [{ id: 1, hidden: 'Keep me', title: 'Original' }]);
  await f.commit("INSERT INTO notes (id,title) VALUES (2,'Missing hidden')", 'Restored NOT NULL', 409);

  const mixed = await f.commit("UPDATE notes SET title='Before rename'; ALTER TABLE notes RENAME COLUMN title TO heading; ALTER TABLE notes RENAME TO entries; UPDATE entries SET heading='After rename'");
  assert.deepEqual(await rows('SELECT heading FROM entries'), [{ heading: 'After rename' }]);
  await undo(mixed);
  assert.deepEqual(await rows('SELECT title FROM notes'), [{ title: 'Original' }]);
  const nullable = await f.commit('ALTER TABLE notes ALTER COLUMN title DROP NOT NULL');
  await undo(nullable);
  await f.commit('UPDATE notes SET title=NULL', 'Restored constraint', 409);
  const createView = await f.commit('CREATE OR REPLACE VIEW active AS SELECT id,title FROM notes');
  assert.deepEqual(await rows('SELECT title FROM active'), [{ title: 'Original' }]);
  const replaceView = await f.commit("CREATE OR REPLACE VIEW active AS SELECT id, 'Replacement' AS title FROM notes");
  assert.deepEqual(await rows('SELECT title FROM active'), [{ title: 'Replacement' }]);
  await undo(replaceView);
  assert.deepEqual(await rows('SELECT title FROM active'), [{ title: 'Original' }]);
  const dropView = await f.commit('DROP VIEW IF EXISTS active');
  await f.run('query', { sql: 'SELECT * FROM active' }, 400);
  await undo(dropView);
  assert.deepEqual(await rows('SELECT title FROM active'), [{ title: 'Original' }]);
  await undo(createView);
  await f.run('query', { sql: 'SELECT * FROM active' }, 400);

  await f.commit('CREATE TABLE retire (id int PRIMARY KEY, detail text)');
  const expiredColumn = await f.commit('ALTER TABLE retire DROP COLUMN detail');
  await f.commit('CREATE TABLE discarded (id int PRIMARY KEY)');
  const expiredTable = await f.commit('DROP TABLE discarded');
  const pending = (await trash()).trash;
  await f.db.transaction(db => db.query('UPDATE circle_trash SET expires_at=$1 WHERE commit_id=$2 OR commit_id=$3',
    ['2000-01-01T00:00:00Z', expiredColumn.commit_id, expiredTable.commit_id]));
  await undo(expiredTable, 409);
  assert.deepEqual((await f.run('history', { action: 'purge_trash' })).purged.sort(),
    pending.map((i: { id: string }) => i.id).sort());
  assert.deepEqual((await trash()).trash, []);
  if (postgres) {
    const catalog = await f.db.transaction(db => db.query(
      "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE left(c.relname,11)='__sc_trash_' OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND NOT a.attisdropped AND left(a.attname,11)='__sc_trash_')",
    ));
    assert.deepEqual(catalog, []);
  }
}

test('SQLite proposals enforce workspace scope and let people approve and decline', async () => {
  await exerciseProposals(await setup());
});

test('SQLite audits and reverts schema refactors and purges expired trash', async () => {
  await exerciseRefactors(await setup(), false);
});

test('real PostgreSQL migrations, proposals, refactors, data recovery and retention', { timeout: 60_000 }, async () => {
  const { database, pg } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    await exerciseRefactors(f, true);
    await exerciseProposals(f);
  } finally {
    await pg.close();
  }
});

test('REST bearer commit and query share MCP access checks and authenticate before bypassing Origin', async () => {
  const f = await setup();
  const auth = { authorization: 'Bearer ' + f.token.token };
  const agent = (path: string, data?: unknown, headers: Record<string, string> = {}) => f.request('/api' + path, {
    method: data === undefined ? 'GET' : 'POST',
    body: JSON.stringify(data),
    headers: { ...auth, 'content-type': 'application/json', ...headers },
  });
  const profile = await json(await agent('/me', undefined, { origin: 'https://different.test' }));
  assert.equal(profile.user.id, f.user.id);
  assert.equal(profile.token.id, f.token.id);
  assert.doesNotMatch(JSON.stringify(profile), /token_prefix|token_hash|sc_/);
  const query = '/circles/family/query';
  const commit = '/circles/family/commit';
  const sql = { sql: 'SELECT 1 AS id' };
  f.calls.length = 0;
  assert.deepEqual((await json(await agent(query, sql, { origin: 'https://different.test' }))).rows, [{ id: 1 }]);
  assert.equal(f.calls.filter(s => s.includes('WHERE token_hash=$1')).length, 1);
  const write = { sql: 'CREATE TABLE notes (id int PRIMARY KEY); INSERT INTO notes VALUES (1)', message: 'Write over REST' };
  assert.equal((await json(await agent(commit, write))).row_changes_count, 1);
  assert.equal((await json(await agent(commit, { sql: 'INSERT INTO notes VALUES (2)', message: 'Preview', dry_run: true },
    { origin: 'https://different.test' }))).would_commit, true);
  assert.deepEqual((await json(await agent(query, { sql: 'SELECT * FROM notes' }))).rows, [{ id: 1 }]);
  const rejectedHeaders: Record<string, string>[] = [
    { authorization: 'Bearer sc_' + 'a'.repeat(43) },
    { cookie: f.cookie },
  ];
  for (const path of ['/me', query, commit]) {
    const input = path === '/me' ? undefined : path === query ? sql : write;
    for (const headers of rejectedHeaders) {
      assert.deepEqual(await json(await agent(path, input, { origin: 'https://different.test', ...headers }), 403),
        { error: 'Invalid origin' });
    }
  }
  const read = await f.a('/tokens', 'POST', { label: 'Read-only', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  await json(await agent(commit, write, { authorization: 'Bearer ' + read.token, origin }), 403);
  assert.deepEqual((await json(await agent(query, sql, { authorization: 'Bearer ' + read.token }))).rows, [{ id: 1 }]);
  const { circle: outOfScope } = await f.a('/circles', 'POST', { name: 'Out of scope' }, 201);
  for (const [action, body] of [['query', sql], ['commit', write]] as const) {
    const denied = await json(await agent('/circles/' + outOfScope.id + '/' + action, body), 403);
    assert.equal(denied.code, 'token_not_scoped');
  }
});

test('agent docs and initialize advertise trust markers, proposals, reversible DDL and scope errors', async () => {
  const f = await setup();
  const { result } = await json(await f.rpc(f.token.token, 'initialize', { protocolVersion: '2025-06-18' }));
  const docs = [result.instructions];
  for (const endpoint of ['/llms.txt', '/agents.md']) docs.push(await (await f.request(endpoint)).text());
  for (const doc of docs) {
    for (const feature of ['verified_at', 'TIMESTAMPTZ', 'source', 'TEXT', 'proposals', 'rename tables and columns', 'replace views', 'trash', '30 days', 'token_not_scoped']) {
      assert.ok(doc.includes(feature), feature);
    }
    assert.doesNotMatch(doc, /add[- ]only|additive only|no DROP/i);
  }
});
