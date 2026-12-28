import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { appFixture, json, setup, setupAgent } from './fixture.ts';
import { openPglite } from '../dev/pglite.ts';

test('history records agent tokens, including reverts, and preserves attribution after deletion', async () => {
  const f = await setup();
  const { circle } = await f.a('/circles', 'POST', { name: 'Notes', template: 'starter' }, 201);
  await f.a('/circles/' + circle.id, 'PATCH', { allow_agent_ddl: true });
  const token = await f.a('/tokens', 'POST', {
    label: 'Writer', scopes: ['read', 'write'], allowed_circle_ids: [circle.id],
  }, 201);
  const run = (name: string, args: object, status = 200) => f.call(token.token, name, args, status);
  await run('commit', { sql: 'CREATE TABLE items(id int PRIMARY KEY)', message: 'Create items' });
  const insert = await run('commit', { sql: 'INSERT INTO items VALUES (1)', message: 'Insert item' });
  const revert = await f.call(token.token, 'history', {
    action: 'revert', commit_id: insert.commit_id,
  }, 200, { 'X-Agent-Label': 'Undo bot' });
  const log = async (filters = {}) => (await run('history', { action: 'log', ...filters })).commits;
  const rows = await log();
  assert.deepEqual(rows.map((r: { author_token_id: string | null }) => r.author_token_id),
    [token.id, token.id, token.id, null]);
  assert.equal(rows[0].id, revert.commit_id);
  assert.equal(rows[0].author_agent_label, 'Writer (Undo bot)');
  assert.equal(rows[3].author_agent_label, null);
  assert.deepEqual(await log({ author: f.user.email }), rows);
  for (const filters of [{ token_id: token.id }, { agent: 'Writer' }])
    assert.deepEqual(await log(filters), rows.slice(0, 3));
  assert.deepEqual(await log({ author: 'wRiTeR' }), rows.slice(1, 3));
  assert.deepEqual(await log({ agent: 'writer' }), rows.slice(0, 3));
  assert.deepEqual(await log({ token_id: f.token.id }), []);
  await run('history', { action: 'log', token_id: 'invalid' }, 400);
  const feed = await run('changes', {});
  assert.deepEqual(feed.commits.map((r: { author_token_id: string | null }) => r.author_token_id),
    [null, token.id, token.id, token.id]);

  const reader = await f.a('/tokens', 'POST', { label: 'Reader', scopes: ['read'], allowed_circle_ids: [circle.id] }, 201);
  const readHistory = async () => (await f.call(reader.token, 'history', { action: 'log', token_id: token.id })).commits;
  await f.a('/tokens/' + token.id, 'DELETE');
  assert.deepEqual(await readHistory(), rows.slice(0, 3));
  f.sql.prepare('DELETE FROM agent_tokens WHERE id=?').run(token.id);
  assert.deepEqual(await readHistory(), rows.slice(0, 3));
});

test('multi-circle changes pages independently and uses the supplied identifiers as cursor keys', async () => {
  const f = await setup();
  const { circle } = await f.a('/circles', 'POST', { name: 'Work', template: 'starter' }, 201);
  const token = await f.a('/tokens', 'POST', {
    label: 'Poller', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id, circle.id],
  }, 201);
  const run = (name: string, args: object, status = 200) => f.call(token.token, name, args, status);
  for (const key of ['family', circle.id]) {
    await run('commit', { circle: key, sql: 'CREATE TABLE items(id int PRIMARY KEY)', message: 'Create items' });
    await run('commit', { circle: key, sql: 'INSERT INTO items VALUES (1)', message: 'Insert item' });
  }
  const input = { circles: ['family', circle.id, 'family'], since_heads: { family: 2, [circle.id]: 1 }, limit: 1 };
  const first = await run('changes', input);
  assert.deepEqual(first.next_since_heads, { family: 3, [circle.id]: 2 });
  const [family, work] = first.circles;
  assert.equal(first.circles.length, 2);
  assert.deepEqual([family.circle, family.head, family.changes[0].head, family.has_more], ['family', 3, 3, false]);
  assert.deepEqual([work.circle, work.head, work.changes[0].head, work.has_more], [circle.id, 3, 2, true]);
  assert.deepEqual(await f.a('/changes', 'POST', input), first);
  assert.deepEqual(await json(await f.request('/api/changes', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token.token, 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })), first);
  const next = await run('changes', { circles: input.circles, since_heads: first.next_since_heads });
  assert.deepEqual(next.next_since_heads, { family: 3, [circle.id]: 3 });
  assert.deepEqual(next.circles[0].changes, []);
  assert.equal(next.circles[1].changes[0].head, 3);

  const single = await run('changes', { circle: 'family', since_head: 2 });
  assert.deepEqual(single, {
    circle: 'family', circle_id: f.circle.id, current_head: 3, since_head: 2,
    has_more: false, next_since_head: 3, commits: family.changes, head: 3, changes: family.changes, untrusted_content: true,
  });
  assert.equal((await f.run('changes', { circles: ['family', 'work'] }, 403)).code, 'token_not_scoped');
  await run('changes', { circles: ['family', 'missing'] }, 404);
  await f.a('/circles/family/members', 'POST', { email: 'guest@example.test', role: 'reader' }, 201);
  const guest = f.api(await f.login('guest@example.test'));
  await guest('/changes', 'POST', { circles: ['family', 'work'] }, 404);
  const oversized = await json(await f.rpc(token.token, 'tools/call', {
    name: 'changes', arguments: { circles: Array(21).fill('family') },
  }));
  assert.equal(oversized.error.code, -32602);
  await f.a('/changes', 'POST', { circles: Array(21).fill('family') }, 400);
  await run('changes', { circles: ['family'], since_head: 0 }, 400);
  await run('changes', { circle: 'family', since_heads: {} }, 400);
});

