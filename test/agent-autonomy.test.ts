import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { openFreshPglite, openPglite } from '../dev/pglite.ts';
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
    'ALTER TABLE files DROP COLUMN id', 'ALTER TABLE files RENAME COLUMN id TO file_id',
    'ALTER TABLE files ALTER COLUMN id DROP NOT NULL', 'DROP VIEW files',
    'CREATE OR REPLACE VIEW files AS SELECT 1 AS id', 'ALTER TABLE notes RENAME TO files',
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
  const { circle: hiddenCircle } = await f.a('/workspaces/' + home.slug + '/circles', 'POST', { name: 'Hidden notes' }, 201);
  const { proposal: hiddenEdit } = await f.a('/proposals', 'POST', {
    action: 'propose_description', circle: hiddenCircle.id, description: 'Private description',
  });
  const bobToken = await bob('/tokens', 'POST', { label: 'Bob', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id] }, 201);
  const { proposal: own } = await f.call(bobToken.token, 'proposals', {
    action: 'propose_circle', name: 'Bob proposal', description: '',
  });
  const { proposal: plain } = await propose({ action: 'propose_circle', name: 'Plain', description: '' });
  const { proposal: edit } = await propose({ action: 'propose_description', circle: f.circle.id, description: 'New purpose' });
  const { proposal: declined } = await propose({ action: 'propose_circle', name: 'Decline me', description: 'No' });
  const tokenList = await propose({ action: 'list' });
  assert.deepEqual(new Set(tokenList.proposals.map((p: { id: string }) => p.id)), new Set([seeded.id, plain.id, edit.id, declined.id]));
  assert.equal(tokenList.proposals.find((p: { id: string }) => p.id === seeded.id).seed_sql, null);
  for (const list of [
    await f.call(bobToken.token, 'proposals', { action: 'list' }),
    await bob('/proposals', 'POST', { action: 'list' }),
  ]) assert.deepEqual(new Set(list.proposals.map((p: { id: string }) => p.id)), new Set([own.id, edit.id]));
  assert.deepEqual((await f.call(readonly.token, 'proposals', { action: 'list' })).proposals
    .filter((p: { id: string }) => p.id === hiddenEdit.id).map((p: { id: string }) => p.id), [hiddenEdit.id]);
  await propose({ action: 'list', workspace: other.slug }, 403);
  const longSeed = "CREATE TABLE preview (id int PRIMARY KEY, note text DEFAULT '" + 'x'.repeat(5000) + "')";
  const { proposal: preview } = await f.a('/proposals', 'POST', {
    action: 'propose_circle', workspace: other.slug, name: 'Long seed', description: '', seed_sql: longSeed,
  });
  const adminPreview = (await f.a('/workspaces/' + other.slug + '/proposals')).proposals[0];
  assert.equal(adminPreview.id, preview.id);
  assert.equal(adminPreview.seed_sql_truncated, true);
  assert.ok(adminPreview.seed_sql.length < longSeed.length && longSeed.startsWith(adminPreview.seed_sql));
  const { proposal: otherEdit } = await f.a('/proposals', 'POST', {
    action: 'propose_description', circle: otherCircle.id, description: 'Updated purpose',
  });
  await f.a('/proposals/' + otherEdit.id + '/approve', 'POST', {});
  const usage = await f.db.transaction(db => db.query<{ api_calls: string | number }>(
    'SELECT api_calls FROM usage_daily WHERE workspace_id=$1 AND circle_id=$2 AND user_id=$3',
    [other.id, otherCircle.id, f.user.id],
  ));
  assert.equal(Number(usage[0]?.api_calls), 3, 'circle creation, description proposal and decision are attributed to the circle');
  const list = '/workspaces/' + home.slug + '/proposals';
  const decision = (id: string, action: string) => '/proposals/' + id + '/' + action;
  await bob(list, 'GET', undefined, 403);
  await bob(decision(seeded.id, 'approve'), 'POST', {}, 403);
  await bob(decision(declined.id, 'decline'), 'POST', {}, 403);
  const { proposals } = await f.a(list);
  assert.equal(proposals.find((p: { id: string }) => p.id === seeded.id).proposed_by_label, 'Agent');
  const seededReview = proposals.find((p: { id: string }) => p.id === seeded.id);
  assert.equal(seededReview.has_seed_sql, true);
  assert.match(seededReview.seed_sql, /INSERT INTO notes/);
  assert.equal(seededReview.seed_sql_truncated, false);
  const firstPage = await f.a(list + '?limit=1');
  const secondPage = await f.a(list + '?limit=1&offset=' + firstPage.next_offset);
  assert.equal(firstPage.next_offset, 1);
  assert.notEqual(firstPage.proposals[0].id, secondPage.proposals[0].id);
  assert.ok(proposals.some((p: { id: string }) => p.id === hiddenEdit.id));
  await f.a(decision(hiddenEdit.id, 'decline'), 'POST', {});
  await f.a(decision(own.id, 'decline'), 'POST', {});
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
  assert.deepEqual((await propose({ action: 'list', status: 'declined' })).proposals.map((p: { id: string }) => p.id), [declined.id]);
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
    await f.commit('CREATE VIEW visible_note_ids AS SELECT id FROM notes');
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
  if (postgres) assert.deepEqual(await rows('SELECT id FROM visible_note_ids'), [{ id: 1 }]);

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
  const { database, pg } = await openFreshPglite();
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
  assert.deepEqual(f.calls.filter(s => s.startsWith('BEGIN')), ['BEGIN TRANSACTION READ ONLY', 'BEGIN']); // query + usage
  assert.ok(f.calls.some(s => s.includes('FROM agent_tokens JOIN users') && !s.includes('FOR SHARE')));
  assert.ok(!f.calls.some(s => s.includes('FROM users WHERE id=')));
  const write = { sql: 'CREATE TABLE notes (id int PRIMARY KEY); INSERT INTO notes VALUES (1)', message: 'Write over REST' };
  assert.equal((await json(await agent(commit, write, { 'X-Agent-Host': 'REST host' }))).row_changes_count, 1);
  assert.ok(f.calls.some(s => s.includes('FROM agent_tokens JOIN users') && s.endsWith('FOR SHARE OF agent_tokens')));
  const seen = (await f.a('/tokens')).tokens.find((t: { id: string }) => t.id === f.token.id);
  assert.equal(seen.last_host, 'REST host');
  assert.ok(seen.last_used_at);
  f.sql.exec('UPDATE agent_tokens SET last_used_at=NULL');
  f.calls.length = 0;
  await json(await agent('/circles/family/webhooks', { url: 'https://hooks.example.com/rest' }), 201);
  const creatorLock = f.calls.findIndex(s => s === 'SELECT pg_advisory_xact_lock(hashtext($1))');
  const tokenUpdate = f.calls.findIndex(s => s.startsWith('UPDATE agent_tokens SET last_used_at'));
  const tokenLock = f.calls.findIndex(s => s.endsWith('FOR UPDATE OF agent_tokens'));
  assert.ok(creatorLock >= 0 && tokenLock > creatorLock && tokenUpdate > tokenLock);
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
  await f.a('/tokens/' + read.id, 'DELETE');
  const revoked = await json(await agent(query, sql, { authorization: 'Bearer ' + read.token }), 401);
  assert.equal(revoked.code, 'token_revoked');
  const expiring = await f.a('/tokens', 'POST', { label: 'Expiring', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  await f.db.transaction(db => db.query('UPDATE agent_tokens SET expires_at=$1 WHERE id=$2', ['2000-01-01T00:00:00Z', expiring.id]));
  const expired = await json(await agent(query, sql, { authorization: 'Bearer ' + expiring.token }), 401);
  assert.equal(expired.code, 'token_expired');
  await json(await agent(query, sql, { authorization: 'Bearer invalid' }), 401);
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

test('PostgreSQL schema undo rejects replacement columns and tables, and archive blocks purge', { timeout: 60_000 }, async () => {
  const { database, pg } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const undo = (commit: { commit_id: string }, status = 200) =>
      f.run('history', { circle: f.circle.id, action: 'revert', commit_id: commit.commit_id }, status);
    await f.commit('CREATE TABLE notes (id int PRIMARY KEY, title text, detail text); INSERT INTO notes VALUES (1,\'Title\',\'Detail\')');
    const renamed = await f.commit('ALTER TABLE notes RENAME COLUMN title TO heading');
    await f.commit("ALTER TABLE notes DROP COLUMN heading; ALTER TABLE notes ADD COLUMN heading text; UPDATE notes SET heading='Replacement'");
    assert.match((await undo(renamed, 409)).error, /column has changed/);

    const columnDrop = await f.commit('ALTER TABLE notes DROP COLUMN detail');
    const columnRestore = await undo(columnDrop);
    await f.commit("ALTER TABLE notes DROP COLUMN detail; ALTER TABLE notes ADD COLUMN detail text; UPDATE notes SET detail='New detail'");
    assert.match((await undo(columnRestore, 409)).error, /column has changed/);
    assert.deepEqual((await f.run('query', { sql: 'SELECT heading,detail FROM notes' })).rows,
      [{ heading: 'Replacement', detail: 'New detail' }]);

    const tableDrop = await f.commit('DROP TABLE notes');
    const tableRestore = await undo(tableDrop);
    await f.commit('DROP TABLE notes; CREATE TABLE notes (id int PRIMARY KEY); INSERT INTO notes VALUES (42)');
    assert.match((await undo(tableRestore, 409)).error, /table has changed/);
    assert.deepEqual((await f.run('query', { sql: 'SELECT id FROM notes' })).rows, [{ id: 42 }]);

    await pg.query("UPDATE circle_trash SET expires_at='2000-01-01' WHERE commit_id<>$1", [tableDrop.commit_id]);
    await f.a('/circles/family/archive', 'POST');
    const purge = (status = 200) => f.run('history', { circle: f.circle.id, action: 'purge_trash' }, status);
    assert.equal((await purge(409)).code, 'circle_archived');
    const trash = (await f.run('history', { circle: f.circle.id, action: 'trash' })).trash;
    assert.ok(trash.length > 0);
    await f.a('/circles/family/unarchive', 'POST');
    assert.equal((await purge()).purged.length, trash.length);
  } finally {
    await pg.close();
  }
});

test('PostgreSQL views survive trash refactors, and older mirror dependencies are repaired', { timeout: 60_000 }, async () => {
  const { database, pg } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const { circle: target } = await f.a('/circles', 'POST', { name: 'Target', template: 'starter' }, 201);
    const { token } = await f.a('/tokens', 'POST', {
      label: 'Publisher', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id, target.id],
    }, 201);
    const [{ schema_name: sourceSchema }] = (await pg.query<{ schema_name: string }>(
      'UPDATE circles SET shared_executor=true WHERE id=$1 RETURNING schema_name', [f.circle.id],
    )).rows;
    const [{ schema_name: targetSchema }] = (await pg.query<{ schema_name: string }>(
      'SELECT schema_name FROM circles WHERE id=$1', [target.id],
    )).rows;
    const query = async (circle: string, sql: string) => (await f.call(token, 'query', { circle, sql })).rows;
    const project = (view_name: string, select_sql: string, status = 200) => f.call(token, 'projections', {
      action: 'create', source_circle: f.circle.id, target_circle: target.id, view_name, select_sql,
    }, status);
    const commit = (sql: string, status = 200) => f.commit(sql, 'Refactor source', status);

    await commit("CREATE TABLE ledger (id int PRIMARY KEY, detail text, memo text); INSERT INTO ledger VALUES (1,'retained','keep')");
    const drop = await commit('ALTER TABLE ledger DROP COLUMN detail');
    assert.match((await commit('CREATE VIEW too_wide AS SELECT * FROM ledger', 400)).error, /in trash/);
    assert.match((await project('too_wide', 'SELECT * FROM ledger', 400)).error, /in trash/);
    assert.match((await commit('CREATE OR REPLACE VIEW too_wide AS SELECT * FROM ledger', 400)).error, /in trash/);
    assert.match((await commit('CREATE VIEW ledger_rows AS SELECT to_jsonb(l) AS data FROM ledger l', 400)).error, /in trash/);
    await commit('CREATE VIEW IF NOT EXISTS ledger_ids AS SELECT id FROM ledger');
    assert.equal((await commit('CREATE VIEW IF NOT EXISTS ledger_ids AS SELECT id FROM ledger')).skipped, true);
    await commit('CREATE VIEW downstream AS SELECT id FROM ledger_ids');
    const dependencyError = await commit('DROP VIEW ledger_ids', 409);
    assert.equal(dependencyError.code, 'dependent_objects');

    await project('ledger_public', 'SELECT id FROM downstream');
    assert.deepEqual(await query(target.id, 'SELECT * FROM ledger_public'), [{ id: 1 }]);
    assert.match((await commit('CREATE OR REPLACE VIEW ledger_ids AS SELECT id FROM ledger WHERE id=0', 409)).error, /dependent projections/);
    assert.match((await commit('DROP VIEW ledger_ids', 409)).error, /dependent projections/);

    await project('legacy_projection', 'SELECT id FROM ledger');
    await pg.exec(`
      CREATE OR REPLACE VIEW "${targetSchema}".legacy_projection WITH (security_barrier=true) AS
        SELECT id FROM "w_${sourceSchema}".ledger;
      CREATE VIEW "${sourceSchema}".older_ids AS SELECT id, 'w_${sourceSchema}.ledger' AS label FROM "w_${sourceSchema}".ledger;
      SELECT sc_read_view('${sourceSchema}','older_ids','${f.circle.id}');
    `);
    // A catalog-level read reproduces the PR #47 zero-row behavior before lazy repair.
    assert.deepEqual((await pg.query(`SELECT * FROM "${targetSchema}".legacy_projection`)).rows, []);
    assert.deepEqual(await query(target.id, 'SELECT * FROM legacy_projection'), [{ id: 1 }]);
    assert.deepEqual(await query(f.circle.id, 'SELECT * FROM older_ids'),
      [{ id: 1, label: 'w_' + sourceSchema + '.ledger' }]);
    // Reintroduce the old dependency to exercise repair from detach independently of query.
    await pg.exec(`CREATE OR REPLACE VIEW "${targetSchema}".legacy_projection WITH (security_barrier=true) AS
        SELECT id FROM "w_${sourceSchema}".ledger`);
    const before = await pg.query<{ oid: string }>('SELECT $1::regclass::oid::text AS oid', [targetSchema + '.legacy_projection']);
    await commit('ALTER TABLE ledger RENAME TO entries');
    const after = await pg.query<{ oid: string }>('SELECT $1::regclass::oid::text AS oid', [targetSchema + '.legacy_projection']);
    assert.deepEqual(after.rows, before.rows);
    assert.deepEqual(await query(target.id, 'SELECT * FROM legacy_projection'), [{ id: 1 }]);
    await f.run('history', { action: 'revert', commit_id: drop.commit_id });
    assert.deepEqual(await query(f.circle.id, 'SELECT detail FROM entries'), [{ detail: 'retained' }]);

    const expired = await commit('ALTER TABLE entries DROP COLUMN memo');
    await pg.query("UPDATE circle_trash SET expires_at='2000-01-01' WHERE commit_id=$1", [expired.commit_id]);
    assert.equal((await f.run('history', { action: 'purge_trash' })).purged.length, 1);
    const [mirror] = (await pg.query<{ mirror: string | null }>('SELECT to_regclass($1) AS mirror', ['w_' + sourceSchema + '.entries'])).rows;
    assert.equal(mirror.mirror, null);
    await commit("ALTER TABLE entries ADD COLUMN extra text; UPDATE entries SET extra='new'");
    assert.deepEqual(await query(f.circle.id, 'SELECT extra FROM entries'), [{ extra: 'new' }]);

    const retire = await commit('ALTER TABLE entries DROP COLUMN extra');
    await pg.exec(`CREATE OR REPLACE VIEW "${targetSchema}".legacy_projection WITH (security_barrier=true) AS
        SELECT id FROM "w_${sourceSchema}".entries`);
    await pg.query("UPDATE circle_trash SET expires_at='2000-01-01' WHERE commit_id=$1", [retire.commit_id]);
    assert.equal((await f.run('history', { action: 'purge_trash' })).purged.length, 1);
    // The legacy view retains the mirror. ADD COLUMN must refresh that mirror even without trash.
    const changed = await commit("ALTER TABLE entries ADD COLUMN latest text; UPDATE entries SET latest='visible' RETURNING latest");
    assert.deepEqual(changed.returning[0].rows, [{ latest: 'visible' }]);
    assert.deepEqual(await query(target.id, 'SELECT * FROM legacy_projection'), [{ id: 1 }]);
  } finally {
    await pg.close();
  }
});

test('Overview loads successive proposal pages and renders seed SQL as text', async () => {
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const helper = js.slice(js.indexOf('async function loadProposals'), js.indexOf('async function viewOverview'));
  const paths: string[] = [];
  const api = async (path: string) => {
    paths.push(path);
    const offset = Number(path.split('=').at(-1));
    const count = Math.min(50, 105 - offset);
    return { proposals: Array.from({ length: count }, (_, index) => offset + index),
      next_offset: offset + count < 105 ? offset + count : undefined };
  };
  const result = await runInNewContext(helper + "\nloadProposals('workspaces/family', 1);", { api, current: () => true });
  assert.deepEqual(paths, [0, 50, 100].map(offset => 'workspaces/family/proposals?offset=' + offset));
  assert.equal(result.proposals.length, 105);
  assert.equal(result.proposals[104], 104);
  assert.match(js, /h\('pre', \{ class: 'proposal-seed', text: proposal.seed_sql \}\)/);
});