test('multi-circle changes canonicalizes aliases and rejects invalid or conflicting cursor keys', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE items(id int PRIMARY KEY)');
  await f.commit('INSERT INTO items VALUES (1)');
  const handle = f.circle.workspace_slug + '/family';
  for (const call of [
    (input: object, status = 200) => f.run('changes', input, status),
    (input: object, status = 200) => f.a('/changes', 'POST', input, status),
  ]) {
    for (const alias of ['family', f.circle.id]) {
      const page = await call({ circles: [handle, 'family', f.circle.id], since_heads: { [alias]: 2 } });
      assert.equal(page.circles.length, 1);
      assert.equal(page.circles[0].changes[0].head, 3);
      assert.deepEqual(page.next_since_heads, { [handle]: 3 });
    }
    const future = await call({ circles: [handle], since_heads: { [handle]: 99 } }, 400);
    assert.ok(future.error.includes(handle));
    assert.match(future.error, /current_head: 3/);
    assert.match((await call({ circles: [handle], since_heads: { missing: 1 } }, 400)).error, /does not resolve/);
    assert.match((await call({ circles: [handle], since_heads: { family: 1, [f.circle.id]: 2 } }, 400)).error, /Conflicting/);
  }
  await f.a('/workspaces', 'POST', { name: 'Other', slug: 'other' }, 201);
  const { circle } = await f.a('/circles', 'POST', { name: 'Family', slug: 'family', workspace_slug: 'other' }, 201);
  const token = await f.a('/tokens', 'POST', {
    label: 'Mixed', scopes: ['read'], allowed_circle_ids: [f.circle.id, circle.id],
  }, 201);
  for (const call of [
    (input: object) => f.call(token.token, 'changes', input, 400),
    (input: object) => f.a('/changes', 'POST', input, 400),
  ]) {
    assert.match((await call({ circles: [handle], since_heads: { [circle.id]: 1 } })).error, /does not match/);
    assert.match((await call({ circles: [handle, 'family'] })).error, /Ambiguous circle/);
    assert.match((await call({ circles: [handle], since_heads: { family: 1 } })).error, /Ambiguous circle/);
  }
});

test('history matches complete token and agent labels and lists recent distinct labels on a miss', async () => {
  const f = await setup();
  const token = await f.a('/tokens', 'POST', {
    label: 'Writer (night)', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id],
  }, 201);
  await f.call(token.token, 'commit', { sql: 'CREATE TABLE items(id int PRIMARY KEY)', message: 'Create items' });
  for (let i = 1; i <= 12; i++) {
    await f.call(token.token, 'commit', {
      sql: 'INSERT INTO items VALUES (' + i + ')', message: 'Add item', agent_label: 'Bot ' + Math.min(i, 11),
    });
  }
  const log = (agent: string) => f.call(token.token, 'history', { action: 'log', agent });
  assert.equal((await log('WRITER (NIGHT)')).commits.length, 13);
  assert.equal((await log('bot 11')).commits.length, 2);
  assert.equal((await log('WRITER (NIGHT) (BOT 11)')).commits.length, 2);
  for (const label of ['Writer', 'night', 'bot']) {
    const start = f.calls.length;
    const missed = await log(label);
    assert.deepEqual(missed.commits, []);
    assert.deepEqual(missed.known_agent_labels, Array.from({ length: 10 }, (_, i) => 'Writer (night) (Bot ' + (11 - i) + ')'));
    const calls = f.calls.slice(start);
    for (const query of ['FROM commits h WHERE circle_id=', 'SELECT author_agent_label AS label FROM commits']) {
      const index = calls.findIndex((sql) => sql.includes(query));
      assert.ok(index >= 0, query);
      assert.equal(calls.slice(0, index).findLast((sql) => sql.startsWith('SET LOCAL statement_timeout')),
        "SET LOCAL statement_timeout = '2000ms'", query);
    }
  }
});

test('history heads work as cursors and scalar blame uses the single primary key', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const schema = await f.commit('CREATE TABLE tasks(slug text PRIMARY KEY); CREATE TABLE pairs(a int, b int, PRIMARY KEY(a,b))');
    const row = await f.run('commit', {
      sql: "INSERT INTO tasks VALUES ('production-rollback'); INSERT INTO pairs VALUES (1, 2)",
      message: 'Add tasks', agent_label: 'Worker',
    });
    const log = await f.run('history', { action: 'log', agent: 'worker' });
    assert.equal(log.commits[0].head, row.head);
    const diff = await f.run('history', { action: 'diff', commit_id: schema.commit_id });
    assert.equal(diff.commit.head, schema.head);
    const feed = await f.run('changes', { since_head: diff.commit.head });
    assert.equal(feed.head, row.head);
    assert.deepEqual(feed.changes, feed.commits);
    assert.deepEqual(feed.changes.map((entry: { head: number }) => entry.head), [log.commits[0].head]);
    const blame = { action: 'blame', table: 'tasks' };
    const scalar = await f.run('history', { ...blame, pk: 'production-rollback' });
    assert.equal(scalar.commits[0].head, row.head);
    assert.deepEqual(scalar, await f.run('history', { ...blame, pk: { slug: 'production-rollback' } }));
    assert.match((await f.run('history', { ...blame, table: 'pairs', pk: 1 }, 400)).error, /single-column primary key/);
    assert.equal((await f.run('history', { ...blame, table: 'pairs', pk: { a: 1, b: 2 } })).commits[0].head, row.head);
  } finally {
    await pg.close();
  }
});
